import {
  Injectable,
  Logger,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { type Repository, type EntityManager, In } from 'typeorm';

import type {
  Plan,
  BillingProduct,
  PaymentProviderType,
  UsageCounter,
  UsageSummary,
} from '@cvpilot/shared';
import { PLAN_LIMITS } from '@cvpilot/shared';

import { SubscriptionEntity } from '../../entities/subscription.entity';
import { PaymentEntity } from '../../entities/payment.entity';
import { CvEntity } from '../../entities/cv.entity';
import { isDevQuotaBypassActive } from '../../common/utils/dev-quota-bypass.util';
import { USAGE_ACTIONS } from '../../common/constants/usage-actions';
import { UserService } from '../user/user.service';
import { AuditService } from '../audit/audit.service';
import { StripePaymentProvider } from './providers/stripe.provider';
import type { PaymentProvider, InternalBillingEvent } from './providers/payment-provider.interface';
import { CheckoutCoordinator } from './checkout-coordinator.service';
import { CheckoutAttemptEntity } from '../../entities/checkout-attempt.entity';

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);
  private readonly providers = new Map<PaymentProviderType, PaymentProvider>();

  constructor(
    @InjectRepository(SubscriptionEntity)
    private readonly subscriptionRepo: Repository<SubscriptionEntity>,
    @InjectRepository(PaymentEntity)
    private readonly paymentRepo: Repository<PaymentEntity>,
    @InjectRepository(CvEntity)
    private readonly cvRepo: Repository<CvEntity>,
    private readonly userService: UserService,
    private readonly auditService: AuditService,
    stripeProvider: StripePaymentProvider,
    private readonly checkoutCoordinator: CheckoutCoordinator,
  ) {
    this.providers.set('STRIPE', stripeProvider);
  }

  async createCheckoutSession(
    clerkId: string,
    product: BillingProduct,
    providerType: PaymentProviderType = 'STRIPE',
  ): Promise<{ url: string | null }> {
    // This coordinator freezes Stripe price IDs and EUR terms. A mobile money
    // collection must never inherit that checkout path or its customer IDs.
    if (providerType !== 'STRIPE') {
      throw new BadRequestException('This checkout only supports Stripe.');
    }
    this.getProvider(providerType);
    const user = await this.userService.findByClerkId(clerkId);
    const sub = await this.subscriptionRepo.findOneBy({ userId: user.id });

    // Checkout eligibility is deliberately a DIFFERENT question from
    // entitlement (resolveEffectivePlan) — see hasNonTerminalSubscription's
    // own doc comment below for why a past_due/incomplete subscription
    // (Free entitlement, but still a live, potentially-recoverable Stripe
    // subscription) must still block a second checkout.
    if (hasNonTerminalSubscription(sub)) {
      throw new ForbiddenException(
        'You already have an active subscription. Manage your existing subscription from Billing.',
      );
    }

    return this.checkoutCoordinator.checkout(
      {
        userId: user.id,
        providerCustomerId: sub?.provider === providerType ? sub.providerCustomerId : undefined,
        product,
        currency: 'EUR',
        successUrl: `${process.env['FRONTEND_URL'] ?? ''}/dashboard?checkout=success`,
        cancelUrl: `${process.env['FRONTEND_URL'] ?? ''}/dashboard?checkout=cancelled`,
      },
      (event, manager) => this.persistSubscriptionActivation(event, manager),
    );
  }

  async createPortalSession(
    clerkId: string,
    providerType: PaymentProviderType = 'STRIPE',
  ): Promise<{ url: string }> {
    const provider = this.getProvider(providerType);
    if (!provider.createCustomerPortalSession) {
      throw new BadRequestException(`Provider ${providerType} does not support a customer portal`);
    }

    const user = await this.userService.findByClerkId(clerkId);
    const sub = await this.subscriptionRepo.findOneBy({ userId: user.id });
    if (!sub?.providerCustomerId || sub.provider !== providerType) {
      throw new NotFoundException('No active subscription found');
    }

    return provider.createCustomerPortalSession({
      providerCustomerId: sub.providerCustomerId,
      returnUrl: `${process.env['FRONTEND_URL'] ?? ''}/dashboard`,
    });
  }

  async getSubscription(clerkId: string): Promise<SubscriptionEntity | null> {
    const user = await this.userService.findByClerkId(clerkId);
    return this.subscriptionRepo.findOneBy({ userId: user.id });
  }

  /**
   * The plan that actually governs product entitlements right now. This is
   * deliberately NOT always the same as the raw `plan` column — see
   * resolveEffectivePlan() below for why — so every quota/feature check in
   * the app (canPerformAction, CvService.checkBuilderCvLimit,
   * TailoringService.checkTailoringLimit) must call this rather than
   * reading `plan` off a subscription row directly.
   *
   * For displaying the user's real stored plan/status (e.g. "Pro — Past
   * due" on the dashboard), use getSubscription() instead, which returns
   * the raw, unmodified subscription row.
   */
  async getUserPlan(userId: string): Promise<Plan> {
    const sub = await this.subscriptionRepo.findOneBy({ userId });
    return resolveEffectivePlan(sub);
  }

  async canPerformAction(userId: string, action: 'analyse' | 'cover-letter'): Promise<boolean> {
    // DEV-ONLY quota bypass — see dev-quota-bypass.util.ts for the full
    // rationale. Never active outside NODE_ENV=development.
    if (isDevQuotaBypassActive()) return true;

    const plan = await this.getUserPlan(userId);
    const limit =
      action === 'analyse'
        ? PLAN_LIMITS[plan].analysesPerMonth
        : PLAN_LIMITS[plan].coverLettersPerMonth;

    if (limit === Infinity) return true;

    const count =
      action === 'analyse'
        ? await this.countAnalysesThisMonth(userId)
        : await this.countCoverLettersThisMonth(userId);

    return count < limit;
  }

  /**
   * Real, current usage/limits for the four quota-gated resources, for
   * display only (dashboard usage card, contextual hints). Never gated by
   * isDevQuotaBypassActive() — that bypass only ever short-circuits the
   * canPerformAction() enforcement check, and must not falsify what this
   * endpoint reports as actually used.
   *
   * Reuses the exact same counting rules as canPerformAction()
   * (countAnalysesThisMonth/countCoverLettersThisMonth) plus the same
   * month-boundary/Not('failed') pattern for tailorings, and CvService's
   * existing builder-CV-slot semantics (a live count of builder+prefill
   * CVs, not a lifetime counter) for builderCvs.
   */
  async getUsageSummary(clerkId: string): Promise<UsageSummary> {
    const user = await this.userService.findByClerkId(clerkId);
    const sub = await this.subscriptionRepo.findOneBy({ userId: user.id });
    const plan = resolveEffectivePlan(sub);
    const limits = PLAN_LIMITS[plan];

    const [analysesUsed, coverLettersUsed, tailoringsUsed, builderCvsUsed] = await Promise.all([
      this.countAnalysesThisMonth(user.id),
      this.countCoverLettersThisMonth(user.id),
      this.countTailoringsThisMonth(user.id),
      this.countBuilderCvs(user.id),
    ]);

    return {
      plan,
      ...(sub && { rawPlan: sub.plan, subscriptionStatus: sub.status }),
      usage: {
        analyses: toUsageCounter(analysesUsed, limits.analysesPerMonth),
        coverLetters: toUsageCounter(coverLettersUsed, limits.coverLettersPerMonth),
        tailorings: toUsageCounter(tailoringsUsed, limits.tailoringsPerMonth),
        builderCvs: toUsageCounter(builderCvsUsed, limits.builderCvsTotal),
      },
    };
  }

  // ── Shared quota-counting helpers ──────────────────────────────────────────
  // Single source of truth for "how many of X has this user used", reused by
  // both canPerformAction() (enforcement) and getUsageSummary() (display).
  //
  // Quota-refund fix: these used to COUNT(*) live analyses/cover_letters/
  // tailorings rows (status != 'failed', created this month). Since those
  // rows are genuinely hard-deletable by their owners (CV Deletion Phase 2 /
  // Analysis+Tailoring Deletion), that let a limited-plan user silently
  // refund a consumed quota slot via generate → delete → generate. Instead,
  // these now count durable, append-only audit_logs records — written by
  // AnalysisService/CoverLetterService/TailoringService's own AuditService
  // .log() calls at the exact moment a generation genuinely succeeds (see
  // usage-actions.ts) — which deleting the content row can never undo.
  // "Failed generations must not consume quota" is preserved by construction:
  // those log() calls are only ever reached on the success path, never on
  // failure, so there is no live `status` filter left to apply here.

  private startOfCurrentMonth(): Date {
    const d = new Date();
    d.setDate(1);
    d.setHours(0, 0, 0, 0);
    return d;
  }

  private async countAnalysesThisMonth(userId: string): Promise<number> {
    return this.auditService.countDistinctEntitiesSince({
      userId,
      action: USAGE_ACTIONS.ANALYSIS_GENERATED,
      since: this.startOfCurrentMonth(),
    });
  }

  private async countCoverLettersThisMonth(userId: string): Promise<number> {
    return this.auditService.countDistinctEntitiesSince({
      userId,
      action: USAGE_ACTIONS.COVER_LETTER_GENERATED,
      since: this.startOfCurrentMonth(),
    });
  }

  private async countTailoringsThisMonth(userId: string): Promise<number> {
    return this.auditService.countDistinctEntitiesSince({
      userId,
      action: USAGE_ACTIONS.TAILORING_GENERATED,
      since: this.startOfCurrentMonth(),
    });
  }

  // Builder CV *slots*, not lifetime creations — mirrors
  // CvService.checkBuilderCvLimit()'s exact filter. Not month-scoped: this
  // is a total-in-existence count, matching current MVP semantics.
  private async countBuilderCvs(userId: string): Promise<number> {
    return this.cvRepo.count({ where: { userId, source: In(['builder', 'prefill']) } });
  }

  async handleWebhook(
    providerType: PaymentProviderType,
    rawBody: Buffer,
    signature: string,
  ): Promise<void> {
    const provider = this.getProvider(providerType);
    const event = await provider.verifyAndParseWebhook({ rawBody, signature });
    if (!event) return;
    if (event.provider !== providerType) throw new BadRequestException('Webhook provider mismatch');
    await this.applyBillingEvent(event);
  }

  private getProvider(type: PaymentProviderType): PaymentProvider {
    const provider = this.providers.get(type);
    if (!provider) throw new BadRequestException(`Unknown payment provider: ${type}`);
    return provider;
  }

  private async applyBillingEvent(event: InternalBillingEvent): Promise<void> {
    this.logger.log(`Billing event: ${event.type} from ${event.provider}`);
    switch (event.type) {
      case 'subscription.activated':
        await this.onSubscriptionActivated(event);
        break;
      case 'subscription.updated':
        await this.onSubscriptionUpdated(event);
        break;
      case 'subscription.cancelled':
        await this.onSubscriptionCancelled(event);
        break;
      case 'payment.succeeded':
        await this.onPaymentSucceeded(event);
        break;
      case 'payment.failed':
        await this.onPaymentFailed(event);
        break;
    }
  }

  private async onSubscriptionActivated(event: InternalBillingEvent): Promise<void> {
    const userId = event.metadata?.['internalUserId'] as string | undefined;
    if (!userId || !event.providerCustomerId || !event.providerSubscriptionId) {
      this.logger.warn('subscription.activated missing identity fields');
      return;
    }
    await this.checkoutCoordinator.withUserLock(userId, (manager) =>
      this.persistSubscriptionActivation(event, manager),
    );
  }

  private async persistSubscriptionActivation(
    event: InternalBillingEvent,
    manager: EntityManager,
  ): Promise<void> {
    const userId = event.metadata?.['internalUserId'] as string | undefined;
    if (!userId || !event.providerCustomerId || !event.providerSubscriptionId) {
      return;
    }
    // Update/cancellation handlers match the subscription id atomically. Lock the
    // existing row too so their writes cannot slip between this check and upsert.
    await manager.query('SELECT id FROM subscriptions WHERE user_id = $1 FOR UPDATE', [userId]);
    const repo = manager.getRepository(SubscriptionEntity);
    const existing = await repo.findOneBy({ userId });
    // A replay must not reset cancellation flags, period dates, or terminal state.
    if (existing?.providerSubscriptionId === event.providerSubscriptionId) return;
    const attempt = await manager.getRepository(CheckoutAttemptEntity).findOneBy({ userId });
    const matchesAttempt =
      !!attempt &&
      event.metadata?.['checkoutAttemptId'] === attempt.attemptId &&
      (!attempt.sessionId || event.metadata?.['sessionId'] === attempt.sessionId);
    if (
      (existing && existing.status !== 'cancelled') ||
      (existing && !matchesAttempt) ||
      (attempt && !matchesAttempt)
    ) {
      this.logger.error(
        `BILLING_ACTIVATION_CONFLICT user=${userId} existing=${existing?.providerSubscriptionId ?? 'none'} incoming=${event.providerSubscriptionId}. Existing subscription preserved; manual review required. No cancellation or refund attempted.`,
      );
      throw new ConflictException(
        'Subscription activation conflict. Existing subscription preserved; contact support for manual billing review.',
      );
    }

    await repo.upsert(
      {
        userId,
        provider: event.provider,
        providerCustomerId: event.providerCustomerId,
        providerSubscriptionId: event.providerSubscriptionId,
        plan: event.plan ?? 'free',
        status: event.subscriptionStatus ?? 'active',
        paymentMethod: event.paymentMethod,
        billingCycle: 'recurring',
        cancelAtPeriodEnd: event.cancelAtPeriodEnd ?? false,
        // Unconditional — a brand-new checkout's activation must fully
        // replace any older subscription's period dates, not just add to
        // them. Conditionally including these (skip if the event happens
        // not to carry them) is exactly what let this row keep showing a
        // stale renewal date left over from a previous subscription until
        // some later subscription.updated event happened to correct it
        // (see the duplicate-subscription audit report). Explicit null
        // when the event genuinely has none is still a real write, never a
        // silent no-op that leaves an old value in place.
        // TypeORM's upsert typing only accepts Date | undefined for this
        // nullable column, not null — but passing undefined here would make
        // TypeORM skip the column entirely (leaving whatever was already in
        // it), which is exactly the silent-no-op this fix needs to avoid.
        // The null cast below is TypeORM's own documented workaround for
        // nullable-column writes in this position.
        currentPeriodStart: event.currentPeriodStart ?? (null as unknown as Date),
        currentPeriodEnd: event.currentPeriodEnd ?? (null as unknown as Date),
        // No schema change — reuses the existing, previously-unused jsonb
        // column so BillingSummary can distinguish Monthly vs Annual Pro
        // without Plan itself ever needing to know about billing cadence.
        ...(event.billingProduct && {
          providerMetadata: { billingProduct: event.billingProduct },
        }),
      },
      { conflictPaths: ['userId'] },
    );
  }

  private async onSubscriptionUpdated(event: InternalBillingEvent): Promise<void> {
    if (!event.providerCustomerId) return;

    // Never mutate subscription state by customer alone — a Stripe customer
    // can have more than one subscription over time (e.g. a legacy Student
    // subscription still winding down alongside a brand-new Pro one), and
    // matching by providerCustomerId only would let a stale event from a
    // subscription that is no longer authoritative silently overwrite the
    // current one (see the duplicate-subscription audit report). Matching
    // on providerSubscriptionId too makes a stale event a safe no-op the
    // moment a newer subscription's id is on file, rather than falling back
    // to a broader, unsafe match.
    if (!event.providerSubscriptionId) {
      this.logger.warn(
        'subscription.updated event missing providerSubscriptionId — ignoring rather than risking a providerCustomerId-only mutation',
      );
      return;
    }

    this.logger.log(
      `Persisting subscription.updated for sub ...${event.providerSubscriptionId.slice(-8)}: ` +
        `status=${event.subscriptionStatus ?? '(unchanged)'}, ` +
        `cancelAtPeriodEnd=${event.cancelAtPeriodEnd ?? '(unchanged)'}, ` +
        `currentPeriodEnd=${event.currentPeriodEnd?.toISOString() ?? '(unchanged)'}, ` +
        `cancelAt=${event.cancelAt?.toISOString() ?? '(none)'}`,
    );

    await this.subscriptionRepo.update(
      {
        provider: event.provider,
        providerCustomerId: event.providerCustomerId,
        providerSubscriptionId: event.providerSubscriptionId,
      },
      {
        ...(event.plan && { plan: event.plan }),
        ...(event.subscriptionStatus && { status: event.subscriptionStatus }),
        ...(event.currentPeriodStart && { currentPeriodStart: event.currentPeriodStart }),
        ...(event.currentPeriodEnd && { currentPeriodEnd: event.currentPeriodEnd }),
        ...(event.cancelAtPeriodEnd !== undefined && {
          cancelAtPeriodEnd: event.cancelAtPeriodEnd,
        }),
        ...(event.billingProduct && {
          providerMetadata: { billingProduct: event.billingProduct },
        }),
      },
    );
  }

  private async onSubscriptionCancelled(event: InternalBillingEvent): Promise<void> {
    if (!event.providerCustomerId) return;

    // Same protection as onSubscriptionUpdated above — an old subscription's
    // own deletion (e.g. a legacy Student subscription finally winding down)
    // must never be able to cancel a newer, still-live subscription's row
    // just because they share a Stripe customer.
    if (!event.providerSubscriptionId) {
      this.logger.warn(
        'subscription.cancelled event missing providerSubscriptionId — ignoring rather than risking a providerCustomerId-only mutation',
      );
      return;
    }

    await this.subscriptionRepo.update(
      {
        provider: event.provider,
        providerCustomerId: event.providerCustomerId,
        providerSubscriptionId: event.providerSubscriptionId,
      },
      { status: 'cancelled', plan: 'free', cancelAtPeriodEnd: false },
    );
  }

  // RABBIT_NOTEBOOK.md §62: production confirmed — twice, 100% of the
  // pro_monthly signups that have ever occurred — that Stripe delivers
  // `invoice.payment_succeeded` for a brand-new trial subscription's intro
  // charge BEFORE `checkout.session.completed` (the only event carrying
  // `metadata.internalUserId`, and so the only one that creates this user's
  // `subscriptions` row). Observed gap was ~1 real second both times, but
  // this must not assume Stripe guarantees ANY particular order or timing —
  // it explicitly does not (docs.stripe.com/webhooks#event-ordering). A
  // short, bounded in-process retry resolves the overwhelmingly common case
  // (the dependency showing up within a few seconds) without waiting on
  // Stripe's own, much coarser webhook-retry schedule; if the subscription
  // still doesn't exist after this budget is exhausted, throwing (rather
  // than the previous silent `return`) makes this webhook delivery fail
  // with a 5xx, so Stripe's own at-least-once retry delivers it again later
  // instead of the payment being lost permanently. Total budget ~7.75s —
  // comfortably above the ~1s gap observed twice, short enough that a
  // webhook response is still returned well within Stripe's own delivery
  // timeout.
  private static readonly PAYMENT_SUBSCRIPTION_RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000];

  private async findSubscriptionForPaymentWithRetry(
    provider: PaymentProviderType,
    providerCustomerId: string,
  ): Promise<SubscriptionEntity | null> {
    const delays = BillingService.PAYMENT_SUBSCRIPTION_RETRY_DELAYS_MS;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      const sub = await this.subscriptionRepo.findOneBy({ provider, providerCustomerId });
      if (sub) return sub;
      if (attempt < delays.length) {
        await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
      }
    }
    return null;
  }

  private async onPaymentSucceeded(event: InternalBillingEvent): Promise<void> {
    if (!event.providerPaymentId || !event.providerCustomerId) return;
    if (!event.currency || !/^[A-Z]{3}$/.test(event.currency)) {
      throw new Error('Payment requires an explicit provider currency.');
    }

    const sub = await this.findSubscriptionForPaymentWithRetry(
      event.provider,
      event.providerCustomerId,
    );
    if (!sub) {
      // Exhausted the bounded retry above — genuinely not here yet (or
      // never will be). Throw, not return: see this method's own doc
      // comment above for why a 5xx here (triggering Stripe's own webhook
      // retry) is the correct outcome, not a silently dropped payment.
      const message =
        `No subscription found yet for provider customer ${event.providerCustomerId} after ` +
        `bounded retry (payment ${event.providerPaymentId}) — deferring to Stripe's webhook retry`;
      this.logger.error(message);
      throw new Error(message);
    }

    try {
      await this.paymentRepo.upsert(
        {
          userId: sub.userId,
          provider: event.provider,
          providerPaymentId: event.providerPaymentId,
          providerTransactionReference: event.providerTransactionReference,
          paymentMethod: event.paymentMethod,
          amount: event.amountMinorUnits ?? 0,
          currency: event.currency,
          status: 'succeeded',
        },
        { conflictPaths: ['provider', 'providerPaymentId'], skipUpdateIfNoValuesChanged: true },
      );
    } catch (err) {
      // Propagate other errors (including a missing conflict constraint) for retry.
      const dbError = err as { code?: string; constraint?: string };
      if (dbError?.code !== '23503' || dbError.constraint !== 'FK_payments_users') throw err;
      // A Clerk-triggered account erasure (UserService.deleteByClerkId) can
      // hard-delete this user — and cascade-delete `sub` with it — in the
      // narrow window between the findOneBy above and this insert, since
      // they run on independent DB connections with no shared lock. When
      // that happens this insert violates payments' FK on user_id. That's
      // not a bug to retry: the account is gone, so there is nothing left to
      // record this payment against, and Stripe retrying this webhook
      // forever would never succeed. Swallow and log rather than 500.
      this.logger.warn(
        `Payment record skipped — account likely deleted concurrently (provider customer ${event.providerCustomerId}, ${err instanceof Error ? err.name : 'UnknownError'})`,
      );
    }
  }

  private async onPaymentFailed(event: InternalBillingEvent): Promise<void> {
    if (!event.providerCustomerId) return;

    // Same protection as onSubscriptionUpdated/onSubscriptionCancelled — a
    // failed invoice always names its own subscription, but
    // resolveSubscriptionIdFromInvoice() can legitimately return undefined
    // (e.g. a manually-created, non-subscription invoice). Without this
    // check that would fall through to a providerCustomerId-only update and
    // could mark an unrelated, still-healthy subscription past_due.
    if (!event.providerSubscriptionId) {
      this.logger.warn(
        'payment.failed event missing providerSubscriptionId — ignoring rather than risking a providerCustomerId-only mutation',
      );
      return;
    }

    await this.subscriptionRepo.update(
      {
        provider: event.provider,
        providerCustomerId: event.providerCustomerId,
        providerSubscriptionId: event.providerSubscriptionId,
      },
      { status: 'past_due' },
    );

    this.logger.warn(`Payment failed for provider customer ${event.providerCustomerId}`);
    // TODO: send renewal prompt via NotificationService
  }
}

