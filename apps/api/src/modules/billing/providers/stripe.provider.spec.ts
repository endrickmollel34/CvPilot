import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { Logger, ServiceUnavailableException, BadRequestException } from '@nestjs/common';

import { StripePaymentProvider } from './stripe.provider';

// stripe is a real HTTP client constructed directly in the provider's
// constructor — mocked here so tests never make network calls. It exports
// its client as a plain callable (no __esModule marker), so a bare jest.fn()
// constructor mock matches its real shape under esModuleInterop.
const mockCheckoutSessionsCreate = jest.fn();
const mockCheckoutSessionsRetrieve = jest.fn();
const mockCheckoutSessionsList = jest.fn();
const mockPortalSessionsCreate = jest.fn();
const mockWebhooksConstructEvent = jest.fn();
const mockSubscriptionsCancel = jest.fn();
// Stripe explicitly does not guarantee webhook delivery order (see
// docs.stripe.com/webhooks#event-ordering) — the provider re-fetches the
// live subscription rather than trusting the payload embedded in a
// customer.subscription.updated event, so every test for that event type
// must mock this, not just the webhook payload.
const mockSubscriptionsRetrieve = jest.fn();
const mockPriceRetrieve = jest.fn();

jest.mock('stripe', () =>
  jest.fn().mockImplementation(() => ({
    prices: { retrieve: (...args: unknown[]) => mockPriceRetrieve(...args) },
    checkout: {
      sessions: {
        create: (...args: unknown[]) => mockCheckoutSessionsCreate(...args),
        retrieve: (...args: unknown[]) => mockCheckoutSessionsRetrieve(...args),
        list: (...args: unknown[]) => mockCheckoutSessionsList(...args),
      },
    },
    billingPortal: {
      sessions: { create: (...args: unknown[]) => mockPortalSessionsCreate(...args) },
    },
    webhooks: { constructEvent: (...args: unknown[]) => mockWebhooksConstructEvent(...args) },
    subscriptions: {
      cancel: (...args: unknown[]) => mockSubscriptionsCancel(...args),
      retrieve: (...args: unknown[]) => mockSubscriptionsRetrieve(...args),
    },
  })),
);

// A representative live Stripe.Subscription as returned by
// stripe.subscriptions.retrieve() — this is what the provider now derives
// every customer.subscription.updated field from, never the webhook's own
// embedded (possibly stale/out-of-order) event.data.object snapshot.
function liveSubscription(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sub_1',
    customer: 'cus_1',
    status: 'active',
    cancel_at_period_end: false,
    items: {
      data: [
        {
          price: { id: 'price_pro_real123' },
          current_period_start: 1_700_000_000,
          current_period_end: 1_702_592_000,
        },
      ],
    },
    ...overrides,
  };
}

// STRIPE_PRICE_PRO_MONTHLY intentionally keeps the same literal value it had
// before this change ('price_pro_real123') so liveSubscription()'s existing
// default fixture continues resolving to plan 'pro' / billingProduct
// 'pro_monthly' unchanged — only the two genuinely new prices get new ids.
function makeConfig(overrides: Record<string, string> = {}) {
  const vals: Record<string, string> = {
    STRIPE_SECRET_KEY: 'sk_test_real123',
    STRIPE_WEBHOOK_SECRET: 'whsec_real123',
    STRIPE_PRICE_PRO_MONTHLY_INTRO: 'price_pro_intro_real123',
    STRIPE_PRICE_PRO_MONTHLY: 'price_pro_real123',
    STRIPE_PRICE_PRO_ANNUAL: 'price_pro_annual_real123',
    STRIPE_PRICE_STUDENT_MONTHLY: 'price_student_real123',
    ...overrides,
  };
  return {
    getOrThrow: jest.fn((key: string) => vals[key]),
    // resolveOptionalApiKey (used for the legacy Student price id) reads
    // via ConfigService.get(), not getOrThrow() — see stripe.provider.ts.
    get: jest.fn((key: string) => vals[key]),
  };
}

async function buildProvider(config: {
  getOrThrow: jest.Mock;
  get: jest.Mock;
}): Promise<StripePaymentProvider> {
  const module: TestingModule = await Test.createTestingModule({
    providers: [StripePaymentProvider, { provide: ConfigService, useValue: config }],
  }).compile();
  return module.get<StripePaymentProvider>(StripePaymentProvider);
}

const CHECKOUT_PARAMS = {
  userId: 'user-1',
  product: 'pro_monthly' as const,
  currency: 'EUR' as const,
  successUrl: 'https://app.example.com/dashboard?checkout=success',
  cancelUrl: 'https://app.example.com/dashboard?checkout=cancelled',
};

