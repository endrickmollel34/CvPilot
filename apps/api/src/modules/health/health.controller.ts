import { Controller, Get, Header, Logger, Res } from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import type { Response } from 'express';

type Sample = { db: boolean; redis: boolean; at: number };

// Render polls frequently. Preserve the original observation time on cache hits.
@Controller('health')
export class HealthController {
  private readonly logger = new Logger(HealthController.name);
  private last?: Sample;
  private pending?: Promise<Sample>;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectQueue('cv-analysis') private readonly queue: Queue,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @SkipThrottle()
  async check(@Res() res: Response): Promise<void> {
    const sample = this.last;
    if (sample && Date.now() - sample.at < 600_000 && !this.pending) {
      this.reply(res, sample);
      return;
    }
    await this.ready(res);
  }

  @Get('ready')
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  async ready(@Res() res: Response): Promise<void> {
    this.pending ??= Promise.all([this.checkDb(), this.checkRedis()])
      .then(([db, redis]) => {
        const sample = { db, redis, at: Date.now() };
        this.last = db && redis ? sample : undefined;
        return sample;
      })
      .finally(() => {
        this.pending = undefined;
      });
    this.reply(res, await this.pending);
  }

  private reply(res: Response, { db: dbOk, redis: redisOk, at }: Sample) {
    const healthy = dbOk && redisOk;

    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'error',
      db: dbOk ? 'ok' : 'error',
      redis: redisOk ? 'ok' : 'error',
      timestamp: new Date(at).toISOString(),
    });
  }

  private async checkDb(): Promise<boolean> {
    try {
      await this.dataSource.query('SELECT 1');
      return true;
    } catch (err) {
      // Server-side diagnostic only — never included in the response body.
      this.logger.warn(
        `Health check: database connectivity failed (${err instanceof Error ? err.message : 'unknown error'})`,
      );
      return false;
    }
  }

  private async checkRedis(): Promise<boolean> {
    try {
      const client = await this.queue.backend.client;
      // bullmq types `queue.backend.client` as its own minimal IRedisClient
      // interface, which omits `ping` even though the runtime value is a
      // real ioredis client — narrow cast to reach the actual command.
      await (client as unknown as { ping(): Promise<string> }).ping();
      return true;
    } catch (err) {
      this.logger.warn(
        `Health check: Redis connectivity failed (${err instanceof Error ? err.message : 'unknown error'})`,
      );
      return false;
    }
  }
}
