import { submitContact } from './contactApi';

it('gives a wait time on a contact rate limit without retrying', async () => {
  const request = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(null, { status: 429 }));
  try {
    await expect(
      submitContact({
        name: 'QA',
        email: 'qa@example.com',
        message: 'Test message',
        category: 'general',
      }),
    ).rejects.toThrow('Please wait a minute');
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    request.mockRestore();
  }
});
