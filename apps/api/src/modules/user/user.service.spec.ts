import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { getRepositoryToken, getDataSourceToken } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';

import { UserService } from './user.service';
import { UserEntity } from '../../entities/user.entity';
import { ProfileEntity } from '../../entities/profile.entity';
import { CvEntity } from '../../entities/cv.entity';
import { CoverLetterEntity } from '../../entities/cover-letter.entity';
import { AnalysisEntity } from '../../entities/analysis.entity';
import { TailoringEntity } from '../../entities/tailoring.entity';
import { SubscriptionEntity } from '../../entities/subscription.entity';
import { AuditLogEntity } from '../../entities/audit-log.entity';
import { StripePaymentProvider } from '../billing/providers/stripe.provider';

// createClerkClient is called unconditionally in UserService's constructor —
// mocked so tests never attempt a real Clerk SDK init.
jest.mock('@clerk/backend', () => ({
  createClerkClient: jest.fn().mockImplementation(() => ({
    users: { getUser: mockGetIdentity, deleteUser: mockDeleteIdentity },
  })),
}));
const mockGetIdentity = jest.fn();
const mockDeleteIdentity = jest.fn();

const mockS3Send = jest.fn();
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest
    .fn()
    .mockImplementation(() => ({ send: (...args: unknown[]) => mockS3Send(...args) })),
  DeleteObjectCommand: jest.fn().mockImplementation((input: unknown) => ({ input })),
}));

const MOCK_USER_A = { id: 'user-a-id', clerkId: 'clerk-a', email: 'a@example.com' };
const MOCK_USER_B = { id: 'user-b-id', clerkId: 'clerk-b', email: 'b@example.com' };

function makeConfig() {
  const vals: Record<string, string> = {
    CLERK_SECRET_KEY: 'sk_test_real',
    CLOUDFLARE_R2_ENDPOINT: 'https://r2.example.com',
    CLOUDFLARE_R2_ACCESS_KEY_ID: 'key',
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'secret',
    CLOUDFLARE_R2_BUCKET_NAME: 'bucket',
  };
  return { getOrThrow: jest.fn((key: string) => vals[key]) };
}

