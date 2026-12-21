import type { PaymentMethodType } from '@cvpilot/shared';
import { PaymentEntity } from '../../entities/payment.entity';
import { SubscriptionEntity } from '../../entities/subscription.entity';
import { CheckoutAttemptEntity } from '../../entities/checkout-attempt.entity';
import type { CheckoutCoordinator } from './checkout-coordinator.service';

export const prepaidOffers = {
  week: { days: 7, amountTzs: 2000 },
  month: { days: 30, amountTzs: 5000 },
} as const;

export interface Collection {
  provider: 'AZAMPAY';
  transactionId: string;
  reference: string;
  method: PaymentMethodType;
  currency: string;
  amountTzs: number;
  status: 'succeeded' | 'pending' | 'failed' | 'refunded' | 'reversed';
  finalFailure?: boolean;
  // Normalized final provider adjustment, separate from the original collection amount.
  adjustmentId?: string;
  returnedTzs?: number;
}

export function prepaidAvailable(current: SubscriptionEntity | null, at: number): boolean {
  if (!current) return true;
  return (
    current.provider === 'AZAMPAY' &&
    current.billingCycle === 'one_time' &&
    (current.status === 'active' ||
      (current.status === 'cancelled' &&
        current.plan === 'free' &&
        (current.providerMetadata?.adjustmentKind === 'refunded' ||
          current.providerMetadata?.adjustmentKind === 'reversed'))) &&
    !!current.currentPeriodEnd &&
    current.currentPeriodEnd.getTime() <= at
  );
}