// ── Effective plan resolution ────────────────────────────────────────────────
// A subscription's *stored* `plan` can lag behind reality: Stripe reports
// payment failures and unconfirmed setups via `status`, not by changing
// `plan` (see onPaymentFailed above, which only ever sets `status`). Without
// this, a user whose card fails keeps unlimited paid access indefinitely,
// since PLAN_LIMITS would still be looked up under 'pro'/'student'.
//
// Rules (plan, status) → effective plan:
//   - no subscription row, or plan === 'free'        → free
//   - pro/student + active                           → pro/student
//   - pro/student + trialing                         → pro/student (retained)
//   - pro/student + past_due                         → free (until resolved)
//   - pro/student + incomplete                        → free (until resolved)
//   - pro/student + cancelled                        → free
//   - Scheduled cancellation caps active/trialing access at the known end.
//     Ordinary renewals and rows without an end still follow provider status.
//
// This never mutates the stored row — it's a pure read-time projection, so
// getSubscription() (used for dashboard display) keeps returning the real,
// unmodified plan/status untouched by this logic.
// ── Usage counter shaping ────────────────────────────────────────────────────
// Infinity is an internal PLAN_LIMITS sentinel for "unlimited" — it must
// never be serialized to JSON (JSON.stringify(Infinity) === 'null' anyway,
// but relying on that would be an accident, not a contract). null is the
// explicit, documented "unlimited" value on the wire.
function toUsageCounter(used: number, limit: number): UsageCounter {
  if (limit === Infinity) return { used, limit: null, remaining: null };
  return { used, limit, remaining: Math.max(limit - used, 0) };
}

