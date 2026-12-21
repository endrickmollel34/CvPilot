import type { RawBodyRequest } from '@nestjs/common';
import { Controller, Post, Body, Headers, Req, UseGuards, Get } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request } from 'express';

import { ClerkGuard } from '../auth/guards/clerk.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { BillingService } from './billing.service';
import { CreateCheckoutDto } from './dto/create-checkout.dto';

@Controller()
export class BillingController {
  constructor(private readonly billingService: BillingService) {}

  // Raw body required for webhook signature verification — no JSON middleware on these routes.
  // Exempt from per-IP throttling: Stripe delivers webhooks from its own
  // infrastructure, not "a user", and a burst of legitimate retries should
  // never be dropped by ordinary request rate limiting.
  @Post('webhooks/stripe')
  @SkipThrottle()
  handleStripeWebhook(
    @Headers('stripe-signature') signature: string,
    @Req() request: RawBodyRequest<Request>,
  ) {
    return this.billingService.handleWebhook('STRIPE', request.rawBody!, signature);
  }

  // Future provider webhooks follow the same pattern:
  // @Post('webhooks/clickpesa') → this.billingService.handleWebhook('CLICKPESA', ...)
  // @Post('webhooks/azampay')   → this.billingService.handleWebhook('AZAMPAY', ...)

  @Post('billing/checkout')
  @UseGuards(ClerkGuard)
  createCheckout(@CurrentUser() user: { clerkId: string }, @Body() dto: CreateCheckoutDto) {
    return this.billingService.createCheckoutSession(user.clerkId, dto.product);
  }

  @Post('billing/portal')
  @UseGuards(ClerkGuard)
  createPortal(@CurrentUser() user: { clerkId: string }) {
    return this.billingService.createPortalSession(user.clerkId);
  }

  @Get('billing/subscription')
  @UseGuards(ClerkGuard)
  async getSubscription(@CurrentUser() user: { clerkId: string }) {
    const sub = await this.billingService.getSubscription(user.clerkId);
    if (!sub) return null;
    // Only expose the labels the dashboard renders. Keep reconciliation identifiers internal.
    const product = sub.providerMetadata?.billingProduct;
    const adjustment = sub.providerMetadata?.adjustmentKind;
    return {
      plan: sub.plan,
      status: sub.status,
      billingCycle: sub.billingCycle,
      currentPeriodEnd: sub.currentPeriodEnd,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
      providerMetadata:
        sub.provider === 'STRIPE' && (product === 'pro_monthly' || product === 'pro_annual')
          ? { billingProduct: product }
          : sub.billingCycle === 'one_time' &&
              (adjustment === 'refunded' || adjustment === 'reversed')
            ? { adjustmentKind: adjustment }
            : undefined,
    };
  }

  @Get('billing/usage')
  @UseGuards(ClerkGuard)
  getUsage(@CurrentUser() user: { clerkId: string }) {
    return this.billingService.getUsageSummary(user.clerkId);
  }
}
