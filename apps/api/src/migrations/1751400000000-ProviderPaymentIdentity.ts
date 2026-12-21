import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ProviderPaymentIdentity1751400000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    // The column rename in ProviderNeutralBilling preserved the original constraint name.
    await queryRunner.query(`
      ALTER TABLE "payments"
        DROP CONSTRAINT "UQ_payments_stripe_payment_id",
        ADD CONSTRAINT "UQ_payments_provider_payment_id" UNIQUE ("provider", "provider_payment_id")
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // One atomic statement. If two providers share an ID, PostgreSQL refuses
    // rollback and retains both rows and the composite constraint.
    await queryRunner.query(`
      ALTER TABLE "payments"
        DROP CONSTRAINT "UQ_payments_provider_payment_id",
        ADD CONSTRAINT "UQ_payments_stripe_payment_id" UNIQUE ("provider_payment_id")
    `);
  }
}