function resolveEffectivePlan(
  sub: Pick<
    SubscriptionEntity,
    | 'plan'
    | 'status'
    | 'billingCycle'
    | 'cancelAtPeriodEnd'
    | 'currentPeriodStart'
    | 'currentPeriodEnd'
  > | null,
): Plan {
  if (!sub || sub.plan === 'free') return 'free';
  // Prepaid access has no renewal webhook. Require a valid paid interval.
  if (sub.billingCycle === 'one_time') {
    const now = Date.now();
    const { currentPeriodStart: start, currentPeriodEnd: end } = sub;
    if (
      sub.status !== 'active' ||
      !start ||
      !end ||
      !(start.getTime() <= now && now < end.getTime())
    ) {
      return 'free';
    }
  }
  // The deletion webhook can arrive late. Keep the checkout guard independent
  // until the provider confirms termination, to avoid duplicate subscriptions.
  if (
    sub.cancelAtPeriodEnd &&
    sub.currentPeriodEnd &&
    sub.currentPeriodEnd.getTime() <= Date.now()
  ) {
    return 'free';
  }

  // Legacy compatibility: Student was removed as a Plan value, but an
  // existing DB row can still literally contain the old 'student' string
  // (TypeORM never validates a column's raw value against the TS union it's
  // typed as) — no data migration rewrites those rows (see the pricing
  // restructure report). Normalizing here, rather than adding 'student'
  // back into PLAN_LIMITS, keeps PLAN_LIMITS itself genuinely just
  // 'free'/'pro' everywhere else. Mirrors StripePaymentProvider's own
  // legacy-price-id handling on the webhook side.
  const plan: Plan = (sub.plan as string) === 'student' ? 'pro' : sub.plan;

  switch (sub.status) {
    case 'active':
    case 'trialing':
      return plan;
    case 'past_due':
    case 'incomplete':
    case 'cancelled':
    default:
      return 'free';
  }
}

