const { connect, database } = require('./common.cjs');
(async () => {
  const db = await connect();
  try {
    const tables = await db.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'");
    console.log('CONFIRMED TARGET', {
      host: '127.0.0.1',
      port: 55467,
      database,
      tables: tables.map((t) => t.tablename),
    });
    const exists = await db.query("SELECT to_regclass('public.migrations') AS present");
    const applied = exists[0].present
      ? await db.query('SELECT name FROM migrations ORDER BY timestamp')
      : [];
    const pending = db.migrations.filter(
      (m) => !applied.some((a) => a.name === m.name || a.name === m.constructor.name),
    );
    console.log(
      'PENDING',
      pending.map((m) => m.name || m.constructor.name),
    );
    if (process.argv.includes('--apply'))
      console.log(
        'APPLIED',
        (await db.runMigrations({ transaction: 'all' })).map((m) => m.name),
      );
    console.log('REMAINING', await db.showMigrations());
  } finally {
    await db.destroy();
  }
})().catch((error) => {
  console.error(error.name, error.message);
  process.exitCode = 1;
});
