import type { MigrationInterface, QueryRunner } from 'typeorm';

export class StorageDeletions1751600000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE storage_deletions (
        object_key text PRIMARY KEY,
        owner_id uuid NOT NULL,
        attempts integer NOT NULL DEFAULT 0,
        due_at timestamptz NOT NULL DEFAULT now(),
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await runner.query('CREATE INDEX storage_deletions_due ON storage_deletions (due_at)');
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('LOCK TABLE storage_deletions IN ACCESS EXCLUSIVE MODE');
    if ((await runner.query('SELECT 1 FROM storage_deletions LIMIT 1')).length) {
      throw new Error('Drain pending storage deletions before rollback');
    }
    await runner.query('DROP TABLE storage_deletions');
  }
}
