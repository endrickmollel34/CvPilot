import type { DataSource, EntityManager } from 'typeorm';

type Job = { object_key: string; owner_id: string; attempts: number };

export async function enqueueFiles(manager: EntityManager, owner: string, keys: string[]) {
  if (!keys.length) return;
  await manager.query(
    `INSERT INTO storage_deletions (owner_id, object_key)
     SELECT $1, key FROM unnest($2::text[]) AS files(key)
     ON CONFLICT (object_key) DO NOTHING`,
    [owner, keys],
  );
}

// The lease survives an API restart. A lost acknowledgement only repeats an
// idempotent object deletion. Never hold a database lock across a storage call.
export async function drainFiles(
  db: Pick<DataSource, 'query'>,
  remove: (key: string) => Promise<void>,
  owner: string | null = null,
) {
  const jobs = await db.query<Job[]>(
    `WITH due AS (
       SELECT object_key FROM storage_deletions d
       WHERE due_at <= now() AND ($1::uuid IS NULL OR owner_id = $1)
         AND NOT EXISTS (SELECT 1 FROM users WHERE id = d.owner_id)
         AND NOT EXISTS (SELECT 1 FROM cvs WHERE r2_object_key = d.object_key OR photo_object_key = d.object_key)
         AND NOT EXISTS (SELECT 1 FROM cover_letters WHERE r2_object_key = d.object_key)
       ORDER BY due_at LIMIT 10 FOR UPDATE SKIP LOCKED
     ), leased AS (
       UPDATE storage_deletions d SET attempts = attempts + 1,
         due_at = now() + interval '2 minutes'
       FROM due WHERE d.object_key = due.object_key
       RETURNING d.object_key, d.owner_id, d.attempts
     ) SELECT * FROM leased`,
    [owner],
  );
  let failed = 0;
  for (const job of jobs) {
    const key = job.object_key;
    try {
      if (
        !['cvs', 'cv-photos', 'cover-letters'].some((prefix) =>
          key.startsWith(prefix + '/' + job.owner_id + '/'),
        ) ||
        key.split('/').some((part) => !part || part === '.' || part === '..')
      )
        throw new Error('Unexpected account storage path');
      await remove(key);
      await db.query('DELETE FROM storage_deletions WHERE object_key=$1 AND attempts=$2', [
        key,
        job.attempts,
      ]);
    } catch {
      failed++;
      await db.query(
        `UPDATE storage_deletions SET due_at = now() + $3 * interval '1 second'
         WHERE object_key=$1 AND attempts=$2`,
        [key, job.attempts, Math.min(3600, 30 * 2 ** Math.min(job.attempts - 1, 7))],
      );
    }
  }
  return failed;
}
