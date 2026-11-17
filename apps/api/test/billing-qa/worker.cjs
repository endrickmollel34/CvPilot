const { connect, dist } = require('./common.cjs');
const { Test } = require('@nestjs/testing');
const { getRepositoryToken } = require('@nestjs/typeorm');
const { ValidationPipe } = require('@nestjs/common');
const { ConfigService } = require('@nestjs/config');
const { BillingController } = require(dist + '/modules/billing/billing.controller');
const { BillingService } = require(dist + '/modules/billing/billing.service');
const { CheckoutCoordinator } = require(dist + '/modules/billing/checkout-coordinator.service');
const { StripePaymentProvider } = require(dist + '/modules/billing/providers/stripe.provider');
const { UserService } = require(dist + '/modules/user/user.service');
const { AuditService } = require(dist + '/modules/audit/audit.service');
const { ClerkGuard } = require(dist + '/modules/auth/guards/clerk.guard');
const { UserEntity } = require(dist + '/entities/user.entity');
const { SubscriptionEntity } = require(dist + '/entities/subscription.entity');
const { PaymentEntity } = require(dist + '/entities/payment.entity');
const { CvEntity } = require(dist + '/entities/cv.entity');
const { DataSource } = require('typeorm');

(async () => {
  if (!process.send || !process.env.BILLING_QA_HTTP_KEY || process.env.NODE_ENV !== 'test') {
    throw new Error('QA worker must be forked by the test harness with an explicit QA key');
  }
  const sandboxConfig =
    process.env.BILLING_QA_MODE === 'sandbox'
      ? JSON.parse(process.env.BILLING_QA_STRIPE_CONFIG)
      : null;
  if (sandboxConfig) {
    if (!/^[a-z]+_test_/.test(sandboxConfig.STRIPE_SECRET_KEY ?? '')) {
      throw new Error('QA worker refuses non-test Stripe credentials');
    }
  } else {
    const mockUrl = new URL(process.env.BILLING_QA_MOCK_URL);
    if (mockUrl.protocol !== 'http:' || mockUrl.hostname !== '127.0.0.1') {
      throw new Error('QA worker requires a loopback mock provider');
    }
  }
  const db = await connect();
  const stripe =
    process.env.BILLING_QA_MODE === 'sandbox'
      ? new StripePaymentProvider(new ConfigService(sandboxConfig))
      : {
          checkoutPriceIds: () => ['price_qa_intro', 'price_qa_monthly'],
          createCheckoutSession: (params) => remote('create', { params }),
          findCheckoutSession: (params, createdSeconds, sessionId) =>
            remote('find', { params, createdSeconds, sessionId }),
          verifyAndParseWebhook: ({ rawBody }) => Promise.resolve(JSON.parse(rawBody.toString())),
        };
  async function remote(action, body) {
    const response = await fetch(process.env.BILLING_QA_MOCK_URL + '/' + action, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Mock Stripe failure');
    return result;
  }
  // This isolated fixture uses real production billing controllers/services/DB,
  // replacing only authentication, non-billing services and (in mock mode) Stripe.
  const builder = Test.createTestingModule({
    controllers: [BillingController],
    providers: [
      BillingService,
      CheckoutCoordinator,
      { provide: DataSource, useValue: db },
      ...[SubscriptionEntity, PaymentEntity, CvEntity].map((entity) => ({
        provide: getRepositoryToken(entity),
        useValue: db.getRepository(entity),
      })),
      {
        provide: UserService,
        useValue: {
          findByClerkId: (clerkId) => db.getRepository(UserEntity).findOneByOrFail({ clerkId }),
        },
      },
      { provide: AuditService, useValue: {} },
      { provide: StripePaymentProvider, useValue: stripe },
    ],
  })
    .overrideGuard(ClerkGuard)
    .useValue({
      canActivate: (context) => {
        const request = context.switchToHttp().getRequest();
        if (request.headers['x-billing-qa-key'] !== process.env.BILLING_QA_HTTP_KEY) return false;
        request.user = { clerkId: request.headers['x-billing-qa-user'] };
        return true;
      },
    });
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication({ rawBody: true, logger: ['error', 'warn'] });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
  // Webhooks in sandbox are signed with a QA-only secret, never the normal local one.
  await app.listen(0, '127.0.0.1');
  process.send({ ready: true, port: app.getHttpServer().address().port });
  process.on('message', async (message) => {
    if (message === 'stop') {
      await app.close();
      if (db.isInitialized) await db.destroy();
      process.exit(0);
    }
  });
})().catch((error) => {
  console.error('QA_WORKER_FAILED', error.name);
  process.exit(1);
});