describe('StripePaymentProvider', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('production launch guard', () => {
    const config = { NODE_ENV: 'production', STRIPE_SECRET_KEY: 'rk_live_fixture' };
    const annual = {
      livemode: true,
      active: true,
      currency: 'eur',
      unit_amount: 7999,
      type: 'recurring',
      billing_scheme: 'per_unit',
      recurring: { interval: 'year', interval_count: 1, usage_type: 'licensed' },
    };
    it.each(['sk_test_fixture', 'rk_test_fixture'])('blocks production with %s', async (key) => {
      const provider = await buildProvider(makeConfig({ ...config, STRIPE_SECRET_KEY: key }));
      await expect(provider.createCheckoutSession(CHECKOUT_PARAMS)).rejects.toThrow(
        ServiceUnavailableException,
      );
      expect(mockPriceRetrieve).not.toHaveBeenCalled();
      expect(mockCheckoutSessionsCreate).not.toHaveBeenCalled();
    });
    it('rejects a signed test event before mapping it', async () => {
      const provider = await buildProvider(makeConfig(config));
      mockWebhooksConstructEvent.mockReturnValueOnce({
        livemode: false,
        type: 'invoice.payment_succeeded',
      });
      await expect(
        provider.verifyAndParseWebhook({ rawBody: Buffer.from('{}'), signature: 'fixture' }),
      ).rejects.toThrow('mode mismatch');
    });
    it.each([
      { active: false },
      { livemode: false },
      { currency: 'gbp' },
      { unit_amount: 7998 },
      { recurring: { ...annual.recurring, interval_count: 2 } },
      { recurring: { ...annual.recurring, interval: 'month' } },
      { recurring: { ...annual.recurring, usage_type: 'metered' } },
    ])('blocks incorrect annual pricing %j', async (change) => {
      const provider = await buildProvider(makeConfig(config));
      mockPriceRetrieve.mockResolvedValueOnce({ ...annual, ...change });
      await expect(
        provider.createCheckoutSession({ ...CHECKOUT_PARAMS, product: 'pro_annual' }),
      ).rejects.toThrow(ServiceUnavailableException);
      expect(mockCheckoutSessionsCreate).not.toHaveBeenCalled();
    });
    it('checks both pinned monthly prices before creating a session', async () => {
      const provider = await buildProvider(makeConfig(config));
      mockPriceRetrieve
        .mockResolvedValueOnce({ ...annual, unit_amount: 299, type: 'one_time', recurring: null })
        .mockResolvedValueOnce({
          ...annual,
          unit_amount: 1499,
          recurring: { ...annual.recurring, interval: 'month' },
        });
      mockCheckoutSessionsCreate.mockResolvedValueOnce({ id: 'fixture', url: null });
      await provider.createCheckoutSession({
        ...CHECKOUT_PARAMS,
        priceIds: ['price_a', 'price_b'],
      });
      expect(mockPriceRetrieve.mock.calls).toEqual([['price_a'], ['price_b']]);
      expect(mockCheckoutSessionsCreate).toHaveBeenCalledTimes(1);
    });
    it('permits the exact annual price with a live secret key', async () => {
      const provider = await buildProvider(
        makeConfig({ ...config, STRIPE_SECRET_KEY: 'sk_live_fixture' }),
      );
      mockPriceRetrieve.mockResolvedValueOnce(annual);
      mockCheckoutSessionsCreate.mockResolvedValueOnce({ id: 'fixture', url: null });
      await provider.createCheckoutSession({ ...CHECKOUT_PARAMS, product: 'pro_annual' });
      expect(mockCheckoutSessionsCreate).toHaveBeenCalledTimes(1);
    });
  });

  it('allows Free startup with all Stripe settings absent and rejects paid requests locally', async () => {
    const provider = await buildProvider({
      get: jest.fn((key) => (key === 'NODE_ENV' ? 'production' : undefined)),
      getOrThrow: jest.fn(),
    });
    await expect(provider.createCheckoutSession(CHECKOUT_PARAMS)).rejects.toThrow(
      /not configured.*STRIPE_\*/,
    );
    expect(mockCheckoutSessionsCreate).not.toHaveBeenCalled();
    expect(mockPriceRetrieve).not.toHaveBeenCalled();
  });

  // ─── Configuration guard ────────────────────────────────────────────────────

  describe('configuration guard', () => {
    it.each([
      'STRIPE_SECRET_KEY',
      'STRIPE_WEBHOOK_SECRET',
      'STRIPE_PRICE_PRO_MONTHLY_INTRO',
      'STRIPE_PRICE_PRO_MONTHLY',
      'STRIPE_PRICE_PRO_ANNUAL',
    ])(
      'rejects createCheckoutSession with a controlled error when %s is a placeholder',
      async (key) => {
        const provider = await buildProvider(makeConfig({ [key]: 'placeholder' }));

        await expect(provider.createCheckoutSession(CHECKOUT_PARAMS)).rejects.toThrow(
          ServiceUnavailableException,
        );
        expect(mockCheckoutSessionsCreate).not.toHaveBeenCalled();
      },
    );

    it('rejects createCustomerPortalSession when Stripe is not configured', async () => {
      const provider = await buildProvider(makeConfig({ STRIPE_SECRET_KEY: 'placeholder' }));

      await expect(
        provider.createCustomerPortalSession({
          providerCustomerId: 'cus_1',
          returnUrl: 'https://app.example.com/dashboard',
        }),
      ).rejects.toThrow(ServiceUnavailableException);
      expect(mockPortalSessionsCreate).not.toHaveBeenCalled();
    });

    it('rejects verifyAndParseWebhook when Stripe is not configured', async () => {
      const provider = await buildProvider(makeConfig({ STRIPE_WEBHOOK_SECRET: 'placeholder' }));

      await expect(
        provider.verifyAndParseWebhook({ rawBody: Buffer.from('{}'), signature: 'sig' }),
      ).rejects.toThrow(ServiceUnavailableException);
      expect(mockWebhooksConstructEvent).not.toHaveBeenCalled();
    });

    it('rejects cancelSubscription when Stripe is not configured', async () => {
      const provider = await buildProvider(makeConfig({ STRIPE_PRICE_PRO_MONTHLY: 'placeholder' }));

      await expect(provider.cancelSubscription('sub_1')).rejects.toThrow(
        ServiceUnavailableException,
      );
      expect(mockSubscriptionsCancel).not.toHaveBeenCalled();
    });

    it('does not throw the raw Stripe SDK error — the message is a controlled, actionable one', async () => {
      const provider = await buildProvider(makeConfig({ STRIPE_SECRET_KEY: 'placeholder' }));

      await expect(provider.createCheckoutSession(CHECKOUT_PARAMS)).rejects.toThrow(
        /not configured.*STRIPE_\*/,
      );
    });
  });

  // ─── Normal operation when properly configured ─────────────────────────────

  describe('when properly configured', () => {
    it('sends the frozen prices, expiry, attempt metadata, and stable idempotency key', async () => {
      const provider = await buildProvider(makeConfig());
      mockCheckoutSessionsCreate.mockResolvedValue({ id: 'cs_new', url: 'http://checkout' });
      await provider.createCheckoutSession({
        ...CHECKOUT_PARAMS,
        idempotencyKey: 'attempt-1',
        expiresAt: 1900000000,
        priceIds: ['price_frozen'],
      });
      expect(mockCheckoutSessionsCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          expires_at: 1900000000,
          line_items: [{ price: 'price_frozen', quantity: 1 }],
          metadata: expect.objectContaining({ checkoutAttemptId: 'attempt-1' }),
        }),
        { idempotencyKey: 'attempt-1' },
      );
    });

    it('recovers by attempt metadata across every page of the listing', async () => {
      const provider = await buildProvider(makeConfig());
      mockCheckoutSessionsList.mockReturnValue(
        (async function* () {
          yield { id: 'cs_other', metadata: { checkoutAttemptId: 'other' } };
          yield {
            id: 'cs_recovered',
            status: 'open',
            url: 'http://recovered',
            metadata: { checkoutAttemptId: 'attempt-1' },
          };
        })(),
      );
      await expect(
        provider.findCheckoutSession(
          { ...CHECKOUT_PARAMS, idempotencyKey: 'attempt-1', expiresAt: 200 },
          100,
          null,
        ),
      ).resolves.toEqual({ id: 'cs_recovered', status: 'open', url: 'http://recovered' });
      expect(mockCheckoutSessionsList).toHaveBeenCalledWith({
        limit: 100,
      });
    });

    it('propagates a failed recovery listing instead of reporting no session', async () => {
      const provider = await buildProvider(makeConfig());
      mockCheckoutSessionsList.mockReturnValue(
        (async function* () {
          yield { metadata: { checkoutAttemptId: 'another-attempt' } };
          throw new Error('Stripe unavailable');
        })(),
      );
      await expect(provider.findCheckoutSession(CHECKOUT_PARAMS, 100, null)).rejects.toThrow(
        'Stripe unavailable',
      );
    });

    it('recovers a lost response when Stripe created the session before the application clock timestamp', async () => {
      const provider = await buildProvider(makeConfig());
      mockCheckoutSessionsList.mockImplementation((query: { created?: { gte: number } }) =>
        (async function* () {
          const stripeCreatedSeconds = 99;
          if (!query.created || stripeCreatedSeconds >= query.created.gte) {
            yield {
              id: 'cs_clock_skew',
              created: stripeCreatedSeconds,
              status: 'open',
              url: 'http://recovered',
              metadata: { checkoutAttemptId: 'attempt-skew' },
            };
          }
        })(),
      );
      await expect(
        provider.findCheckoutSession(
          { ...CHECKOUT_PARAMS, idempotencyKey: 'attempt-skew', expiresAt: 3700 },
          100,
          null,
        ),
      ).resolves.toEqual({ id: 'cs_clock_skew', status: 'open', url: 'http://recovered' });
    });

    it('retrieves an expired session by id', async () => {
      const provider = await buildProvider(makeConfig());
      mockCheckoutSessionsRetrieve.mockResolvedValue({
        id: 'cs_expired',
        status: 'expired',
        url: null,
      });
      await expect(
        provider.findCheckoutSession(CHECKOUT_PARAMS, 100, 'cs_expired'),
      ).resolves.toEqual({ id: 'cs_expired', status: 'expired', url: null });
      expect(mockCheckoutSessionsRetrieve).toHaveBeenCalledWith('cs_expired');
    });

    it('reconciles completed sessions using live subscription state and the original attempt identity', async () => {
      const provider = await buildProvider(makeConfig());
      mockCheckoutSessionsRetrieve.mockResolvedValue({
        id: 'cs_complete',
        mode: 'subscription',
        status: 'complete',
        url: null,
        customer: 'cus_1',
        subscription: 'sub_1',
        metadata: {
          internalUserId: 'user-1',
          product: 'pro_monthly',
          checkoutAttemptId: 'attempt-1',
        },
      });
      mockSubscriptionsRetrieve.mockResolvedValue(
        liveSubscription({ status: 'trialing', cancel_at_period_end: true }),
      );
      const result = await provider.findCheckoutSession(CHECKOUT_PARAMS, 100, 'cs_complete');
      expect(result?.activation).toEqual(
        expect.objectContaining({
          providerSubscriptionId: 'sub_1',
          subscriptionStatus: 'trialing',
          cancelAtPeriodEnd: true,
          metadata: {
            internalUserId: 'user-1',
            sessionId: 'cs_complete',
            checkoutAttemptId: 'attempt-1',
          },
        }),
      );
    });
    it('creates a Pro Monthly checkout session with the one-time intro price + recurring price, and a 7-day trial', async () => {
      const provider = await buildProvider(makeConfig());
      mockCheckoutSessionsCreate.mockResolvedValue({
        url: 'https://checkout.stripe.com/pro-monthly-session',
      });

      const result = await provider.createCheckoutSession(CHECKOUT_PARAMS); // product: 'pro_monthly'

      expect(mockCheckoutSessionsCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'subscription',
          line_items: [
            { price: 'price_pro_intro_real123', quantity: 1 },
            { price: 'price_pro_real123', quantity: 1 },
          ],
          subscription_data: { trial_period_days: 7 },
          success_url: CHECKOUT_PARAMS.successUrl,
          cancel_url: CHECKOUT_PARAMS.cancelUrl,
          metadata: { internalUserId: 'user-1', product: 'pro_monthly' },
        }),
      );
      expect(result).toEqual({ url: 'https://checkout.stripe.com/pro-monthly-session' });
    });

    it('creates a Pro Annual checkout session with only the annual recurring price and no trial', async () => {
      const provider = await buildProvider(makeConfig());
      mockCheckoutSessionsCreate.mockResolvedValue({
        url: 'https://checkout.stripe.com/pro-annual-session',
      });

      await provider.createCheckoutSession({ ...CHECKOUT_PARAMS, product: 'pro_annual' });

      expect(mockCheckoutSessionsCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          line_items: [{ price: 'price_pro_annual_real123', quantity: 1 }],
          metadata: { internalUserId: 'user-1', product: 'pro_annual' },
        }),
      );
      const callArgs = mockCheckoutSessionsCreate.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(callArgs['subscription_data']).toBeUndefined();
    });

    it('attaches an existing Stripe customer id when one is supplied', async () => {
      const provider = await buildProvider(makeConfig());
      mockCheckoutSessionsCreate.mockResolvedValue({ url: 'https://checkout.stripe.com/session' });

      await provider.createCheckoutSession({
        ...CHECKOUT_PARAMS,
        providerCustomerId: 'cus_existing',
      });

      expect(mockCheckoutSessionsCreate).toHaveBeenCalledWith(
        expect.objectContaining({ customer: 'cus_existing' }),
      );
    });

    it('creates a customer portal session', async () => {
      const provider = await buildProvider(makeConfig());
      mockPortalSessionsCreate.mockResolvedValue({
        url: 'https://billing.stripe.com/portal-session',
      });

      const result = await provider.createCustomerPortalSession({
        providerCustomerId: 'cus_1',
        returnUrl: 'https://app.example.com/dashboard',
      });

      expect(mockPortalSessionsCreate).toHaveBeenCalledWith({
        customer: 'cus_1',
        return_url: 'https://app.example.com/dashboard',
      });
      expect(result).toEqual({ url: 'https://billing.stripe.com/portal-session' });
    });

    // checkout.session.completed now re-fetches the live subscription rather
    // than assuming 'active' — pro_monthly's checkout creates the
    // subscription with subscription_data.trial_period_days: 7, so its real
    // initial status is 'trialing' for the first 7 days, not 'active'.
    it('verifies and maps a checkout.session.completed webhook event for Pro Monthly — re-fetches live status since it starts trialing', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        type: 'checkout.session.completed',
        data: {
          object: {
            mode: 'subscription',
            customer: 'cus_1',
            subscription: 'sub_1',
            currency: 'eur',
            metadata: { internalUserId: 'user-1', product: 'pro_monthly' },
            id: 'cs_1',
          },
        },
      });
      mockSubscriptionsRetrieve.mockResolvedValue(
        liveSubscription({
          status: 'trialing',
          items: {
            data: [
              {
                price: { id: 'price_pro_real123' },
                current_period_start: 1_700_000_000,
                current_period_end: 1_700_604_800, // +7 days
              },
            ],
          },
        }),
      );

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(mockSubscriptionsRetrieve).toHaveBeenCalledWith('sub_1');
      expect(result).toEqual(
        expect.objectContaining({
          type: 'subscription.activated',
          provider: 'STRIPE',
          providerCustomerId: 'cus_1',
          providerSubscriptionId: 'sub_1',
          plan: 'pro',
          billingProduct: 'pro_monthly',
          subscriptionStatus: 'trialing',
          currentPeriodStart: new Date(1_700_000_000 * 1000),
          currentPeriodEnd: new Date(1_700_604_800 * 1000),
        }),
      );
    });

    it('verifies and maps a checkout.session.completed webhook event for Pro Annual — immediately active, no trial', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        type: 'checkout.session.completed',
        data: {
          object: {
            mode: 'subscription',
            customer: 'cus_1',
            subscription: 'sub_1',
            currency: 'eur',
            metadata: { internalUserId: 'user-1', product: 'pro_annual' },
            id: 'cs_1',
          },
        },
      });
      mockSubscriptionsRetrieve.mockResolvedValue(
        liveSubscription({
          status: 'active',
          items: {
            data: [
              {
                price: { id: 'price_pro_annual_real123' },
                current_period_start: 1_700_000_000,
                current_period_end: 1_731_536_000, // +365 days
              },
            ],
          },
        }),
      );

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toEqual(
        expect.objectContaining({
          type: 'subscription.activated',
          plan: 'pro',
          billingProduct: 'pro_annual',
          subscriptionStatus: 'active',
        }),
      );
    });

    it.each([
      ['active', 'active'],
      ['past_due', 'past_due'],
      ['canceled', 'cancelled'],
      ['trialing', 'trialing'],
      ['unpaid', 'incomplete'], // anything unrecognised falls back to 'incomplete'
    ])(
      'maps a customer.subscription.updated event with Stripe status "%s" to "%s"',
      async (stripeStatus, expectedStatus) => {
        const provider = await buildProvider(makeConfig());
        // The embedded webhook payload only needs to carry the subscription
        // id — every other field is deliberately NOT set here, to prove the
        // result comes from the live re-fetch below, not this snapshot.
        mockWebhooksConstructEvent.mockReturnValue({
          id: 'evt_1',
          type: 'customer.subscription.updated',
          data: { object: { id: 'sub_1' } },
        });
        mockSubscriptionsRetrieve.mockResolvedValue(
          liveSubscription({ status: stripeStatus, cancel_at_period_end: false }),
        );

        const result = await provider.verifyAndParseWebhook({
          rawBody: Buffer.from('{}'),
          signature: 'sig',
        });

        expect(mockSubscriptionsRetrieve).toHaveBeenCalledWith('sub_1');
        expect(result).toEqual(
          expect.objectContaining({
            type: 'subscription.updated',
            providerCustomerId: 'cus_1',
            providerSubscriptionId: 'sub_1',
            plan: 'pro',
            subscriptionStatus: expectedStatus,
            cancelAtPeriodEnd: false,
            currentPeriodStart: new Date(1_700_000_000 * 1000),
            currentPeriodEnd: new Date(1_702_592_000 * 1000),
          }),
        );
      },
    );

    it('maps a customer.subscription.updated event with cancel_at_period_end true', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        id: 'evt_2',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_1' } },
      });
      mockSubscriptionsRetrieve.mockResolvedValue(liveSubscription({ cancel_at_period_end: true }));

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toEqual(
        expect.objectContaining({
          plan: 'pro',
          subscriptionStatus: 'active',
          cancelAtPeriodEnd: true,
        }),
      );
    });

    // Backward compatibility (see the pricing restructure report): Student
    // is no longer offered for new checkout, but an existing Student
    // subscriber's webhook events must keep resolving to the Pro
    // entitlement rather than silently falling back to 'free' the moment
    // the old price id is removed from productToPriceId.
    it('maps a legacy Student Stripe price id to the Pro entitlement, with no current billingProduct', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        id: 'evt_legacy_student',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_1' } },
      });
      mockSubscriptionsRetrieve.mockResolvedValue(
        liveSubscription({
          items: {
            data: [
              {
                price: { id: 'price_student_real123' },
                current_period_start: 1_700_000_000,
                current_period_end: 1_702_592_000,
              },
            ],
          },
        }),
      );

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toEqual(expect.objectContaining({ plan: 'pro', billingProduct: undefined }));
    });

    it('does not resolve to Pro for a legacy Student price when STRIPE_PRICE_STUDENT_MONTHLY is not configured in this environment', async () => {
      const provider = await buildProvider(makeConfig({ STRIPE_PRICE_STUDENT_MONTHLY: '' }));
      mockWebhooksConstructEvent.mockReturnValue({
        id: 'evt_no_legacy',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_1' } },
      });
      mockSubscriptionsRetrieve.mockResolvedValue(
        liveSubscription({
          items: {
            data: [
              {
                price: { id: 'price_student_real123' },
                current_period_start: 1_700_000_000,
                current_period_end: 1_702_592_000,
              },
            ],
          },
        }),
      );

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toEqual(expect.objectContaining({ plan: 'free' }));
    });

    it("resolves plan 'pro' and billingProduct 'pro_monthly' for a subscription on the Pro Monthly price", async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        id: 'evt_monthly',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_1' } },
      });
      mockSubscriptionsRetrieve.mockResolvedValue(liveSubscription());

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toEqual(
        expect.objectContaining({ plan: 'pro', billingProduct: 'pro_monthly' }),
      );
    });

    it("resolves plan 'pro' and billingProduct 'pro_annual' for a subscription on the Pro Annual price", async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        id: 'evt_annual',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_1' } },
      });
      mockSubscriptionsRetrieve.mockResolvedValue(
        liveSubscription({
          items: {
            data: [
              {
                price: { id: 'price_pro_annual_real123' },
                current_period_start: 1_700_000_000,
                current_period_end: 1_731_536_000,
              },
            ],
          },
        }),
      );

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toEqual(
        expect.objectContaining({ plan: 'pro', billingProduct: 'pro_annual' }),
      );
    });

    it('maps an unrecognised price id on customer.subscription.updated to plan "free"', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        id: 'evt_3',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_1' } },
      });
      mockSubscriptionsRetrieve.mockResolvedValue(
        liveSubscription({
          items: {
            data: [
              {
                price: { id: 'price_unknown' },
                current_period_start: 1_700_000_000,
                current_period_end: 1_702_592_000,
              },
            ],
          },
        }),
      );

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toEqual(expect.objectContaining({ plan: 'free' }));
    });

    it('omits currentPeriodStart/End on customer.subscription.updated when the subscription has no items', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        id: 'evt_4',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_1' } },
      });
      mockSubscriptionsRetrieve.mockResolvedValue(liveSubscription({ items: { data: [] } }));

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).not.toHaveProperty('currentPeriodStart');
      expect(result).not.toHaveProperty('currentPeriodEnd');
    });

    // ─── Out-of-order webhook delivery (production incident regression) ────────
    // Stripe explicitly does not guarantee delivery order and explicitly warns
    // against relying on event.created to reconcile it (distinct events can
    // share the same second) — docs.stripe.com/webhooks#event-ordering. A
    // real production incident: cancelling via the Customer Portal produced
    // two customer.subscription.updated deliveries ~1 second apart; the one
    // whose OWN embedded payload still said cancel_at_period_end: false was
    // processed after the one saying true, and a plain last-write-wins
    // persist of the embedded snapshot silently reverted the cancellation in
    // our DB. The fix: never trust the embedded snapshot — re-fetch the live
    // subscription and derive the result from that instead, which is
    // order-independent by construction (any processing order converges on
    // the same live state).

    it('uses the LIVE Stripe subscription for cancelAtPeriodEnd, not the embedded webhook payload — regression test for the production incident where a stale out-of-order delivery reverted a real cancellation', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        id: 'evt_stale',
        type: 'customer.subscription.updated',
        data: {
          object: {
            id: 'sub_1',
            // Stale/lagging embedded snapshot — must be ignored entirely.
            cancel_at_period_end: false,
          },
        },
      });
      mockSubscriptionsRetrieve.mockResolvedValue(liveSubscription({ cancel_at_period_end: true }));

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toEqual(expect.objectContaining({ cancelAtPeriodEnd: true }));
    });

    it('also uses the live state when the embedded payload OVER-reports cancellation — proves order-independence, not just a one-directional bias toward true', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        id: 'evt_stale_2',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_1', cancel_at_period_end: true } },
      });
      mockSubscriptionsRetrieve.mockResolvedValue(
        liveSubscription({ cancel_at_period_end: false }),
      );

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toEqual(expect.objectContaining({ cancelAtPeriodEnd: false }));
    });

    it('re-fetches using the subscription id carried by the webhook event, not a stale/previous id', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        id: 'evt_5',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_specific_id' } },
      });
      mockSubscriptionsRetrieve.mockResolvedValue(liveSubscription({ id: 'sub_specific_id' }));

      await provider.verifyAndParseWebhook({ rawBody: Buffer.from('{}'), signature: 'sig' });

      expect(mockSubscriptionsRetrieve).toHaveBeenCalledWith('sub_specific_id');
    });

    // ─── cancel_at-based period-end cancellation (2026-09-03 incident) ─────────
    // Definitive production evidence: for a Pro subscription the Stripe
    // Dashboard displayed as "Cancels Oct 3, 2026", the real
    // customer.subscription.updated payload was:
    //   status: "active", cancel_at_period_end: false,
    //   cancel_at: 1791043725, canceled_at: 1788457549,
    //   cancellation_details.reason: "cancellation_requested",
    //   items.data[0].current_period_end: 1791043725, schedule: null
    // cancel_at_period_end: false yet cancel_at === current_period_end. Under
    // CVPilot's current Stripe API version/billing mode, the Customer
    // Portal's period-end cancellation flow apparently represents this via
    // `cancel_at` rather than the classic boolean. The commit c4022b7 live
    // re-fetch fix alone was not sufficient — it correctly fetches the live
    // object, but the live object's OWN cancel_at_period_end is false here,
    // so a direct-mirror mapping still produced the wrong (false) result.

    it('treats cancel_at equal to the current period end as a period-end cancellation — exact production incident payload', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        id: 'evt_cancel_at',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_1' } },
      });
      mockSubscriptionsRetrieve.mockResolvedValue(
        liveSubscription({
          status: 'active',
          cancel_at_period_end: false,
          cancel_at: 1_791_043_725,
          canceled_at: 1_788_457_549,
          cancellation_details: { reason: 'cancellation_requested' },
          schedule: null,
          items: {
            data: [
              {
                price: { id: 'price_pro_real123' },
                current_period_start: 1_788_451_725,
                current_period_end: 1_791_043_725,
              },
            ],
          },
        }),
      );

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toEqual(
        expect.objectContaining({
          subscriptionStatus: 'active',
          cancelAtPeriodEnd: true,
          cancelAt: new Date(1_791_043_725 * 1000),
          currentPeriodEnd: new Date(1_791_043_725 * 1000),
        }),
      );
    });

    it('does not classify as a period-end cancellation when cancel_at is null and cancel_at_period_end is false', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        id: 'evt_no_cancel',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_1' } },
      });
      mockSubscriptionsRetrieve.mockResolvedValue(
        liveSubscription({ cancel_at_period_end: false, cancel_at: null }),
      );

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toEqual(expect.objectContaining({ cancelAtPeriodEnd: false }));
      expect(result).not.toHaveProperty('cancelAt');
    });

    it('is true when cancel_at_period_end is true, independent of cancel_at', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        id: 'evt_classic',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_1' } },
      });
      mockSubscriptionsRetrieve.mockResolvedValue(
        liveSubscription({ cancel_at_period_end: true, cancel_at: null }),
      );

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toEqual(expect.objectContaining({ cancelAtPeriodEnd: true }));
    });

    it('does NOT blindly classify a cancel_at that differs from the current period end as a period-end cancellation', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        id: 'evt_future_cancel',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_1' } },
      });
      mockSubscriptionsRetrieve.mockResolvedValue(
        liveSubscription({
          cancel_at_period_end: false,
          // Scheduled to cancel at some future point that is NOT the current
          // period's end (e.g. a multi-period-out cancellation) — must not
          // be conflated with "ends at the current period boundary".
          cancel_at: 1_800_000_000,
          items: {
            data: [
              {
                price: { id: 'price_pro_real123' },
                current_period_start: 1_700_000_000,
                current_period_end: 1_702_592_000,
              },
            ],
          },
        }),
      );

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toEqual(
        expect.objectContaining({
          cancelAtPeriodEnd: false,
          cancelAt: new Date(1_800_000_000 * 1000),
        }),
      );
    });

    it('does not treat a populated canceled_at as ended access while status remains active — exact production payload has both', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        id: 'evt_canceled_at',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_1' } },
      });
      mockSubscriptionsRetrieve.mockResolvedValue(
        liveSubscription({
          status: 'active',
          cancel_at_period_end: false,
          cancel_at: null,
          // canceled_at populated (cancellation requested) while the
          // subscription is still fully active/entitled — must not by
          // itself flip cancelAtPeriodEnd or subscriptionStatus.
          canceled_at: 1_788_457_549,
        }),
      );

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toEqual(
        expect.objectContaining({ subscriptionStatus: 'active', cancelAtPeriodEnd: false }),
      );
    });

    it('maps a customer.subscription.deleted event to subscription.cancelled', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        type: 'customer.subscription.deleted',
        data: {
          object: {
            id: 'sub_1',
            customer: 'cus_1',
          },
        },
      });

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toEqual({
        type: 'subscription.cancelled',
        provider: 'STRIPE',
        providerCustomerId: 'cus_1',
        providerSubscriptionId: 'sub_1',
        subscriptionStatus: 'cancelled',
      });
    });

    it('maps an invoice.payment_succeeded event with amount and currency', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        type: 'invoice.payment_succeeded',
        data: {
          object: {
            id: 'in_1',
            customer: 'cus_1',
            // Since basil, invoice.subscription no longer exists — the
            // generating subscription now lives at
            // parent.subscription_details.subscription. See
            // docs.stripe.com/changelog/basil/2025-03-31/
            // adds-new-parent-field-to-invoicing-objects.
            parent: {
              type: 'subscription_details',
              subscription_details: { subscription: 'sub_1' },
            },
            amount_paid: 999,
            currency: 'gbp',
          },
        },
      });

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toEqual({
        type: 'payment.succeeded',
        provider: 'STRIPE',
        providerCustomerId: 'cus_1',
        providerSubscriptionId: 'sub_1',
        // Since basil, invoice.payment_intent no longer exists (an invoice can
        // settle via multiple partial payments now) — the invoice's own id is
        // the stable idempotency key instead.
        providerPaymentId: 'in_1',
        paymentStatus: 'succeeded',
        paymentMethod: 'CARD',
        amountMinorUnits: 999,
        currency: 'GBP',
      });
    });

    it('maps an invoice.payment_succeeded event with no parent (manually created invoice) to an undefined subscription id', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        type: 'invoice.payment_succeeded',
        data: {
          object: {
            id: 'in_2',
            customer: 'cus_1',
            parent: null,
            amount_paid: 500,
            currency: 'gbp',
          },
        },
      });

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toEqual(
        expect.objectContaining({
          providerSubscriptionId: undefined,
          providerPaymentId: 'in_2',
        }),
      );
    });

    it('maps an invoice.payment_failed event', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        type: 'invoice.payment_failed',
        data: {
          object: {
            id: 'in_3',
            customer: 'cus_1',
            parent: {
              type: 'subscription_details',
              subscription_details: { subscription: 'sub_1' },
            },
          },
        },
      });

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toEqual({
        type: 'payment.failed',
        provider: 'STRIPE',
        providerCustomerId: 'cus_1',
        providerSubscriptionId: 'sub_1',
        paymentStatus: 'failed',
      });
    });

    it('returns null for an unhandled Stripe event type', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockReturnValue({
        type: 'customer.updated',
        data: { object: {} },
      });

      const result = await provider.verifyAndParseWebhook({
        rawBody: Buffer.from('{}'),
        signature: 'sig',
      });

      expect(result).toBeNull();
    });

    it('throws BadRequestException for an invalid webhook signature', async () => {
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockImplementation(() => {
        throw new Error('signature mismatch');
      });

      await expect(
        provider.verifyAndParseWebhook({ rawBody: Buffer.from('{}'), signature: 'bad-sig' }),
      ).rejects.toThrow(BadRequestException);
    });

    // ─── Diagnostics (Production Readiness Phase 1) ──────────────────────────
    // A misconfigured/rotated STRIPE_WEBHOOK_SECRET must leave a trace —
    // previously this failure was completely silent server-side.

    it('logs a warning with the verification-failure reason when the signature is invalid', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockImplementation(() => {
        throw new Error('No signatures found matching the expected signature for payload');
      });

      try {
        await provider.verifyAndParseWebhook({
          rawBody: Buffer.from('{"secret":"do-not-log-me"}'),
          signature: 'super-secret-signature-value',
        });
      } catch {
        // BadRequestException is already asserted separately above.
      }

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('No signatures found matching the expected signature for payload'),
      );

      warnSpy.mockRestore();
    });

    it('never logs the raw body, signature header, or webhook secret on verification failure', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const provider = await buildProvider(makeConfig());
      mockWebhooksConstructEvent.mockImplementation(() => {
        throw new Error('Timestamp outside the tolerance zone');
      });

      try {
        await provider.verifyAndParseWebhook({
          rawBody: Buffer.from('{"secret":"do-not-log-me"}'),
          signature: 'super-secret-signature-value',
        });
      } catch {
        // expected
      }

      const loggedText = warnSpy.mock.calls.map((call) => String(call[0])).join('\n');
      expect(loggedText).not.toContain('do-not-log-me');
      expect(loggedText).not.toContain('super-secret-signature-value');
      expect(loggedText).not.toContain('whsec_real123'); // STRIPE_WEBHOOK_SECRET from makeConfig()

      warnSpy.mockRestore();
    });

    it('cancels a subscription', async () => {
      const provider = await buildProvider(makeConfig());
      mockSubscriptionsCancel.mockResolvedValue(undefined);

      await provider.cancelSubscription('sub_1');

      expect(mockSubscriptionsCancel).toHaveBeenCalledWith('sub_1');
    });
  });
});
