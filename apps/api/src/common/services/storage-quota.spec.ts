import type { S3Client } from '@aws-sdk/client-s3';
import type { Queue } from 'bullmq';
import { reserveStorage } from './storage-quota';

function fixture() {
  const send = jest.fn();
  const evaluate = jest.fn().mockResolvedValue(0);
  const queue = { backend: { client: { eval: evaluate } } } as unknown as Queue;
  const call = () => reserveStorage({ send } as unknown as S3Client, queue, 'qa', 'u1', 100);
  return { send, evaluate, call };
}
const empty = { IsTruncated: false, KeyCount: 0 };

it('counts pending, retained and other-account files across pages before reserving', async () => {
  const { send, evaluate, call } = fixture();
  send
    .mockResolvedValueOnce({
      IsTruncated: true,
      NextContinuationToken: 'next',
      Contents: [
        { Key: 'pending-cvs/u1/a', Size: 4 },
        { Key: 'cv-photos/u2/b', Size: 18 },
      ],
    })
    .mockResolvedValueOnce({
      IsTruncated: false,
      Contents: [{ Key: 'cover-letters/u1/c', Size: 7 }],
    });
  await call();
  expect(send.mock.calls[1][0].input.ContinuationToken).toBe('next');
  expect(evaluate).toHaveBeenCalledWith(
    expect.any(String),
    2,
    'storage:{qa}',
    'storage:{qa}:u1',
    100,
    29,
    11,
    4000000000,
    104857600,
  );
});

it.each([
  [1, 503],
  [2, 409],
  [9, 503],
])('handles reservation result %i', async (result, status) => {
  const { send, evaluate, call } = fixture();
  send.mockResolvedValue(empty);
  evaluate.mockResolvedValue(result);
  await expect(call()).rejects.toMatchObject({ status });
});

it.each([
  { IsTruncated: true, KeyCount: 0 },
  { IsTruncated: false, Contents: [{ Key: 'cvs/u1/test' }] },
  {},
])('fails closed on incomplete inventory', async (page) => {
  const { send, evaluate, call } = fixture();
  send.mockResolvedValue(page);
  await expect(call()).rejects.toMatchObject({ status: 503 });
  expect(evaluate).not.toHaveBeenCalled();
});

it('blocks new writes if reservations are unavailable', async () => {
  const { send, evaluate, call } = fixture();
  send.mockResolvedValue(empty);
  evaluate.mockRejectedValue(new Error('offline'));
  await expect(call()).rejects.toMatchObject({ status: 503 });
});
