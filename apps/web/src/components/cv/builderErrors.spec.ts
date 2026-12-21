import { ApiError } from '../../lib/apiError';
import { photoUploadError, referenceProblem } from './builderErrors';

const ref = { id: 'a', fullName: 'Test' };

it('points to the offending reference and accepts a corrected or cleared email', () => {
  expect(referenceProblem([ref, { ...ref, email: 'dummy' }])).toMatch(/Reference 2.*email/);
  expect(referenceProblem([{ ...ref, email: 'qa@example.com' }])).toBeNull();
  expect(referenceProblem([ref])).toBeNull();
  expect(referenceProblem([{ ...ref, fullName: ' ' }])).toMatch(/full name/);
});

it('explains unavailable storage without exposing server configuration', () => {
  expect(photoUploadError(new ApiError('internal', 503))).toMatch(/^Photo storage is unavailable/);
  expect(photoUploadError(new ApiError('internal', 422))).toContain('3 MB');
  expect(photoUploadError(new Error())).toContain('connection');
});