// Internal reconciliation only. A callback may prompt a lookup, never supply its result.
// No live lookup implementation or public route is registered.
export async function reconcilePrepaid(
  coordinator: CheckoutCoordinator,
  order: Pick<PaymentEntity, 'userId' | 'providerPaymentId'>,
  lookup: (transactionId: string) => Promise<Collection | null>,
): Promise<'activated' | 'duplicate' | 'pending' | 'review' | 'refunded' | 'reversed' | 'failed'> {
  const { userId, providerPaymentId } = order;
  if (!userId || !providerPaymentId?.trim()) return 'review';
  // Do not hold a database lock during a provider request.
  const result = await lookup(providerPaymentId);
  const reserved = providerPaymentId.startsWith('reserved:');
  if (
    !result ||
    result.provider !== 'AZAMPAY' ||
    typeof result.transactionId !== 'string' ||
    !result.transactionId.trim() ||
    result.transactionId.length > 255 ||
    result.transactionId.startsWith('reserved:') ||
    (!reserved && result.transactionId !== providerPaymentId)
  )
    return 'review';
  return coordinator.withUserLock(userId, async (manager) => {
    const payment = await manager.findOne(PaymentEntity, {
      where: { userId, provider: 'AZAMPAY', providerPaymentId },
      lock: { mode: 'pessimistic_write' },
    });
    const pass = payment?.providerMetadata?.pass;
    if (!payment || (pass !== 'week' && pass !== 'month')) return 'review';
    const offer = prepaidOffers[pass];
    if (
      !result.reference?.trim() ||
      payment.providerTransactionReference !== result.reference ||
      !['MPESA', 'MIXX_BY_YAS', 'AIRTEL_MONEY', 'HALOPESA'].includes(result.method) ||
      result.method !== payment.paymentMethod ||
      result.currency !== 'TZS' ||
      payment.currency !== 'TZS' ||
      result.amountTzs !== offer.amountTzs ||
      payment.amount !== offer.amountTzs * 100
    )
      return 'review';
    if (reserved) {
      if (payment.status !== 'pending' || providerPaymentId !== 'reserved:' + result.reference)
        return 'review';
      // A verified reference lookup can recover a transaction ID lost during initiation.
      // The provider + ID constraint prevents another order claiming the same collection.
      await manager.update(PaymentEntity, payment.id, { providerPaymentId: result.transactionId });
    }
    if (
      result.status === 'failed' &&
      result.finalFailure === true &&
      payment.status === 'pending' &&
      !payment.providerMetadata?.requiresReview
    ) {
      await manager.update(PaymentEntity, payment.id, { status: 'failed' });
      return 'failed';
    }
    if (result.status === 'refunded' || result.status === 'reversed') {
      const { adjustmentId, returnedTzs, status } = result;
      if (typeof adjustmentId !== 'string' || !adjustmentId.trim() || adjustmentId.length > 255)
        return 'review';
      const metadata = payment.providerMetadata ?? {};
      if (payment.status === 'refunded') {
        return metadata.adjustmentId === adjustmentId &&
          metadata.adjustmentKind === status &&
          returnedTzs === offer.amountTzs
          ? 'duplicate'
          : 'review';
      }
      if (payment.status !== 'pending' && payment.status !== 'succeeded') return 'review';
      if (returnedTzs !== offer.amountTzs) {
        // A partial return has no automatic entitlement policy. Hold a pending grant.
        if (
          typeof returnedTzs === 'number' &&
          Number.isSafeInteger(returnedTzs) &&
          returnedTzs > 0 &&
          returnedTzs < offer.amountTzs &&
          !metadata.requiresReview
        ) {
          await manager.update(PaymentEntity, payment.id, {
            providerMetadata: {
              ...metadata,
              requiresReview: true,
              partialReturn: { adjustmentId, returnedTzs, status },
            },
          });
        }
        return 'review';
      }
      const grant = await manager.findOne(SubscriptionEntity, {
        where: { userId },
        lock: { mode: 'pessimistic_write' },
      });
      const now = new Date();
      const adjustment = {
        adjustmentId,
        adjustmentKind: status,
        returnedTzs,
        recordedAt: now.toISOString(),
      };
      // Both outcomes return the funds. Retain the distinct reason and original grant dates.
      await manager.update(PaymentEntity, payment.id, {
        status: 'refunded',
        providerMetadata: { ...metadata, ...adjustment, requiresReview: false },
      });
      if (
        grant?.provider === 'AZAMPAY' &&
        grant.billingCycle === 'one_time' &&
        grant.providerMetadata?.paymentId === payment.id
      ) {
        await manager.update(SubscriptionEntity, grant.id, {
          plan: 'free',
          status: 'cancelled',
          cancelAtPeriodEnd: false,
          currentPeriodEnd:
            grant.currentPeriodEnd && grant.currentPeriodEnd < now ? grant.currentPeriodEnd : now,
          providerMetadata: { ...grant.providerMetadata, adjustmentKind: status },
        });
      }
      return status;
    }
    if (result.status === 'pending' && payment.status === 'pending') return 'pending';
    if (result.status !== 'succeeded') return 'review';
    if (payment.status === 'succeeded' && payment.providerMetadata?.grantedAt) return 'duplicate';
    if (payment.status !== 'pending' || payment.providerMetadata?.requiresReview) return 'review';

    const current = await manager.findOne(SubscriptionEntity, {
      where: { userId },
      lock: { mode: 'pessimistic_write' },
    });
    const start = new Date();
    // Preserve every foreign subscription, including historical Stripe identifiers.
    const conflict = !prepaidAvailable(
      current,
      Math.min(start.getTime(), payment.createdAt.getTime()),
    );
    if (conflict || (await manager.existsBy(CheckoutAttemptEntity, { userId }))) {
      // A later retry must not turn an overlapping charge into an unintended renewal.
      await manager.update(PaymentEntity, payment.id, {
        providerMetadata: { ...payment.providerMetadata, requiresReview: true },
      });
      return 'review';
    }
    const end = new Date(start.getTime() + offer.days * 86_400_000);
    const metadata = { pass, grantedAt: start.toISOString(), expiresAt: end.toISOString() };
    await manager.update(PaymentEntity, payment.id, {
      status: 'succeeded',
      providerMetadata: { ...payment.providerMetadata, ...metadata },
    });
    const grant = {
      plan: 'pro',
      status: 'active',
      billingCycle: 'one_time',
      provider: 'AZAMPAY',
      currentPeriodStart: start,
      currentPeriodEnd: end,
      cancelAtPeriodEnd: false,
      paymentMethod: result.method,
      providerMetadata: { ...metadata, paymentId: payment.id },
    } as const;
    if (current) await manager.update(SubscriptionEntity, current.id, grant);
    else
      await manager.insert(SubscriptionEntity, {
        ...grant,
        userId,
        providerCustomerId: 'prepaid:azampay:' + userId,
      });
    return 'activated';
  });
}
