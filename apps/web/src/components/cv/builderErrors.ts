import type { CvReferenceEntry } from '@cvpilot/shared';
import { ApiError } from '../../lib/apiError';

// Match CvService.validateReferencesContent, including the optional email.
export function invalidReferenceEmail(email?: string) {
  return email !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function referenceProblem(entries: CvReferenceEntry[] = []) {
  for (const [i, entry] of entries.entries()) {
    const prefix = `Reference ${i + 1}`;
    if (!entry.fullName.trim()) return `${prefix} needs a full name.`;
    if (invalidReferenceEmail(entry.email)) {
      return `${prefix} needs a valid email address. You can also clear the email field.`;
    }
  }
  return null;
}

export function photoUploadError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 409) return error.message;
    if (error.status === 503)
      return 'Photo storage is unavailable. You can still save your CV without a photo.';
    if (error.status === 401) return 'Sign in again to upload your photo.';
    if (error.status === 413 || error.status === 422)
      return 'Choose a valid PNG or JPEG image up to 3 MB.';
  }
  return 'Your photo could not be uploaded. Check your connection and try again.';
}
