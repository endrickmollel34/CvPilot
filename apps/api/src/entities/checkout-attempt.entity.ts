import { Column, Entity, PrimaryColumn } from 'typeorm';
import type { CheckoutSessionParams } from '../modules/billing/providers/payment-provider.interface';

/** One durable reservation per user; never store the hosted checkout URL. */
@Entity('checkout_attempts')
export class CheckoutAttemptEntity {
  @PrimaryColumn('uuid', { name: 'user_id' })
  userId!: string;

  @Column('uuid', { name: 'attempt_id', unique: true })
  attemptId!: string;

  @Column('jsonb')
  params!: CheckoutSessionParams;

  @Column('integer', { name: 'created_seconds' })
  createdSeconds!: number;

  @Column({ name: 'session_id', nullable: true, type: 'varchar', unique: true })
  sessionId!: string | null;
}
