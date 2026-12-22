import { ListObjectsV2Command, type S3Client } from '@aws-sdk/client-s3';
import { HttpException, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { Queue } from 'bullmq';

// Decimal GB to leave headroom below Neon's 5 GB project allowance. This
// inventory covers one bucket, including incomplete and unreferenced files.
const BUCKET_LIMIT = 4_000_000_000;
const ACCOUNT_LIMIT = 100 * 1024 * 1024;
const logger = new Logger('StorageQuota');

// Reserve both scopes atomically. One bounded hash per scope, with one
// counter per minute. Count recent writes conservatively even after they
// appear in listings. Retain reservations beyond the 15-minute PUT URL.
const RESERVE = `
local minute = math.floor(tonumber(redis.call('TIME')[1]) / 60)
local bytes = tonumber(ARGV[1])
for i,key in ipairs(KEYS) do
  local total = tonumber(ARGV[i+1]) + bytes
  local rows = redis.call('HGETALL', key)
  for j=1,#rows,2 do
    if tonumber(rows[j]) < minute - 16 then
      redis.call('HDEL', key, rows[j])
    else
      total = total + tonumber(rows[j+1])
    end
  end
  if total > tonumber(ARGV[i+3]) then return i end
end
for _,key in ipairs(KEYS) do
  redis.call('HINCRBY', key, minute, bytes)
  redis.call('EXPIRE', key, 1080)
end
return 0
`;

export async function reserveStorage(
  s3: S3Client,
  queue: Queue,
  bucket: string,
  userId: string,
  bytes: number,
) {
  try {
    if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error();
    let used = 0;
    let personal = 0;
    let token: string | undefined;
    let pages = 0;
    do {
      if (++pages > 20) throw new Error();
      const page = await s3.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          ContinuationToken: token,
          MaxKeys: 1000,
        }),
      );
      if (page.IsTruncated === undefined || (!page.Contents && page.KeyCount !== 0))
        throw new Error();
      for (const { Key, Size } of page.Contents ?? []) {
        if (!Key || Size === undefined || !Number.isSafeInteger(Size) || Size < 0)
          throw new Error();
        used += Size;
        if (Key.split('/')[1] === userId) personal += Size;
      }
      token = page.NextContinuationToken;
      if (page.IsTruncated && !token) throw new Error();
    } while (token);
    const prefix = 'storage:{' + bucket + '}';
    const client = (await queue.backend.client) as unknown as {
      eval(...args: (string | number)[]): Promise<number>;
    };
    const result = await client.eval(
      RESERVE,
      2,
      prefix,
      prefix + ':' + userId,
      bytes,
      used,
      personal,
      BUCKET_LIMIT,
      ACCOUNT_LIMIT,
    );
    if (result === 2)
      throw new HttpException(
        'Your file storage limit has been reached. Wait 17 minutes after recent uploads or free up space in My CVs.',
        409,
      );
    if (result === 1)
      throw new ServiceUnavailableException(
        'File storage is full. Please try again later or contact support.',
      );
    if (result !== 0) throw new Error();
  } catch (error) {
    if (error instanceof HttpException) throw error;
    logger.warn('Storage usage could not be verified. Write blocked.');
    throw new ServiceUnavailableException(
      'We couldn’t check available file space. Please try again later.',
    );
  }
}
