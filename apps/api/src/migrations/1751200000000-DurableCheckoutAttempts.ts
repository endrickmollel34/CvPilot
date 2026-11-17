import type { MigrationInterface, QueryRunner } from 'typeorm';

export class DurableCheckoutAttempts1751200000000 implements MigrationInterface {
  name = 'DurableCheckoutAttempts1751200000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "checkout_attempts" (
      "user_id" uuid PRIMARY KEY REFERENCES "users"("id") ON DELETE CASCADE,
      "attempt_id" uuid NOT NULL UNIQUE,
      "params" jsonb NOT NULL,
      "created_seconds" integer NOT NULL,
      "session_id" varchar UNIQUE
    )`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE "checkout_attempts"');
  }
}
