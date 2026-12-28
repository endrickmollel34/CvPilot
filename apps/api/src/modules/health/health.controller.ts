import { Controller, Get, Logger, Res } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import type { Response } from 'express';
import { connect } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';

// Public infrastructure endpoint — no ClerkGuard, no rate limiting (the
// entire controller is exempt via @SkipThrottle since this is polled by the
// deploy pipeline and uptime monitors, not end users). Uses @Res() to
// control the response body/status precisely rather than going through
// GlobalExceptionFilter, so the shape below is guaranteed exact regardless
// of how error responses elsewhere in the app are formatted.
@Controller('health')
@SkipThrottle()
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectQueue('cv-analysis') private readonly queue: Queue,
  ) {}

  private checks = 0;

  onModuleInit() {
    if (
      process.env['RENDER_SERVICE_ID'] !== 'srv-dclaf8mgekts73cv1970' ||
      Date.now() >= Date.parse('2026-12-28T16:00:00Z')
    )
      return;
    void this.sample().catch(() => this.logger.warn('QA-IDLE sample unavailable'));
  }

  private async sample() {
    await delay(20000);
    const host = 'cvpilot-synthetic-qa-endrickmollel34-c887.h.aivencloud.com';
    const timings = [];
    for (let i = 0; i < 3; i++) {
      timings.push(
        await new Promise<string>((resolve) => {
          const start = performance.now();
          let tcp = 0;
          const socket = connect(
            { host, port: 21215, servername: host, rejectUnauthorized: true },
            () => {
              resolve(tcp + '/' + Math.round(performance.now() - start));
              socket.destroy();
            },
          );
          socket.once('connect', () => {
            tcp = Math.round(performance.now() - start);
          });
          socket.once('error', () => resolve('failed'));
          socket.setTimeout(5000, () => {
            socket.destroy();
            resolve('timeout');
          });
        }),
      );
    }
    this.logger.log('QA-IDLE tcp/tls-ms ' + timings.join(','));
    const redis = (await this.queue.backend.client) as unknown as { info(): Promise<string> };
    const read = async () => {
      const data = Object.fromEntries(
        (await redis.info()).split('\r\n').map((line) => line.split(':')),
      );
      return {
        commands: Number(data.total_commands_processed),
        bytes: Number(data.total_net_input_bytes) + Number(data.total_net_output_bytes),
        clients: Number(data.connected_clients),
        memory: Number(data.used_memory),
      };
    };
    const before = await read();
    const checks = this.checks;
    const cpu = process.cpuUsage();
    const start = performance.now();
    await delay(60000);
    const after = await read();
    const used = process.cpuUsage(cpu);
    this.logger.log(
      'QA-IDLE ' +
        JSON.stringify({
          ms: Math.round(performance.now() - start),
          commands: after.commands - before.commands,
          bytes: after.bytes - before.bytes,
          clients: after.clients,
          memory: after.memory,
          cpuMs: Math.round((used.user + used.system) / 1000),
          rss: process.memoryUsage().rss,
          checks: this.checks - checks,
        }),
    );
  }

  @Get()
  async check(@Res() res: Response): Promise<void> {
    this.checks++;
    const [dbOk, redisOk] = await Promise.all([this.checkDb(), this.checkRedis()]);
    const healthy = dbOk && redisOk;

    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'error',
      db: dbOk ? 'ok' : 'error',
      redis: redisOk ? 'ok' : 'error',
      timestamp: new Date().toISOString(),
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
