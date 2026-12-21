import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ExplicitPaymentCurrency1751300000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    // Preserve existing amounts and currencies. New payments must supply their own.
    await queryRunner.query('ALTER TABLE "payments" ALTER COLUMN "currency" DROP DEFAULT');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "payments" ALTER COLUMN "currency" SET DEFAULT 'GBP'`);
  }
}