// ── Checkout eligibility ─────────────────────────────────────────────────
// Deliberately a DIFFERENT question from resolveEffectivePlan() above, and
// must stay that way — see the duplicate-subscription audit report.
// Entitlement asks "does this user get Pro features right now"; a past_due
// or incomplete subscription correctly answers "no" there. Checkout
// eligibility asks "does a live Stripe subscription for this user still
// exist" — CVPilot intentionally supports only ONE Stripe subscription per
// user, so a second checkout must stay blocked for any status that is
// merely a *temporary loss of entitlement*, not an actually-terminated
// Stripe subscription:
//   - active, trialing        → obviously still live
//   - past_due                → Stripe is still retrying the charge; the
//     same subscription can recover straight back to 'active' with no new
//     Stripe object ever being created
//   - incomplete              → covers Stripe's own 'incomplete' (initial
//     payment still processing, can still succeed) — mapStripeStatus()'s
//     catch-all default also folds 'incomplete_expired'/'unpaid'/'paused'
//     into this same internal status, and since this model can't tell
//     those apart, the safe choice is to treat all of 'incomplete' as
//     non-terminal here too, exactly as the duplicate-subscription incident
//     showed the cost of guessing wrong
//   - cancelled                → the only status onSubscriptionCancelled
//     ever writes, and only in response to a real
//     customer.subscription.deleted event — genuinely terminal, safe to
//     allow a new checkout
//   - no subscription row      → nothing to conflict with, safe
function hasNonTerminalSubscription(sub: Pick<SubscriptionEntity, 'status'> | null): boolean {
  if (!sub) return false;
  return sub.status !== 'cancelled';
}
