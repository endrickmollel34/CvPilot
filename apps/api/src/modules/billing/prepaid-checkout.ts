import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { PaymentEntity } from '../../entities/payment.entity';
import { SubscriptionEntity } from '../../entities/subscription.entity';
import { CheckoutAttemptEntity } from '../../entities/checkout-attempt.entity';
import type { CheckoutCoordinator } from './checkout-coordinator.service';
import {
  type Collection,
  prepaidAvailable,
  prepaidOffers,
  reconcilePrepaid,
} from './prepaid-activation';

interface Selection {
  pass: keyof typeof prepaidOffers;
  method: 'MPESA' | 'MIXX_BY_YAS' | 'AIRTEL_MONEY' | 'HALOPESA';
  phone: string;
}

// Only the isolated simulator supplies this adapter. Never trust a browser or callback as a lookup.
interface Collections {
  prompt(input: Selection & { reference: string; amountTzs: number }): Promise<string | null>;
  lookup(reference: string, signal: AbortSignal): Promise<Collection | null>;
}

export class PrepaidCheckout {
  constructor(
    private readonly db: DataSource,
    private readonly locks: CheckoutCoordinator,
    private readonly gateway: Collections,
  ) {}

  async begin(userId: string, selection: Selection) {
    const { pass, method, phone } = selection;
    if (
      (pass !== 'week' && pass !== 'month') ||
      !['MPESA', 'MIXX_BY_YAS', 'AIRTEL_MONEY', 'HALOPESA'].includes(method) ||
      typeof phone !== 'string' ||
      !/^255[67]\d{8}$/.test(phone)
    )
      throw Error('Invalid checkout selection');
    const amountTzs = prepaidOffers[pass].amountTzs;
    const reservation = await this.locks.withUserLock(userId, async (manager) => {
      const pending = await manager.findOneBy(PaymentEntity, {
        userId,
        provider: 'AZAMPAY',
        status: 'pending',
      });
      if (pending)
        return { id: pending.id, reference: pending.providerTransactionReference, fresh: false };
      const sub = await manager.findOneBy(SubscriptionEntity, { userId });
      if (
        !prepaidAvailable(sub, Date.now()) ||
        (await manager.existsBy(CheckoutAttemptEntity, { userId }))
      )
        throw new ConflictException('Existing payment or subscription requires resolution.');
      const id = randomUUID();
      const reference = 'cvp-' + id;
      await manager.insert(PaymentEntity, {
        id,
        userId,
        provider: 'AZAMPAY',
        providerPaymentId: 'reserved:' + reference,
        providerTransactionReference: reference,
        paymentMethod: method,
        status: 'pending',
        currency: 'TZS',
        amount: amountTzs * 100,
        providerMetadata: { pass, offerVersion: 1 },
      });
      return { id, reference, fresh: true };
    });
    const { id, reference } = reservation;
    if (!reservation.fresh || !reference) return { id, state: 'existing' } as const;
    // Never retry a prompt. A crash at any point leaves a committed reference for recovery.
    let transactionId;
    try {
      transactionId = await this.gateway.prompt({ method, pass, phone, amountTzs, reference });
    } catch {
      return { id, state: 'unknown' } as const;
    }
    if (
      !transactionId?.trim() ||
      transactionId.length > 255 ||
      transactionId.startsWith('reserved:')
    )
      return { id, state: 'unknown' } as const;
    await this.db.getRepository(PaymentEntity).update(
      {
        id,
        userId,
        provider: 'AZAMPAY',
        status: 'pending',
        providerPaymentId: 'reserved:' + reference,
      },
      { providerPaymentId: transactionId },
    );
    return { id, state: 'pending' } as const;
  }

  async check(userId: string, id: string) {
    if (!userId || !id) return 'review';
    const payment = await this.db
      .getRepository(PaymentEntity)
      .findOneBy({ userId, id, provider: 'AZAMPAY' });
    const reference = payment?.providerTransactionReference;
    if (!payment || !reference) return 'review';
    return reconcilePrepaid(this.locks, payment, async () =>
      this.gateway.lookup(reference, AbortSignal.timeout(10_000)),
    );
  }

  // A bounded recovery pass for a worker or local QA. Claim due rows before network I/O.
  // A crashed worker leaves a short lease, never permission to issue another prompt.
  async recover() {
    const due: { id: string; user_id: string; tries: number }[] = await this.db.transaction(
      async (manager) => {
        const rows = await manager.query(`
        SELECT id,user_id,COALESCE((provider_metadata->>'polls')::int,0)+1 AS tries FROM payments
        WHERE provider='AZAMPAY' AND status='pending'
          AND provider_metadata->>'offerVersion'='1'
          AND provider_metadata->>'requiresReview' IS DISTINCT FROM 'true'
          AND COALESCE((provider_metadata->>'polls')::int,0) < 8
          AND updated_at <= now() - interval '1 minute' * power(2, COALESCE((provider_metadata->>'polls')::int,0))
        ORDER BY updated_at,id LIMIT 25 FOR UPDATE SKIP LOCKED`);
        if (rows.length)
          await manager.query(
            `UPDATE payments SET updated_at=now(),
          provider_metadata=provider_metadata || jsonb_build_object('polls', COALESCE((provider_metadata->>'polls')::int,0)+1)
          WHERE id=ANY($1::uuid[])`,
            [rows.map((row: { id: string }) => row.id)],
          );
        return rows;
      },
    );
    const outcomes = [];
    // Run small groups so each claimed row starts within the first lease.
    for (let i = 0; i < due.length; i += 5) {
      outcomes.push(
        ...(await Promise.all(
          due.slice(i, i + 5).map(async (row) => {
            try {
              const state = await this.check(row.user_id, row.id);
              return {
                id: row.id,
                state: row.tries >= 8 && state === 'pending' ? 'review' : state,
              };
            } catch {
              return { id: row.id, state: row.tries >= 8 ? 'review' : 'retry' };
            }
          }),
        )),
      );
    }
    return outcomes;
  }
}
