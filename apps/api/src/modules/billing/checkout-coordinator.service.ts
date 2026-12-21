import { randomUUID } from 'crypto';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import { CheckoutAttemptEntity } from '../../entities/checkout-attempt.entity';
import { PaymentEntity } from '../../entities/payment.entity';
import { SubscriptionEntity } from '../../entities/subscription.entity';
import { StripePaymentProvider } from './providers/stripe.provider';
import type {
  CheckoutSessionParams,
  InternalBillingEvent,
} from './providers/payment-provider.interface';

type Activate = (event: InternalBillingEvent, manager: EntityManager) => Promise<void>;

@Injectable()
export class CheckoutCoordinator {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly stripe: StripePaymentProvider,
  ) {}

  /** A real user row exists even before their first subscription/attempt does. */
  async withUserLock<T>(userId: string, work: (manager: EntityManager) => Promise<T>): Promise<T> {
    return this.dataSource.transaction(async (manager) => {
      await manager.query("SET LOCAL lock_timeout = '10s'");
      const users: unknown[] = await manager.query(
        'SELECT id FROM users WHERE id = $1 FOR UPDATE',
        [userId],
      );
      if (!users.length) throw new NotFoundException('User not found');
      return work(manager);
    });
  }

  async checkout(
    params: CheckoutSessionParams,
    activate: Activate,
  ): Promise<{ url: string | null }> {
    // Reserve and COMMIT the key/parameters before making a create request. A failed
    // request or process crash can roll back the second transaction, never this key.
    for (let retry = 0; retry < 3; retry++) {
      const reservation = await this.withUserLock(params.userId, async (manager) => {
        const current = await this.assertEligible(manager, params.userId);
        const repo = manager.getRepository(CheckoutAttemptEntity);
        let attempt = await repo.findOneBy({ userId: params.userId });
        if (attempt) {
          const session = await this.stripe.findCheckoutSession(
            attempt.params,
            attempt.createdSeconds,
            attempt.sessionId,
          );
          if (session?.status === 'complete') {
            if (!session.activation)
              throw new ServiceUnavailableException('Completed checkout could not be reconciled.');
            if (current?.providerSubscriptionId === session.activation.providerSubscriptionId) {
              attempt = null; // Previously completed AND now cancelled: a new purchase is allowed.
            } else {
              await activate(session.activation, manager);
              return null;
            }
          }
          if (attempt && session?.status === 'open') {
            attempt.sessionId = session.id;
            await repo.save(attempt);
          } else if (
            attempt &&
            (session?.status === 'expired' ||
              (!session && Date.now() / 1000 >= attempt.params.expiresAt!))
          ) {
            // Only replace after Stripe confirms expiry, or a FULL successful
            // lookup proves no session exists past the fixed creation deadline.
            attempt = null;
          }
        }
        if (!attempt) {
          const createdSeconds = Math.floor(Date.now() / 1000);
          const attemptId = randomUUID();
          attempt = await repo.save({
            userId: params.userId,
            attemptId,
            createdSeconds,
            sessionId: null,
            params: {
              ...params,
              idempotencyKey: attemptId,
              expiresAt: createdSeconds + 3600,
              priceIds: this.stripe.checkoutPriceIds(params.product),
            },
          });
        }
        if (attempt.params.product !== params.product) {
          throw new ConflictException(
            'A checkout for another plan is already pending. Complete it or wait for it to expire (up to one hour).',
          );
        }
        return attempt;
      });
      if (!reservation)
        throw new ForbiddenException(
          'Checkout already completed. Refresh Billing to see your subscription.',
        );

      const result = await this.withUserLock(params.userId, async (manager) => {
        await this.assertEligible(manager, params.userId);
        const repo = manager.getRepository(CheckoutAttemptEntity);
        const attempt = await repo.findOneBy({ userId: params.userId });
        if (!attempt || attempt.attemptId !== reservation.attemptId) return undefined;
        const session = await this.stripe.findCheckoutSession(
          attempt.params,
          attempt.createdSeconds,
          attempt.sessionId,
        );
        if (session?.status === 'complete') {
          if (!session.activation)
            throw new ServiceUnavailableException('Completed checkout could not be reconciled.');
          await activate(session.activation, manager);
          return null;
        }
        if (
          session?.status === 'expired' ||
          (!session && Date.now() / 1000 >= attempt.params.expiresAt!)
        )
          return undefined;
        if (session?.status === 'open') return { url: session.url };
        // Fixed expires_at makes retries invalid in Stripe's last 30 minutes.
        // Don't change the parameters/key: an ambiguous earlier request may exist.
        if (attempt.params.expiresAt! - Date.now() / 1000 < 1800) {
          throw new ServiceUnavailableException(
            'Checkout recovery is pending. Retry after this attempt expires (within 30 minutes).',
          );
        }
        const created = await this.stripe.createCheckoutSession(attempt.params);
        attempt.sessionId = created.id;
        await repo.save(attempt);
        return { url: created.url };
      });
      if (result === null)
        throw new ForbiddenException(
          'Checkout already completed. Refresh Billing to see your subscription.',
        );
      if (result) return result;
    }
    throw new ServiceUnavailableException('Checkout changed while processing. Please retry.');
  }

  private async assertEligible(
    manager: EntityManager,
    userId: string,
  ): Promise<SubscriptionEntity | null> {
    if (await manager.existsBy(PaymentEntity, { userId, provider: 'AZAMPAY', status: 'pending' })) {
      throw new ConflictException(
        'A mobile payment is awaiting confirmation. Check its status first.',
      );
    }
    const sub = await manager.getRepository(SubscriptionEntity).findOneBy({ userId });
    if (sub && sub.status !== 'cancelled') {
      throw new ForbiddenException(
        'You already have an active subscription. Manage your existing subscription from Billing.',
      );
    }
    return sub;
  }
}
