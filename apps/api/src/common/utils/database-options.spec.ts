import { databaseOptions } from './database-options';

const url = 'postgresql://qa:p%40ss@db.example.org/cv';

describe('database transport', () => {
  it.each(['', '?sslmode=require', '?sslmode=verify-ca', '?sslmode=verify-full'])(
    'requires verified TLS in production with %s',
    (query) => {
      expect(databaseOptions(url + query, 'production')).toEqual({
        url,
        ssl: { rejectUnauthorized: true },
      });
    },
  );

  it.each(['sslmode=disable', 'sslmode=no-verify', 'ssl=0', 'sslmode=require&sslmode=allow'])(
    'rejects %s',
    (query) => {
      expect(() => databaseOptions(url + '?' + query, 'production')).toThrow();
    },
  );

  it('preserves application parameters and local development settings', () => {
    const local = 'postgres://localhost/qa';
    expect(databaseOptions(local, 'development')).toEqual({ url: local, ssl: false });
    expect(databaseOptions(url + '?sslmode=require&application_name=cv', 'production').url).toBe(
      url + '?application_name=cv',
    );
  });
});
