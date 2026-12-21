import { ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';
import { CheckoutCoordinator } from './checkout-coordinator.service';
import type { CheckoutAttemptEntity } from '../../entities/checkout-attempt.entity';
import { SubscriptionEntity } from '../../entities/subscription.entity';
import type { StripePaymentProvider } from './providers/stripe.provider';
import type {
  CheckoutSessionParams,
  PendingCheckoutSession,
} from './providers/payment-provider.interface';

const params: CheckoutSessionParams = {
  userId: 'user-1',
  product: 'pro_monthly',
  currency: 'EUR',
  successUrl: 'http://localhost/success',
  cancelUrl: 'http://localhost/cancel',
};

/** Shared durable-store double with transaction serialization/rollback, NOT a PG integration test. */
function harness() {
  let attempt: CheckoutAttemptEntity | null = null;
  let sub: { status: string; providerSubscriptionId: string } | null = null;
  let tail = Promise.resolve();
  let failSave = false;
  const queries: string[] = [];
  const manager = {
    existsBy: async () => false,
    query: jest.fn(async (sql: string) => {
      queries.push(sql);
      return [{ id: 'user-1' }];
    }),
    getRepository: (entity: unknown) =>
      entity === SubscriptionEntity
        ? {
            findOneBy: async () => sub,
          }
        : {
            findOneBy: async () => (attempt ? structuredClone(attempt) : null),
            save: async (value: CheckoutAttemptEntity) => {
              if (failSave && value.sessionId) {
                failSave = false;
                throw new Error('DB save failed');
              }
              attempt = structuredClone(value);
              return structuredClone(value);
            },
          },
  };
  const dataSource = {
    transaction: async <T>(work: (m: EntityManager) => Promise<T>) => {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      const snapshot = structuredClone(attempt);
      try {
        return await work(manager as unknown as EntityManager);
      } catch (error) {
        attempt = snapshot;
        throw error;
      } finally {
        release();
      }
    },
  } as unknown as DataSource;
  const sessions = new Map<string, PendingCheckoutSession>();
  const stripe = {
    checkoutPriceIds: jest.fn(() => ['price_intro', 'price_monthly']),
    findCheckoutSession: jest.fn(
      async (p: CheckoutSessionParams) => sessions.get(p.idempotencyKey!) ?? null,
    ),
    createCheckoutSession: jest.fn(async (p: CheckoutSessionParams) => {
      const session: PendingCheckoutSession = {
        id: 'cs_' + p.idempotencyKey,
        url: 'http://checkout/' + p.idempotencyKey,
        status: 'open',
      };
      sessions.set(p.idempotencyKey!, session);
      return { id: session.id, url: session.url };
    }),
  };
  const make = () =>
    new CheckoutCoordinator(dataSource, stripe as unknown as StripePaymentProvider);
  const activate = jest.fn(async (event) => {
    sub = {
      status: event.subscriptionStatus ?? 'active',
      providerSubscriptionId: event.providerSubscriptionId,
    };
  });
  return {
    make,
    stripe,
    activate,
    sessions,
    queries,
    manager,
    attempt: () => attempt!,
    setSub: (value: typeof sub) => {
      sub = value;
    },
    failNextSessionSave: () => {
      failSave = true;
    },
  };
}

describe('durable checkout coordination', () => {
  afterEach(() => jest.restoreAllMocks());

  it('serializes concurrent requests from distinct service instances and reuses one session', async () => {
    const h = harness();
    const results = await Promise.all(
      Array.from({ length: 12 }, () => h.make().checkout(params, h.activate)),
    );
    expect(new Set(results.map((r) => r.url)).size).toBe(1);
    expect(h.stripe.createCheckoutSession).toHaveBeenCalledTimes(1);
    expect(h.queries.some((q) => q.includes('FOR UPDATE'))).toBe(true);
    expect(h.attempt().params.idempotencyKey).toBe(h.attempt().attemptId);
  });

  it('reuses persisted parameters and key after a failure and service restart', async () => {
    const h = harness();
    h.stripe.createCheckoutSession.mockRejectedValueOnce(new Error('network unavailable'));
    await expect(h.make().checkout(params, h.activate)).rejects.toThrow('network unavailable');
    const saved = structuredClone(h.attempt());
    await h.make().checkout({ ...params, successUrl: 'http://changed' }, h.activate);
    expect(h.stripe.createCheckoutSession.mock.calls[1]![0]).toEqual(saved.params);
    expect(h.attempt().attemptId).toBe(saved.attemptId);
  });

  it('recovers a response lost after Stripe created a session', async () => {
    const h = harness();
    h.stripe.createCheckoutSession.mockImplementationOnce(async (p) => {
      h.sessions.set(p.idempotencyKey!, { id: 'cs_lost', url: 'http://lost', status: 'open' });
      throw new Error('response lost');
    });
    await expect(h.make().checkout(params, h.activate)).rejects.toThrow('response lost');
    await expect(h.make().checkout(params, h.activate)).resolves.toEqual({ url: 'http://lost' });
    expect(h.stripe.createCheckoutSession).toHaveBeenCalledTimes(1);
  });

  it('recovers after the session-id database write rolls back', async () => {
    const h = harness();
    h.failNextSessionSave();
    await expect(h.make().checkout(params, h.activate)).rejects.toThrow('DB save failed');
    expect(h.attempt().sessionId).toBeNull();
    await h.make().checkout(params, h.activate);
    expect(h.stripe.createCheckoutSession).toHaveBeenCalledTimes(1);
  });

  it('replaces an expired session with a new committed attempt and key', async () => {
    const h = harness();
    await h.make().checkout(params, h.activate);
    const key = h.attempt().attemptId;
    h.sessions.get(key)!.status = 'expired';
    await h.make().checkout(params, h.activate);
    expect(h.attempt().attemptId).not.toBe(key);
    expect(h.stripe.createCheckoutSession).toHaveBeenCalledTimes(2);
  });

  it('recovers an abandoned failed attempt after its creation deadline, even past key retention', async () => {
    const h = harness();
    h.stripe.createCheckoutSession.mockRejectedValueOnce(new Error('Stripe failed'));
    await expect(h.make().checkout(params, h.activate)).rejects.toThrow();
    const old = h.attempt();
    jest.spyOn(Date, 'now').mockReturnValue((old.params.expiresAt! + 172800) * 1000);
    await h.make().checkout(params, h.activate);
    expect(h.attempt().attemptId).not.toBe(old.attemptId);
  });

  it('does not rotate or create when Stripe recovery lookup fails', async () => {
    const h = harness();
    await h.make().checkout(params, h.activate);
    const key = h.attempt().attemptId;
    h.stripe.findCheckoutSession.mockRejectedValueOnce(new Error('Stripe offline'));
    await expect(h.make().checkout(params, h.activate)).rejects.toThrow('Stripe offline');
    expect(h.attempt().attemptId).toBe(key);
    expect(h.stripe.createCheckoutSession).toHaveBeenCalledTimes(1);
  });

  it('bounds an ambiguous failure near expiry without changing request parameters', async () => {
    const h = harness();
    h.stripe.createCheckoutSession.mockRejectedValueOnce(new Error('network'));
    await expect(h.make().checkout(params, h.activate)).rejects.toThrow();
    const old = h.attempt();
    jest.spyOn(Date, 'now').mockReturnValue((old.params.expiresAt! - 600) * 1000);
    await expect(h.make().checkout(params, h.activate)).rejects.toThrow(
      ServiceUnavailableException,
    );
    expect(h.attempt().attemptId).toBe(old.attemptId);
    expect(h.stripe.createCheckoutSession).toHaveBeenCalledTimes(1);
  });

  it('reconciles a completed checkout while its webhook is delayed, without another session', async () => {
    const h = harness();
    await h.make().checkout(params, h.activate);
    const session = h.sessions.get(h.attempt().attemptId)!;
    session.status = 'complete';
    session.activation = {
      type: 'subscription.activated',
      provider: 'STRIPE',
      providerSubscriptionId: 'sub_1',
    };
    await expect(h.make().checkout(params, h.activate)).rejects.toThrow(ForbiddenException);
    expect(h.activate).toHaveBeenCalledTimes(1);
    await expect(h.make().checkout(params, h.activate)).rejects.toThrow(ForbiddenException);
    expect(h.stripe.createCheckoutSession).toHaveBeenCalledTimes(1);
  });

  it('allows a new purchase after the completed subscription is cancelled', async () => {
    const h = harness();
    await h.make().checkout(params, h.activate);
    const key = h.attempt().attemptId;
    Object.assign(h.sessions.get(key)!, {
      status: 'complete',
      activation: { providerSubscriptionId: 'sub_1' },
    });
    h.setSub({ status: 'cancelled', providerSubscriptionId: 'sub_1' });
    await h.make().checkout(params, h.activate);
    expect(h.attempt().attemptId).not.toBe(key);
    expect(h.activate).not.toHaveBeenCalled();
  });

  it('does not create a second session for another plan while one is open', async () => {
    const h = harness();
    await h.make().checkout(params, h.activate);
    await expect(
      h.make().checkout({ ...params, product: 'pro_annual' }, h.activate),
    ).rejects.toThrow(ConflictException);
    expect(h.stripe.createCheckoutSession).toHaveBeenCalledTimes(1);
  });

  it('rechecks eligibility after the reservation commits and before creating a session', async () => {
    const h = harness();
    h.stripe.checkoutPriceIds.mockImplementationOnce(() => {
      h.setSub({ status: 'active', providerSubscriptionId: 'sub_webhook' });
      return ['price_intro', 'price_monthly'];
    });
    await expect(h.make().checkout(params, h.activate)).rejects.toThrow(ForbiddenException);
    expect(h.stripe.createCheckoutSession).not.toHaveBeenCalled();
  });

  it('reconciles completion discovered between reservation and creation', async () => {
    const h = harness();
    h.stripe.findCheckoutSession.mockResolvedValueOnce({
      id: 'cs_completed',
      url: null,
      status: 'complete',
      activation: {
        type: 'subscription.activated',
        provider: 'STRIPE',
        providerSubscriptionId: 'sub_1',
      },
    });
    await expect(h.make().checkout(params, h.activate)).rejects.toThrow(ForbiddenException);
    expect(h.activate).toHaveBeenCalledTimes(1);
    expect(h.stripe.createCheckoutSession).not.toHaveBeenCalled();
  });

  it('does not replace a lost-id session that completed long before its delayed webhook', async () => {
    const h = harness();
    h.stripe.createCheckoutSession.mockRejectedValueOnce(new Error('response lost'));
    await expect(h.make().checkout(params, h.activate)).rejects.toThrow();
    const old = h.attempt();
    h.sessions.set(old.attemptId, {
      id: 'cs_completed',
      url: null,
      status: 'complete',
      activation: {
        type: 'subscription.activated',
        provider: 'STRIPE',
        providerSubscriptionId: 'sub_1',
      },
    });
    jest.spyOn(Date, 'now').mockReturnValue((old.params.expiresAt! + 172800) * 1000);
    await expect(h.make().checkout(params, h.activate)).rejects.toThrow(ForbiddenException);
    expect(h.activate).toHaveBeenCalledTimes(1);
    expect(h.stripe.createCheckoutSession).toHaveBeenCalledTimes(1);
    expect(h.attempt().attemptId).toBe(old.attemptId);
  });
});
