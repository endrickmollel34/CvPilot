import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AiSpendReservations1751500000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    // One row per reserved attempt. No prompts, account IDs or provider credentials.
    await queryRunner.query(`
      CREATE TABLE ai_spend_reservations (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        reserved_at timestamptz NOT NULL
      )
    `);
    await queryRunner.query('CREATE INDEX ai_spend_time ON ai_spend_reservations (reserved_at)');
  }

  async down(): Promise<void> {
    throw new Error('Keep AI reservations on rollback. Roll back the application only.');
  }
}
