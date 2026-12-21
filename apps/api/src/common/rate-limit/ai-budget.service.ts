import { Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import { AiRateLimitService } from './ai-rate-limit.service';

export const LUNA = 'gpt-6-luna';
export const LUNA_OPTIONS = {
  model: LUNA,
  reasoning_effort: 'low',
  max_completion_tokens: 4096,
} as const;

// The month in the key resets at UTC month boundaries. Keep entries longer
// than the longest month so the sliding-window limiter never drops a live debit.
export async function reserveMonthlyCent(
  limiter: AiRateLimitService,
  configured = '400',
  now = new Date(),
): Promise<void> {
  const limit = Number(configured);
  if (!/^[1-9][0-9]*$/.test(configured) || limit > 400) throw new AiBudgetError();
  try {
    const month = now.toISOString().slice(0, 7);
    const { allowed } = await limiter.checkAndRecord('global:ai-month:' + month, {
      windowMs: 32 * 86400000,
      limit,
    });
    if (allowed) return;
  } catch {
    // Fail closed even when a reservation may have reached Redis.
  }
  throw new AiBudgetError();
}

export class AiBudgetError extends ServiceUnavailableException {
  constructor() {
    super('AI is temporarily unavailable. Please try again later.');
  }
}

@Injectable()
export class AiBudgetService {
  constructor(
    private readonly config: ConfigService,
    private readonly limiter: AiRateLimitService,
    @Optional() @InjectDataSource() private readonly db?: DataSource,
  ) {}

  requireEnabled(): number {
    const raw = this.config.get<string>('AI_DAILY_BUDGET_CENTS') ?? '';
    if (!/^[1-9][0-9]{0,2}$/.test(raw) || Number(raw) > 400) {
      throw new AiBudgetError();
    }
    return Number(raw);
  }

  // Reserve one US cent per attempt, including timeouts and validation retries.
  // 48 KiB of text at up to $0.125/M plus 4096 output tokens at $0.50/M
  // leaves headroom for message framing. Revisit before changing model/rates.
  async reserve(request: { model: string; max_completion_tokens?: number | null }): Promise<void> {
    const limit = this.requireEnabled();
    if (
      request.model !== LUNA ||
      request.max_completion_tokens !== LUNA_OPTIONS.max_completion_tokens ||
      Buffer.byteLength(JSON.stringify(request)) > 49152
    ) {
      throw new AiBudgetError();
    }
    try {
      const result = await this.limiter.checkAndRecord('global:ai-spend:v1', {
        windowMs: 86_400_000,
        limit,
      });
      if (result.allowed) {
        const monthly = this.config.get<string>('AI_MONTHLY_BUDGET_CENTS') ?? '400';
        await reserveMonthlyCent(this.limiter, monthly);
        if (!this.db) throw new AiBudgetError();
        // Redis can restart empty. Serialize the durable check across API and worker
        // processes, taking a fresh snapshot after acquiring the transaction lock.
        await this.db.transaction('READ COMMITTED', async (manager) => {
          await manager.query('SELECT pg_advisory_xact_lock(1751500000, 1)');
          const rows: { id: string }[] = await manager.query(
            `
            INSERT INTO ai_spend_reservations (reserved_at)
            SELECT statement_timestamp()
            FROM ai_spend_reservations
            HAVING count(*) FILTER (
              WHERE reserved_at > statement_timestamp() - interval '24 hours'
            ) < $1
            AND count(*) FILTER (
              WHERE reserved_at >= date_trunc('month', statement_timestamp(), 'UTC')
            ) < $2
            RETURNING id
          `,
            [limit, Number(monthly)],
          );
          if (rows.length !== 1) throw new AiBudgetError();
        });
        return;
      }
    } catch {
      // Failed or ambiguous reservations never authorize a provider request.
    }
    throw new AiBudgetError();
  }
}
