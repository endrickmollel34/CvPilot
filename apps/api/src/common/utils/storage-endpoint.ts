import type { S3ClientConfig } from '@aws-sdk/client-s3';

// Keep the existing R2 variable names so deployed credentials need no migration.
// Neon uses branch-specific endpoints and requires path-style bucket URLs.
export function storageEndpoint(endpoint: string): S3ClientConfig {
  const match =
    /^https:\/\/[\w-]+\.storage\.(?:[\w-]+\.)?([a-z]+-[a-z]+-\d+)\.aws\.neon\.tech\/?$/i.exec(
      endpoint,
    );
  if (!match) return { endpoint, region: 'auto' };
  return {
    endpoint,
    region: match[1],
    forcePathStyle: true,
    // Browser PUTs supply the file after signing, so do not sign an empty-body checksum.
    requestChecksumCalculation: 'WHEN_REQUIRED',
  };
}
