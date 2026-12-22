import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { storageEndpoint } from './storage-endpoint';

it('keeps the R2 endpoint and automatic region', () => {
  const endpoint = 'https://test.r2.cloudflarestorage.com';
  expect(storageEndpoint(endpoint)).toEqual({ endpoint, region: 'auto' });
});

it('signs a browser PUT using the Neon branch host and bucket path', async () => {
  const endpoint = 'https://br-test.storage.c-10.eu-central-1.aws.neon.tech';
  const client = new S3Client({
    ...storageEndpoint(endpoint),
    credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' },
  });
  const url = new URL(
    await getSignedUrl(
      client,
      new PutObjectCommand({
        Bucket: 'private-files',
        Key: 'pending-cvs/test.pdf',
        ContentType: 'application/pdf',
        ContentLength: 123,
      }),
    ),
  );
  expect(url.searchParams.get('X-Amz-SignedHeaders')).toContain('content-length');
  expect(url.origin).toBe(endpoint);
  expect(url.pathname).toBe('/private-files/pending-cvs/test.pdf');
  expect(url.searchParams.get('X-Amz-Credential')).toContain('/eu-central-1/s3/');
  expect(url.searchParams.has('x-amz-checksum-crc32')).toBe(false);
});
