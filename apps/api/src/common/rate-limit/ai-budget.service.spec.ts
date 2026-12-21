import { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';
import {
  AiBudgetError,
  AiBudgetService,
  reserveMonthlyCent,
  LUNA_OPTIONS,
} from './ai-budget.service';
import type { AiRateLimitService } from './ai-rate-limit.service';

describe('AI spending safeguards', () => {
  const checkAndRecord = jest.fn();
  const query = jest.fn();
  const db = {
    transaction: (_level: string, run: (manager: { query: typeof query }) => Promise<void>) =>
      run({ query }),
  } as unknown as DataSource;
  const budget = (value: string) =>
    new AiBudgetService(
      {
        get: (key: string) => (key === 'AI_DAILY_BUDGET_CENTS' ? value : undefined),
      } as unknown as ConfigService,
      { checkAndRecord } as unknown as AiRateLimitService,
      db,
    );

  beforeEach(() => {
    checkAndRecord.mockReset();
    query.mockReset().mockResolvedValue([{ id: '1' }]);
  });

  it('blocks daily allowances above the application ceiling', async () => {
    await expect(budget('401').reserve(LUNA_OPTIONS)).rejects.toThrow(AiBudgetError);
    expect(checkAndRecord).not.toHaveBeenCalled();
  });

  it('blocks a depleted database allowance even if Redis starts empty', async () => {
    checkAndRecord.mockResolvedValue({ allowed: true });
    query.mockResolvedValue([]);
    await expect(budget('2').reserve(LUNA_OPTIONS)).rejects.toThrow(AiBudgetError);
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('INSERT INTO'), [2, 400]);
  });

  it('blocks requests when the durable reservation fails', async () => {
    checkAndRecord.mockResolvedValue({ allowed: true });
    query.mockRejectedValue(new Error('unavailable'));
    await expect(budget('2').reserve(LUNA_OPTIONS)).rejects.toThrow(AiBudgetError);
  });

  it.each(['', '0', '-1', '1.2', 'oops', '999999999999999999999'])(
    'blocks invalid or disabled budget %s',
    async (value) => {
      await expect(budget(value).reserve(LUNA_OPTIONS)).rejects.toThrow(AiBudgetError);
      expect(checkAndRecord).not.toHaveBeenCalled();
    },
  );

  it('reserves every attempt in the same rolling window and rejects exhaustion', async () => {
    checkAndRecord
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: false });
    await budget('1').reserve(LUNA_OPTIONS);
    await expect(budget('1').reserve(LUNA_OPTIONS)).rejects.toThrow(AiBudgetError);
    expect(checkAndRecord).toHaveBeenCalledTimes(3);
    expect(checkAndRecord).toHaveBeenCalledWith('global:ai-spend:v1', {
      limit: 1,
      windowMs: 86400000,
    });
  });

  it('uses the UTC month, refuses the 401st attempt and resets in January', async () => {
    const calls = new Map<string, number>();
    checkAndRecord.mockImplementation((key: string, opts: { limit: number }) => {
      const count = (calls.get(key) ?? 0) + 1;
      calls.set(key, count);
      return { allowed: count <= opts.limit };
    });
    const limiter = { checkAndRecord } as unknown as AiRateLimitService;
    const dec = new Date('2026-12-31T23:59:59Z');
    const results = await Promise.allSettled(
      Array.from({ length: 401 }, () => reserveMonthlyCent(limiter, '400', dec)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(400);
    expect(calls.get('global:ai-month:2026-12')).toBe(401);
    await reserveMonthlyCent(limiter, '400', new Date('2027-01-01T00:00:00Z'));
    expect(calls.get('global:ai-month:2027-01')).toBe(1);
    await expect(reserveMonthlyCent(limiter, '401')).rejects.toThrow(AiBudgetError);
  });

  it('denies a daily admission when the monthly limit is reached', async () => {
    checkAndRecord
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: false });
    await expect(budget('2').reserve(LUNA_OPTIONS)).rejects.toThrow(AiBudgetError);
    expect(checkAndRecord).toHaveBeenLastCalledWith(expect.stringMatching(/^global:ai-month:/), {
      limit: 400,
      windowMs: 2764800000,
    });
  });

  it('blocks paid fallback, uncapped output and oversized UTF-8 input', async () => {
    for (const request of [
      { model: 'claude-3-5-sonnet-20241022' },
      { model: LUNA_OPTIONS.model },
      { ...LUNA_OPTIONS, messages: ['é'.repeat(33000)] },
    ]) {
      await expect(budget('5').reserve(request)).rejects.toThrow(AiBudgetError);
    }
    expect(checkAndRecord).not.toHaveBeenCalled();
  });

  it('fails closed when Redis is unavailable', async () => {
    checkAndRecord.mockRejectedValueOnce(new Error('offline'));
    await expect(budget('5').reserve(LUNA_OPTIONS)).rejects.toThrow(AiBudgetError);
  });
});
