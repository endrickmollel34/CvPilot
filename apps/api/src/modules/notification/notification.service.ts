import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { ConfigService } from '@nestjs/config';
import { Resend } from 'resend';

import { resolveOptionalApiKey } from '../../common/utils/optional-api-key.util';

@Injectable()
export class NotificationService {
  private readonly logger = new Logger(NotificationService.name);
  // Boot without email credentials. A contact submission still requires acceptance.
  private readonly resend?: Resend;

  constructor(private readonly config: ConfigService) {
    const resendKey = resolveOptionalApiKey(config, 'RESEND_API_KEY');
    this.resend = resendKey ? new Resend(resendKey) : undefined;
  }

  @OnEvent('analysis.completed')
  async onAnalysisCompleted(payload: { analysisId: string; userEmail?: string }) {
    this.logger.log(`Analysis ${payload.analysisId} completed — sending notification`);
    // TODO: fetch user email from UserService, send result-ready email via Resend
  }

  // replyTo is optional and additive — e.g. the contact form sets it to the
  // visitor's own address so a reply from the recipient's inbox reaches
  // them directly, without ever using the visitor's address as `from`
  // (which would fail SPF/DMARC checks, since we don't control their
  // domain).
  async sendTransactional(
    to: string,
    subject: string,
    html: string,
    replyTo?: string,
  ): Promise<void> {
    if (!this.resend) {
      throw new Error('Email delivery is not configured');
    }

    const { data, error } = await this.resend.emails.send({
      from: this.config.getOrThrow<string>('RESEND_FROM_EMAIL'),
      to,
      subject,
      html,
      ...(replyTo && { replyTo }),
    });
    // Resend can resolve with an error. Keep provider details out of logs and responses.
    if (error || !data?.id?.trim()) {
      throw new Error('Email acceptance was not confirmed');
    }
  }
}
