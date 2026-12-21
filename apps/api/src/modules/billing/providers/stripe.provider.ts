import {
  Injectable,
  BadRequestException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';

import type { Plan, BillingProduct, SubscriptionStatus, Currency } from '@cvpilot/shared';
import { resolveOptionalApiKey } from '../../../common/utils/optional-api-key.util';
import type {
  PaymentProvider,
  CheckoutSessionParams,
  CustomerPortalParams,
  WebhookParams,
  InternalBillingEvent,
  PendingCheckoutSession,
} from './payment-provider.interface';

@Injectable()
export class StripePaymentProvider implements PaymentProvider {
  readonly providerType = 'STRIPE' as const;

  private readonly logger = new Logger(StripePaymentProvider.name);
  private readonly stripe: Stripe;
  // The one-time €2.99 introductory charge for Pro Monthly's first invoice
  // only — never a line item on its own, always paired with productToPriceId
  // .pro_monthly in the same checkout. See createCheckoutSession/buildLineItems.
  private readonly introPriceId: string;
  private readonly productToPriceId: Record<BillingProduct, string>;
  // Legacy Student price id — Student is no longer offered for new checkout
  // (see CreateCheckoutDto/buildLineItems, which never reference this), but
  // an existing Student subscriber's webhook events must keep resolving to
  // the Pro entitlement rather than falling back to 'free'. Genuinely
  // optional: an environment that never had a Student plan configured
  // simply has no legacy subscribers to account for.
  private readonly legacyStudentPriceId: string | undefined;
  private readonly stripeConfigured: boolean;
  private readonly production: boolean;

  constructor(private readonly config: ConfigService) {
    // Missing billing configuration must not prevent the Free plan from loading.
    const secretKey = this.config.get<string>('STRIPE_SECRET_KEY') ?? '';
    const webhookSecret = this.config.get<string>('STRIPE_WEBHOOK_SECRET') ?? '';
    const introPriceId = this.config.get<string>('STRIPE_PRICE_PRO_MONTHLY_INTRO') ?? '';
    const monthlyPriceId = this.config.get<string>('STRIPE_PRICE_PRO_MONTHLY') ?? '';
    const annualPriceId = this.config.get<string>('STRIPE_PRICE_PRO_ANNUAL') ?? '';

    this.production = this.config.get<string>('NODE_ENV') === 'production';
    const modeAllowed = !this.production || /^(sk|rk)_live_\S+$/.test(secretKey);
    this.stripeConfigured =
      modeAllowed &&
      ![secretKey, webhookSecret, introPriceId, monthlyPriceId, annualPriceId].some(
        (v) => !v.trim() || v.includes('placeholder'),
      );
    if (!this.stripeConfigured) {
      this.logger.warn('Stripe billing disabled. Check credentials and environment mode.');
    }

    this.stripe = new Stripe(this.stripeConfigured ? secretKey : 'disabled', {
      timeout: 15000,
      maxNetworkRetries: 1,
    });
    this.introPriceId = introPriceId;
    this.productToPriceId = { pro_monthly: monthlyPriceId, pro_annual: annualPriceId };
    this.legacyStudentPriceId = resolveOptionalApiKey(this.config, 'STRIPE_PRICE_STUDENT_MONTHLY');
  }

  async createCheckoutSession(
    params: CheckoutSessionParams,
  ): Promise<{ url: string | null; id: string }> {
    this.ensureConfigured();

    if (this.production) {
      const ids = params.priceIds ?? this.checkoutPriceIds(params.product);
      const expected =
        params.product === 'pro_monthly'
          ? ([
              [299, null],
              [1499, 'month'],
            ] as const)
          : ([[7999, 'year']] as const);
      if (ids.length !== expected.length)
        throw new ServiceUnavailableException('Checkout pricing unavailable.');
      await Promise.all(
        ids.map(async (id, index) => {
          const price = await this.stripe.prices.retrieve(id);
          const [amount, interval] = expected[index]!;
          if (
            !price.livemode ||
            !price.active ||
            price.currency !== 'eur' ||
            price.billing_scheme !== 'per_unit' ||
            price.unit_amount !== amount ||
            (interval === null
              ? price.type !== 'one_time' || price.recurring !== null
              : price.type !== 'recurring' ||
                price.recurring?.interval !== interval ||
                price.recurring.interval_count !== 1 ||
                price.recurring.usage_type !== 'licensed')
          ) {
            throw new ServiceUnavailableException('Checkout pricing unavailable.');
          }
        }),
      );
    }

    const sessionParams: Stripe.Checkout.SessionCreateParams = {
      mode: 'subscription',
      line_items: params.priceIds
        ? params.priceIds.map((price) => ({ price, quantity: 1 }))
        : this.buildLineItems(params.product),
      success_url: params.successUrl,
      cancel_url: params.cancelUrl,
      metadata: { internalUserId: params.userId, product: params.product },
      ...(params.expiresAt && { expires_at: params.expiresAt }),
    };

    if (params.product === 'pro_monthly') {
      // Defers the recurring €14.99/month price's first charge by 7 days —
      // the €2.99 one-time line item above is what's actually charged today.
      // Stripe reports the resulting subscription as status: 'trialing' for
      // that window; BillingService.resolveEffectivePlan() already grants
      // full 'pro' access for 'trialing', so this needs no entitlement-layer
      // change. This is a PAID introductory period — never described as a
      // "free trial" anywhere in CVPilot's own UI/legal copy.
      sessionParams.subscription_data = { trial_period_days: 7 };
    }

    if (params.providerCustomerId) {
      sessionParams.customer = params.providerCustomerId;
    }

    if (params.idempotencyKey) sessionParams.metadata!['checkoutAttemptId'] = params.idempotencyKey;
    const session = await this.stripe.checkout.sessions.create(
      sessionParams,
      ...(params.idempotencyKey ? [{ idempotencyKey: params.idempotencyKey }] : []),
    );
    return { url: session.url, id: session.id };
  }

  /** Freeze prices along with the URLs/customer so a deploy cannot alter an idempotent retry. */
  checkoutPriceIds(product: BillingProduct): string[] {
    this.ensureConfigured();
    return this.buildLineItems(product).map((item) => item.price!);
  }

  async findCheckoutSession(
    params: CheckoutSessionParams,
    _createdSeconds: number,
    sessionId: string | null,
  ): Promise<PendingCheckoutSession | null> {
    this.ensureConfigured();
    if (sessionId)
      return this.describeCheckout(await this.stripe.checkout.sessions.retrieve(sessionId));
    // Recover a response lost after Stripe committed but before our DB saved the id.
    // Fully paginate; never treat a truncated list or an API failure as proof of absence.
    // Do not filter by our local timestamps: clock skew can hide an existing
    // completed session and incorrectly permit a replacement after expiry.
    for await (const session of this.stripe.checkout.sessions.list({
      limit: 100,
    })) {
      if (session.metadata?.['checkoutAttemptId'] === params.idempotencyKey) {
        return this.describeCheckout(session);
      }
    }
    return null;
  }

  private async describeCheckout(
    session: Stripe.Checkout.Session,
  ): Promise<PendingCheckoutSession> {
    if (
      session.status !== 'open' &&
      session.status !== 'complete' &&
      session.status !== 'expired'
    ) {
      throw new ServiceUnavailableException('Checkout status is unavailable. Retry shortly.');
    }
    return {
      id: session.id,
      url: session.url,
      status: session.status as PendingCheckoutSession['status'],
      ...(session.status === 'complete' && {
        activation:
          (await this.mapStripeEvent({
            type: 'checkout.session.completed',
            data: { object: session },
          } as Stripe.Event)) ?? undefined,
      }),
    };
  }

  // pro_annual is a single recurring line item, identical in shape to what
  // this method looked like before this change. pro_monthly additionally
  // charges the one-time intro price on the same invoice as the recurring
  // price's (trial-deferred) first cycle — Stripe's documented pattern for a
  // paid-then-recurring offer; the one-time item never becomes part of the
  // resulting Subscription.items (it's invoiced once, not repeated), so
  // resolvePlanFromSubscription's single-item price lookup below is
  // unaffected by it.
  private buildLineItems(product: BillingProduct): Stripe.Checkout.SessionCreateParams.LineItem[] {
    if (product === 'pro_monthly') {
      return [
        { price: this.introPriceId, quantity: 1 },
        { price: this.productToPriceId.pro_monthly, quantity: 1 },
      ];
    }
    return [{ price: this.productToPriceId.pro_annual, quantity: 1 }];
  }

  async createCustomerPortalSession(params: CustomerPortalParams): Promise<{ url: string }> {
    this.ensureConfigured();

    const session = await this.stripe.billingPortal.sessions.create({
      customer: params.providerCustomerId,
      return_url: params.returnUrl,
    });
    return { url: session.url };
  }

  async verifyAndParseWebhook(params: WebhookParams): Promise<InternalBillingEvent | null> {
    this.ensureConfigured();

    let event: Stripe.Event;
    try {
      event = this.stripe.webhooks.constructEvent(
        params.rawBody,
        params.signature,
        this.config.getOrThrow<string>('STRIPE_WEBHOOK_SECRET'),
      );
    } catch (err) {
      // Stripe's own SDK error messages are generic diagnostic phrases (e.g.
      // "No signatures found matching...", "Timestamp outside the tolerance
      // zone") — safe to log. Never log params.rawBody, params.signature, or
      // the webhook secret itself; this is the only context needed to tell
      // a wrong/rotated STRIPE_WEBHOOK_SECRET apart from clock skew.
      this.logger.warn(
        `Stripe webhook signature verification failed: ${err instanceof Error ? err.message : 'unknown error'}`,
      );
      throw new BadRequestException('Invalid Stripe webhook signature');
    }
    if (this.production && event.livemode !== true) {
      throw new BadRequestException('Stripe event mode mismatch');
    }
    return this.mapStripeEvent(event);
  }

  async cancelSubscription(providerSubscriptionId: string): Promise<void> {
    this.ensureConfigured();
    await this.stripe.subscriptions.cancel(providerSubscriptionId);
  }

  private ensureConfigured(): void {
    if (!this.stripeConfigured) {
      throw new ServiceUnavailableException(
        'Payments are not configured for this environment. Check STRIPE_* settings.',
      );
    }
  }

  private async mapStripeEvent(event: Stripe.Event): Promise<InternalBillingEvent | null> {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.mode !== 'subscription') return null;
        const product = session.metadata?.['product'] as BillingProduct | undefined;
        const subId = session.subscription as string;

        // Re-fetch live subscription state rather than assuming 'active' —
        // pro_monthly's checkout creates the subscription with
        // subscription_data.trial_period_days: 7 (see createCheckoutSession
        // above), so its real initial status is 'trialing', not 'active',
        // for the first 7 days. Same re-fetch-don't-assume pattern already
        // used for customer.subscription.updated below.
        const sub = await this.stripe.subscriptions.retrieve(subId);
        const periodEndSeconds = this.resolveCurrentPeriodEndSeconds(sub);
        const periodStartSeconds = sub.items.data[0]?.current_period_start;

        return {
          type: 'subscription.activated',
          provider: 'STRIPE',
          providerCustomerId: session.customer as string,
          providerSubscriptionId: subId,
          plan: product ? 'pro' : 'free',
          billingProduct: product,
          subscriptionStatus: this.mapStripeStatus(sub.status),
          cancelAtPeriodEnd: this.resolveCancelAtPeriodEnd(sub, periodEndSeconds),
          ...(periodStartSeconds !== undefined &&
            periodEndSeconds !== undefined && {
              currentPeriodStart: new Date(periodStartSeconds * 1000),
              currentPeriodEnd: new Date(periodEndSeconds * 1000),
            }),
          paymentMethod: 'CARD',
          currency: session.currency?.toUpperCase() as Currency | undefined,
          metadata: {
            internalUserId: session.metadata?.['internalUserId'],
            sessionId: session.id,
            checkoutAttemptId: session.metadata?.['checkoutAttemptId'],
          },
        };
      }

      case 'customer.subscription.updated': {
        // Stripe explicitly does NOT guarantee webhook delivery order, and
        // explicitly warns against using event.created to reconcile order —
        // "Snapshot events record created in seconds, so distinct events can
        // share a timestamp" (docs.stripe.com/webhooks#event-ordering). A
        // production incident proved this isn't theoretical: cancelling via
        // the Customer Portal produced two customer.subscription.updated
        // deliveries ~1 second apart, and the one carrying the STALE
        // cancel_at_period_end: false snapshot was processed after the one
        // carrying the correct cancel_at_period_end: true — so a plain
        // last-write-wins persist of whichever event's embedded payload
        // arrives last silently reverted the user's cancellation in our DB
        // while Stripe's own records (and the Customer Portal) stayed
        // correct throughout.
        //
        // Fix: never trust the payload embedded in this event for what to
        // persist. Re-fetch the subscription's current live state from
        // Stripe's API — the id is the one piece of the embedded payload
        // that's safe to trust (it's an immutable identifier, not mutable
        // state) — and derive every field from that live object instead.
        // This makes processing order-independent: whichever of two
        // out-of-order deliveries for the same subscription is processed
        // last, both re-fetch the same live state and persist the same
        // (correct, current) result.
        const eventSub = event.data.object as Stripe.Subscription;
        const sub = await this.stripe.subscriptions.retrieve(eventSub.id);

        const periodEndSeconds = this.resolveCurrentPeriodEndSeconds(sub);
        const cancelAtPeriodEnd = this.resolveCancelAtPeriodEnd(sub, periodEndSeconds);

        this.logger.log(
          `customer.subscription.updated (event ${event.id}, sub ...${eventSub.id.slice(-8)}): ` +
            `embedded cancel_at_period_end=${eventSub.cancel_at_period_end}, ` +
            `live cancel_at_period_end=${sub.cancel_at_period_end}, cancel_at=${sub.cancel_at ?? 'null'}, ` +
            `resolved period end=${periodEndSeconds ?? 'unknown'}, derived cancelAtPeriodEnd=${cancelAtPeriodEnd}` +
            (eventSub.cancel_at_period_end !== sub.cancel_at_period_end
              ? ' — MISMATCH, embedded payload was stale, using live value'
              : ''),
        );

        // Since API version 2025-03-31.basil, Stripe moved the billing period
        // off the Subscription object entirely — current_period_start/end now
        // live per subscription item (docs.stripe.com/changelog/basil/2025-03-31/
        // deprecate-subscription-current-period-start-and-end). CVPilot only ever
        // sells single-price subscriptions, so the first item's period is the
        // subscription's period. resolveCurrentPeriodEndSeconds() above is the
        // single source of truth for this — reused below rather than reading
        // sub.items.data[0] a second time, so the period-end value compared
        // against cancel_at is guaranteed to be the exact same one reported
        // as currentPeriodEnd.
        const periodStartSeconds = sub.items.data[0]?.current_period_start;
        return {
          type: 'subscription.updated',
          provider: 'STRIPE',
          providerCustomerId: sub.customer as string,
          providerSubscriptionId: sub.id,
          plan: this.resolvePlanFromSubscription(sub),
          billingProduct: this.resolveBillingProductFromSubscription(sub),
          subscriptionStatus: this.mapStripeStatus(sub.status),
          ...(periodStartSeconds !== undefined &&
            periodEndSeconds !== undefined && {
              currentPeriodStart: new Date(periodStartSeconds * 1000),
              currentPeriodEnd: new Date(periodEndSeconds * 1000),
            }),
          cancelAtPeriodEnd,
          ...(sub.cancel_at != null && { cancelAt: new Date(sub.cancel_at * 1000) }),
        };
      }

      case 'customer.subscription.deleted': {
        const sub = event.data.object as Stripe.Subscription;
        return {
          type: 'subscription.cancelled',
          provider: 'STRIPE',
          providerCustomerId: sub.customer as string,
          providerSubscriptionId: sub.id,
          subscriptionStatus: 'cancelled',
        };
      }

      case 'invoice.payment_succeeded': {
        const invoice = event.data.object as Stripe.Invoice;
        return {
          type: 'payment.succeeded',
          provider: 'STRIPE',
          providerCustomerId: invoice.customer as string,
          providerSubscriptionId: this.resolveSubscriptionIdFromInvoice(invoice),
          // Since basil, Invoice.payment_intent no longer exists (an invoice can
          // now settle via multiple partial payments — see Invoice.payments,
          // which requires an expand we don't request on webhook payloads). The
          // Invoice id itself is always present and unique per billing-cycle
          // charge, so it's the stable idempotency key here instead.
          providerPaymentId: invoice.id,
          paymentStatus: 'succeeded',
          paymentMethod: 'CARD',
          amountMinorUnits: invoice.amount_paid,
          currency: invoice.currency?.toUpperCase() as Currency | undefined,
        };
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object as Stripe.Invoice;
        return {
          type: 'payment.failed',
          provider: 'STRIPE',
          providerCustomerId: invoice.customer as string,
          providerSubscriptionId: this.resolveSubscriptionIdFromInvoice(invoice),
          paymentStatus: 'failed',
        };
      }

      default:
        return null;
    }
  }

  // Since basil, Invoice.subscription no longer exists — the generating
  // subscription now lives at invoice.parent.subscription_details.subscription,
  // gated behind invoice.parent.type (docs.stripe.com/changelog/basil/
  // 2025-03-31/adds-new-parent-field-to-invoicing-objects). A manually-created
  // invoice (parent.type === 'quote_details', or no parent at all) has none.
  private resolveSubscriptionIdFromInvoice(invoice: Stripe.Invoice): string | undefined {
    if (invoice.parent?.type !== 'subscription_details') return undefined;
    const subscription = invoice.parent.subscription_details?.subscription;
    return typeof subscription === 'string' ? subscription : subscription?.id;
  }

  // Since basil, current_period_start/end live per subscription item, not on
  // the Subscription object itself (see the customer.subscription.updated
  // case above). CVPilot only ever sells single-price subscriptions, so the
  // first item's period end is THE subscription's period end. Single source
  // of truth, reused both for the currentPeriodEnd field and for the
  // cancel_at-equals-period-end comparison in resolveCancelAtPeriodEnd —
  // duplicating this lookup would risk the two ever going out of sync.
  private resolveCurrentPeriodEndSeconds(sub: Stripe.Subscription): number | undefined {
    return sub.items.data[0]?.current_period_end;
  }

  // Internal meaning: "this subscription is scheduled to lose paid access at
  // the current billing period's end" — deliberately NOT a direct mirror of
  // Stripe's own cancel_at_period_end boolean. See InternalBillingEvent's
  // cancelAtPeriodEnd docstring for the full rationale; summary of the
  // production evidence that proved the direct-mirror assumption wrong
  // (2026-09-03 incident, a real webhook payload for a subscription the
  // Stripe Dashboard displayed as "Cancels Oct 3, 2026"):
  //   status: "active", cancel_at_period_end: false,
  //   cancel_at: 1791043725, canceled_at: 1788457549,
  //   cancellation_details.reason: "cancellation_requested",
  //   items.data[0].current_period_end: 1791043725
  // cancel_at exactly equals the period end here — under CVPilot's current
  // Stripe API version/billing mode, the Customer Portal's "cancel at
  // period end" flow apparently sets cancel_at to a timestamp rather than
  // setting the classic cancel_at_period_end=true boolean.
  //
  // Deliberately NOT using canceled_at for this at all: canceled_at is
  // populated the moment cancellation is *requested*, not when access
  // actually ends — the exact production payload above has canceled_at set
  // while status is still "active" and the subscription is still fully
  // entitled. Treating canceled_at as "access has ended" would immediately
  // downgrade a still-paying, still-entitled customer.
  private resolveCancelAtPeriodEnd(sub: Stripe.Subscription, periodEndSeconds?: number): boolean {
    if (sub.cancel_at_period_end) return true;
    return sub.cancel_at != null && periodEndSeconds != null && sub.cancel_at === periodEndSeconds;
  }

  // Both billing products — and the legacy Student price, if configured —
  // resolve to the same 'pro' entitlement. This is the one place the old
  // Student price id is still consulted: removing it here (rather than just
  // from productToPriceId/CreateCheckoutDto) would silently downgrade any
  // still-live Student subscriber to 'free' on their next webhook event,
  // even though nothing about their actual Stripe subscription changed.
  private resolvePlanFromSubscription(sub: Stripe.Subscription): Plan {
    const priceId = sub.items.data[0]?.price.id;
    if (!priceId) return 'free';
    if (this.legacyStudentPriceId && priceId === this.legacyStudentPriceId) return 'pro';
    if (Object.values(this.productToPriceId).includes(priceId)) return 'pro';
    return 'free';
  }

  // Unlike resolvePlanFromSubscription, this deliberately returns undefined
  // for the legacy Student price (and anything else unrecognised) — there
  // is no current BillingProduct to report for a purchase option that no
  // longer exists, only a Plan-level entitlement to preserve.
  private resolveBillingProductFromSubscription(
    sub: Stripe.Subscription,
  ): BillingProduct | undefined {
    const priceId = sub.items.data[0]?.price.id;
    for (const [product, id] of Object.entries(this.productToPriceId) as [
      BillingProduct,
      string,
    ][]) {
      if (id === priceId) return product;
    }
    return undefined;
  }

  private mapStripeStatus(status: Stripe.Subscription.Status): SubscriptionStatus {
    switch (status) {
      case 'active':
        return 'active';
      case 'past_due':
        return 'past_due';
      case 'canceled':
        return 'cancelled';
      case 'trialing':
        return 'trialing';
      default:
        return 'incomplete';
    }
  }
}