describe('UserService — account erasure (deleteByClerkId)', () => {
  let service: UserService;

  const mockUserRepo = { findOne: jest.fn(), upsert: jest.fn(), findOneByOrFail: jest.fn() };
  const mockProfileRepo = {};
  const mockCvRepo = { find: jest.fn() };
  const mockCoverLetterRepo = { find: jest.fn() };
  const mockSubscriptionRepo = { findOneBy: jest.fn() };
  const mockStripeProvider = { cancelSubscription: jest.fn() };
  const mockManagerDelete = jest.fn();
  const enqueue = jest.fn();
  const mockDataSource = {
    query: jest.fn(async (sql: string) => {
      if (!sql.includes('FROM leased')) return [];
      const [owner_id, keys] = enqueue.mock.calls.at(-1)[1] as [string, string[]];
      return keys.map((object_key) => ({ object_key, owner_id, attempts: 1 }));
    }),
    transaction: jest.fn(
      async (
        cb: (manager: { delete: typeof mockManagerDelete; query: typeof enqueue }) => Promise<void>,
      ) => {
        await cb({ delete: mockManagerDelete, query: enqueue });
      },
    ),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockS3Send.mockResolvedValue(undefined);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserService,
        { provide: getRepositoryToken(UserEntity), useValue: mockUserRepo },
        { provide: getRepositoryToken(ProfileEntity), useValue: mockProfileRepo },
        { provide: getRepositoryToken(CvEntity), useValue: mockCvRepo },
        { provide: getRepositoryToken(CoverLetterEntity), useValue: mockCoverLetterRepo },
        { provide: getRepositoryToken(SubscriptionEntity), useValue: mockSubscriptionRepo },
        { provide: getDataSourceToken(), useValue: mockDataSource },
        { provide: StripePaymentProvider, useValue: mockStripeProvider },
        { provide: ConfigService, useValue: makeConfig() },
      ],
    }).compile();

    service = module.get<UserService>(UserService);

    mockUserRepo.findOne.mockResolvedValue(MOCK_USER_A);
    mockCvRepo.find.mockResolvedValue([]);
    mockCoverLetterRepo.find.mockResolvedValue([]);
    mockSubscriptionRepo.findOneBy.mockResolvedValue(null);
    mockStripeProvider.cancelSubscription.mockResolvedValue(undefined);
  });

  describe('idle storage polling', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      service.onModuleInit();
    });
    afterEach(() => {
      service.onModuleDestroy();
      jest.useRealTimers();
    });

    it('checks an empty queue four times per hour', async () => {
      await jest.advanceTimersByTimeAsync(60 * 60_000);
      expect(mockDataSource.query).toHaveBeenCalledTimes(4);
    });

    it('wakes for a new deletion and checks pending retries every minute', async () => {
      await jest.advanceTimersByTimeAsync(60_000);
      mockCvRepo.find.mockResolvedValue([
        { id: 'cv-1', userId: MOCK_USER_A.id, r2ObjectKey: 'cvs/user-a-id/one.pdf' },
      ]);
      mockS3Send.mockRejectedValueOnce(new Error('offline'));
      await service.deleteByClerkId('clerk-a');
      expect(mockS3Send).toHaveBeenCalledTimes(1);
      mockDataSource.query.mockResolvedValueOnce([
        { object_key: 'cvs/user-a-id/one.pdf', owner_id: MOCK_USER_A.id, attempts: 1 },
      ]);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(mockS3Send).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(mockDataSource.query).toHaveBeenLastCalledWith(
        'SELECT 1 FROM storage_deletions LIMIT 1',
      );
    });

    it('retries a failed queue check next minute', async () => {
      mockDataSource.query.mockRejectedValueOnce(new Error('offline'));
      await jest.advanceTimersByTimeAsync(120_000);
      expect(mockDataSource.query).toHaveBeenCalledTimes(2);
    });
  });

  it('removes only the authenticated Clerk identity before local erasure', async () => {
    await service.deleteByClerkId('clerk-a');
    expect(mockDeleteIdentity).toHaveBeenCalledWith('clerk-a');
    expect(mockDeleteIdentity.mock.invocationCallOrder[0]).toBeLessThan(
      mockDataSource.transaction.mock.invocationCallOrder[0]!,
    );
  });

  it('stops local erasure when Clerk deletion fails', async () => {
    mockDeleteIdentity.mockRejectedValueOnce(new Error('offline'));
    await expect(service.deleteByClerkId('clerk-a')).rejects.toMatchObject({ status: 503 });
    expect(mockDataSource.transaction).not.toHaveBeenCalled();
    expect(mockS3Send).not.toHaveBeenCalled();
  });

  it('does not call Clerk back on a deletion webhook or provision on replay', async () => {
    await service.deleteByClerkId('clerk-a', 'continue');
    mockUserRepo.findOne.mockResolvedValueOnce(null);
    await expect(service.deleteByClerkId('clerk-a', 'continue')).rejects.toMatchObject({
      status: 404,
    });
    expect(mockGetIdentity).not.toHaveBeenCalled();
    expect(mockDeleteIdentity).not.toHaveBeenCalled();
  });

  it('ignores a late sync for a deleted identity and retries transient errors', async () => {
    mockGetIdentity.mockRejectedValueOnce(Object.assign(new Error('gone'), { status: 404 }));
    await expect(service.findOrCreateByClerkId('clerk-a', MOCK_USER_A.email)).resolves.toBeNull();
    mockGetIdentity.mockRejectedValueOnce(new Error('missing identity'));
    await expect(service.findOrCreateByClerkId('clerk-a', MOCK_USER_A.email)).rejects.toThrow(
      'missing identity',
    );
  });

  it('resolves the local account before deleting anything', async () => {
    await service.deleteByClerkId('clerk-a');

    expect(mockUserRepo.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ where: { clerkId: 'clerk-a' } }),
    );
  });

  it('deletes every table scoped strictly to this user — never a bare/unscoped delete', async () => {
    await service.deleteByClerkId('clerk-a');

    expect(mockManagerDelete).toHaveBeenCalledWith(TailoringEntity, { userId: MOCK_USER_A.id });
    expect(mockManagerDelete).toHaveBeenCalledWith(CoverLetterEntity, { userId: MOCK_USER_A.id });
    expect(mockManagerDelete).toHaveBeenCalledWith(AnalysisEntity, { userId: MOCK_USER_A.id });
    expect(mockManagerDelete).toHaveBeenCalledWith(CvEntity, { userId: MOCK_USER_A.id });
    expect(mockManagerDelete).toHaveBeenCalledWith(AuditLogEntity, { userId: MOCK_USER_A.id });
    expect(mockManagerDelete).toHaveBeenCalledWith(UserEntity, { id: MOCK_USER_A.id });
    expect(mockManagerDelete).toHaveBeenCalledTimes(6);
  });

  // ─── audit_logs erasure (quota-audit-retention fix) ────────────────────────
  // The durable quota-usage events AnalysisService/CoverLetterService/
  // TailoringService write on success (see usage-actions.ts) have no FK to
  // anything, so nothing cascades them automatically — they must be erased
  // explicitly, in the same transaction as the rest of this user's data.

  it("deletes this user's audit_logs rows inside the same erasure transaction, scoped to their own internal id", async () => {
    await service.deleteByClerkId('clerk-a');

    expect(mockDataSource.transaction).toHaveBeenCalledTimes(1);
    expect(mockManagerDelete).toHaveBeenCalledWith(AuditLogEntity, { userId: MOCK_USER_A.id });
    // Deleted through the transaction's own EntityManager — not some other,
    // non-transactional repository — mockManagerDelete IS that manager's
    // delete() (see mockDataSource.transaction's cb({ delete: mockManagerDelete })
    // wiring above), so this assertion is inherently about the manager.
  });

  it("deleting user A's account does not delete user B's audit_logs, and vice versa", async () => {
    await service.deleteByClerkId('clerk-a');
    expect(mockManagerDelete).toHaveBeenCalledWith(AuditLogEntity, { userId: MOCK_USER_A.id });
    expect(mockManagerDelete).not.toHaveBeenCalledWith(AuditLogEntity, { userId: MOCK_USER_B.id });

    jest.clearAllMocks();
    mockUserRepo.findOne.mockResolvedValue(MOCK_USER_B);
    mockCvRepo.find.mockResolvedValue([]);
    mockCoverLetterRepo.find.mockResolvedValue([]);
    mockSubscriptionRepo.findOneBy.mockResolvedValue(null);

    await service.deleteByClerkId('clerk-b');
    expect(mockManagerDelete).toHaveBeenCalledWith(AuditLogEntity, { userId: MOCK_USER_B.id });
    expect(mockManagerDelete).not.toHaveBeenCalledWith(AuditLogEntity, { userId: MOCK_USER_A.id });
  });

  it("never issues a delete referencing another user's id (cross-user isolation)", async () => {
    await service.deleteByClerkId('clerk-a');

    for (const call of mockManagerDelete.mock.calls) {
      const criteria = call[1] as Record<string, unknown>;
      expect(Object.values(criteria)).not.toContain(MOCK_USER_B.id);
    }
    expect(mockCvRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: MOCK_USER_A.id } }),
    );
    expect(mockCoverLetterRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: MOCK_USER_A.id } }),
    );
  });

  it('deletes tailorings before cover letters, analyses, and cvs — before the FK-restricted CV rows are removed — and audit_logs before the user row', async () => {
    await service.deleteByClerkId('clerk-a');

    const order = mockManagerDelete.mock.calls.map((call) => (call[0] as { name: string }).name);
    expect(order).toEqual([
      'TailoringEntity',
      'CoverLetterEntity',
      'AnalysisEntity',
      'CvEntity',
      'AuditLogEntity',
      'UserEntity',
    ]);
  });

  it("deleting user A does not touch user B's data when user B is the resolved caller", async () => {
    mockUserRepo.findOne.mockResolvedValue(MOCK_USER_B);

    await service.deleteByClerkId('clerk-b');

    for (const call of mockManagerDelete.mock.calls) {
      const criteria = call[1] as Record<string, unknown>;
      expect(Object.values(criteria)).not.toContain(MOCK_USER_A.id);
      expect(Object.values(criteria)).toContain(MOCK_USER_B.id);
    }
  });

  it('collects shared builder photos once during account erasure', async () => {
    const photoObjectKey = 'cv-photos/user-a-id/cv-1-photo.jpg';
    mockCvRepo.find.mockResolvedValue([
      { id: 'cv-1', userId: MOCK_USER_A.id, r2ObjectKey: null, photoObjectKey },
      { id: 'cv-2', userId: MOCK_USER_A.id, r2ObjectKey: null, photoObjectKey },
    ]);

    await service.deleteByClerkId('clerk-a');

    expect(mockS3Send).toHaveBeenCalledTimes(1);
    expect(mockS3Send).toHaveBeenCalledWith({
      input: expect.objectContaining({ Key: photoObjectKey }),
    });
  });

  it('collects R2 keys from both CVs and cover letters, including previously soft-deleted CVs', async () => {
    mockCvRepo.find.mockResolvedValue([
      { id: 'cv-1', userId: MOCK_USER_A.id, r2ObjectKey: 'cvs/user-a-id/one.pdf' },
      { id: 'cv-2', userId: MOCK_USER_A.id, r2ObjectKey: null }, // builder CV, no R2 file
    ]);
    mockCoverLetterRepo.find.mockResolvedValue([
      { id: 'cl-1', userId: MOCK_USER_A.id, r2ObjectKey: 'cover-letters/user-a-id/one.pdf' },
    ]);

    await service.deleteByClerkId('clerk-a');

    expect(mockCvRepo.find).toHaveBeenCalledWith(expect.objectContaining({ withDeleted: true }));
    expect(mockS3Send).toHaveBeenCalledTimes(2);
  });

  it('deletes R2 objects only after the DB transaction has committed', async () => {
    mockCvRepo.find.mockResolvedValue([
      { id: 'cv-1', userId: MOCK_USER_A.id, r2ObjectKey: 'cvs/user-a-id/one.pdf' },
    ]);
    const callOrder: string[] = [];
    mockDataSource.transaction.mockImplementationOnce(
      async (
        cb: (manager: { delete: typeof mockManagerDelete; query: typeof enqueue }) => Promise<void>,
      ) => {
        callOrder.push('transaction-start');
        await cb({ delete: mockManagerDelete, query: enqueue });
        callOrder.push('transaction-committed');
      },
    );
    mockS3Send.mockImplementationOnce(async () => {
      callOrder.push('r2-delete');
    });

    await service.deleteByClerkId('clerk-a');

    expect(callOrder).toEqual(['transaction-start', 'transaction-committed', 'r2-delete']);
  });

  it('a failed R2 deletion is logged and does not throw or block other deletions', async () => {
    mockCvRepo.find.mockResolvedValue([
      { id: 'cv-1', userId: MOCK_USER_A.id, r2ObjectKey: 'cvs/user-a-id/one.pdf' },
      { id: 'cv-2', userId: MOCK_USER_A.id, r2ObjectKey: 'cvs/user-a-id/two.pdf' },
    ]);
    mockS3Send.mockRejectedValueOnce(new Error('R2 unavailable')).mockResolvedValueOnce(undefined);

    await expect(service.deleteByClerkId('clerk-a')).resolves.toBeUndefined();
    expect(mockS3Send).toHaveBeenCalledTimes(2);
    expect(mockDataSource.query).toHaveBeenCalledWith(expect.stringContaining('SET due_at'), [
      'cvs/user-a-id/one.pdf',
      1,
      30,
    ]);
    expect(mockDataSource.query).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM storage_deletions'),
      ['cvs/user-a-id/two.pdf', 1],
    );
  });

  // Regression test for the production bug: the DB transaction failing (e.g.
  // a deadlock or lock-wait timeout from a concurrent Stripe subscription
  // webhook update) must never be silently absorbed here — AuthService
  // relies on this rejecting so it can report a non-2xx response and let
  // Clerk retry, instead of the row being left permanently un-erased with a
  // webhook that already reported success.
  it('propagates a DB transaction failure and does not proceed to R2 cleanup', async () => {
    mockCvRepo.find.mockResolvedValue([
      { id: 'cv-1', userId: MOCK_USER_A.id, r2ObjectKey: 'cvs/user-a-id/one.pdf' },
    ]);
    mockDataSource.transaction.mockRejectedValueOnce(new Error('deadlock detected'));

    await expect(service.deleteByClerkId('clerk-a', 'continue')).rejects.toThrow(
      'deadlock detected',
    );

    expect(mockS3Send).not.toHaveBeenCalled();
  });

  it('does not attempt R2 deletion for CVs/cover letters without an object key', async () => {
    mockCvRepo.find.mockResolvedValue([
      { id: 'cv-1', userId: MOCK_USER_A.id, r2ObjectKey: undefined },
    ]);

    await service.deleteByClerkId('clerk-a');

    expect(mockS3Send).not.toHaveBeenCalled();
  });

  // ─── Stripe subscription cancellation ───────────────────────────────────────

  describe('Stripe subscription cancellation', () => {
    function subWith(overrides: Partial<{ providerSubscriptionId: string; status: string }>) {
      return {
        userId: MOCK_USER_A.id,
        providerSubscriptionId: 'sub_123',
        provider: 'STRIPE',
        status: 'active',
        ...overrides,
      };
    }

    it.each(['AZAMPAY', 'CLICKPESA'])(
      'keeps %s identifiers out of Stripe during erasure',
      async (provider) => {
        mockSubscriptionRepo.findOneBy.mockResolvedValue({ ...subWith({}), provider });
        await service.deleteByClerkId('clerk-a');
        expect(mockStripeProvider.cancelSubscription).not.toHaveBeenCalled();
        expect(mockManagerDelete).toHaveBeenCalledWith(UserEntity, { id: MOCK_USER_A.id });
      },
    );

    it('uses the Stripe adapter only for a Stripe-owned identifier', async () => {
      mockSubscriptionRepo.findOneBy.mockResolvedValue(
        subWith({ providerSubscriptionId: 'sub_owner' }),
      );
      await service.deleteByClerkId('clerk-a');
      expect(mockStripeProvider.cancelSubscription).toHaveBeenCalledWith('sub_owner');
    });

    it.each(['active', 'trialing', 'past_due', 'incomplete'])(
      'cancels the subscription when status is %s',
      async (status) => {
        mockSubscriptionRepo.findOneBy.mockResolvedValue(subWith({ status }));

        await service.deleteByClerkId('clerk-a');

        expect(mockStripeProvider.cancelSubscription).toHaveBeenCalledWith('sub_123');
      },
    );

    it('cancels an active subscription that is scheduled to cancel at period end (cancelAtPeriodEnd)', async () => {
      // cancelAtPeriodEnd is a separate boolean column, not a status value —
      // the subscription is still 'active' until Stripe actually ends it,
      // so cancellation logic never needs to branch on it: this is
      // exercised the same way as the plain 'active' case above, just with
      // the flag present on the row to prove it doesn't change the outcome.
      mockSubscriptionRepo.findOneBy.mockResolvedValue({
        ...subWith({ status: 'active' }),
        cancelAtPeriodEnd: true,
      });

      await service.deleteByClerkId('clerk-a');

      expect(mockStripeProvider.cancelSubscription).toHaveBeenCalledWith('sub_123');
    });

    it('does not attempt cancellation for an already-cancelled subscription', async () => {
      mockSubscriptionRepo.findOneBy.mockResolvedValue(subWith({ status: 'cancelled' }));

      await service.deleteByClerkId('clerk-a');

      expect(mockStripeProvider.cancelSubscription).not.toHaveBeenCalled();
    });

    it('does not attempt cancellation for a Free user with no subscription row', async () => {
      mockSubscriptionRepo.findOneBy.mockResolvedValue(null);

      await service.deleteByClerkId('clerk-a');

      expect(mockStripeProvider.cancelSubscription).not.toHaveBeenCalled();
      // Erasure still proceeds normally.
      expect(mockManagerDelete).toHaveBeenCalledWith(UserEntity, { id: MOCK_USER_A.id });
    });

    it('does not attempt cancellation when a subscription row exists but has no providerSubscriptionId', async () => {
      mockSubscriptionRepo.findOneBy.mockResolvedValue(
        subWith({ providerSubscriptionId: undefined as unknown as string }),
      );

      await service.deleteByClerkId('clerk-a');

      expect(mockStripeProvider.cancelSubscription).not.toHaveBeenCalled();
    });

    it('cancels the subscription before the DB transaction starts', async () => {
      mockSubscriptionRepo.findOneBy.mockResolvedValue(subWith({}));
      const callOrder: string[] = [];
      mockStripeProvider.cancelSubscription.mockImplementationOnce(async () => {
        callOrder.push('stripe-cancelled');
      });
      mockDataSource.transaction.mockImplementationOnce(
        async (
          cb: (manager: {
            delete: typeof mockManagerDelete;
            query: typeof enqueue;
          }) => Promise<void>,
        ) => {
          callOrder.push('transaction-start');
          await cb({ delete: mockManagerDelete, query: enqueue });
        },
      );

      await service.deleteByClerkId('clerk-a');

      expect(callOrder).toEqual(['stripe-cancelled', 'transaction-start']);
    });

    it("looks up the subscription scoped to this user only (never another user's)", async () => {
      mockSubscriptionRepo.findOneBy.mockResolvedValue(subWith({}));

      await service.deleteByClerkId('clerk-a');

      expect(mockSubscriptionRepo.findOneBy).toHaveBeenCalledWith({ userId: MOCK_USER_A.id });
      expect(mockSubscriptionRepo.findOneBy).not.toHaveBeenCalledWith({ userId: MOCK_USER_B.id });
    });

    describe("cancellationFailure: 'abort' (self-service default)", () => {
      it('throws, and the DB transaction and R2 deletion never begin', async () => {
        mockSubscriptionRepo.findOneBy.mockResolvedValue(subWith({}));
        mockStripeProvider.cancelSubscription.mockRejectedValue(new Error('Stripe API error'));
        mockCvRepo.find.mockResolvedValue([
          { id: 'cv-1', userId: MOCK_USER_A.id, r2ObjectKey: 'cvs/user-a-id/one.pdf' },
        ]);

        await expect(service.deleteByClerkId('clerk-a', 'abort')).rejects.toThrow();

        expect(mockDataSource.transaction).not.toHaveBeenCalled();
        expect(mockManagerDelete).not.toHaveBeenCalled();
        expect(mockS3Send).not.toHaveBeenCalled();
      });

      it('defaults to abort when no behavior is specified', async () => {
        mockSubscriptionRepo.findOneBy.mockResolvedValue(subWith({}));
        mockStripeProvider.cancelSubscription.mockRejectedValue(new Error('Stripe API error'));

        await expect(service.deleteByClerkId('clerk-a')).rejects.toThrow();
        expect(mockDataSource.transaction).not.toHaveBeenCalled();
      });

      it('never exposes the underlying Stripe error to the caller', async () => {
        mockSubscriptionRepo.findOneBy.mockResolvedValue(subWith({}));
        mockStripeProvider.cancelSubscription.mockRejectedValue(
          new Error('sk_live_super_secret_detail_from_stripe'),
        );

        await expect(service.deleteByClerkId('clerk-a', 'abort')).rejects.toMatchObject({
          message: expect.not.stringContaining(
            'sk_live_super_secret_detail_from_stripe',
          ) as unknown as string,
        });
      });
    });

    describe("cancellationFailure: 'continue' (Clerk webhook)", () => {
      it('does not throw, and DB erasure and R2 cleanup both still complete', async () => {
        mockSubscriptionRepo.findOneBy.mockResolvedValue(subWith({}));
        mockStripeProvider.cancelSubscription.mockRejectedValue(new Error('Stripe API error'));
        mockCvRepo.find.mockResolvedValue([
          { id: 'cv-1', userId: MOCK_USER_A.id, r2ObjectKey: 'cvs/user-a-id/one.pdf' },
        ]);

        await expect(service.deleteByClerkId('clerk-a', 'continue')).resolves.toBeUndefined();

        expect(mockManagerDelete).toHaveBeenCalledWith(UserEntity, { id: MOCK_USER_A.id });
        expect(mockS3Send).toHaveBeenCalledWith(
          expect.objectContaining({
            input: expect.objectContaining({ Key: 'cvs/user-a-id/one.pdf' }) as unknown,
          }),
        );
      });

      it('logs an error including the provider subscription id for manual follow-up', async () => {
        const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        mockSubscriptionRepo.findOneBy.mockResolvedValue(
          subWith({ providerSubscriptionId: 'sub_needs_manual_cancel' }),
        );
        mockStripeProvider.cancelSubscription.mockRejectedValue(new Error('Stripe API error'));

        await service.deleteByClerkId('clerk-a', 'continue');

        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('sub_needs_manual_cancel'));
        errorSpy.mockRestore();
      });

      it('never logs secrets or raw Stripe error detail', async () => {
        const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        mockSubscriptionRepo.findOneBy.mockResolvedValue(subWith({}));
        mockStripeProvider.cancelSubscription.mockRejectedValue(
          new Error('card number 4242 4242 4242 4242 declined'),
        );

        await service.deleteByClerkId('clerk-a', 'continue');

        const loggedText = errorSpy.mock.calls.map((call) => String(call[0])).join('\n');
        expect(loggedText).not.toContain('4242 4242 4242 4242');
        errorSpy.mockRestore();
      });
    });
  });
});
