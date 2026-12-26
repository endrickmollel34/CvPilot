// pg parses connection-string options after TypeORM supplies its TLS options.
// Keep one source of TLS policy for both the application and migration CLI.
export function databaseOptions(url: string | undefined, environment: string | undefined) {
  if (environment !== 'production') return { url, ssl: false as const };
  if (!url) throw new Error('DATABASE_URL is required in production');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Invalid production DATABASE_URL');
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error('Expected a PostgreSQL host in DATABASE_URL');
  }
  // Hosted Postgres uses Node's trust store. Do not silently discard custom CAs.
  for (const key of parsed.searchParams.keys()) {
    if (/^ssl/i.test(key) && key !== 'sslmode') {
      throw new Error('Unsupported TLS override in production DATABASE_URL');
    }
  }
  for (const mode of parsed.searchParams.getAll('sslmode')) {
    if (!['require', 'verify-ca', 'verify-full'].includes(mode)) {
      throw new Error('Unsafe or unknown production database TLS mode');
    }
  }
  parsed.searchParams.delete('sslmode');
  return { url: parsed.toString(), ssl: { rejectUnauthorized: true } };
}
