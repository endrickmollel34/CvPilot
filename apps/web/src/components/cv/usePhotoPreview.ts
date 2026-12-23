import { useEffect, useState } from 'react';
import type { GetToken } from '../../lib/authFetch';
import { getPhotoPreviewUrl } from '../../lib/cvApi';

export function usePhotoPreview(
  cvId: string,
  getToken: GetToken,
  initialHasPhoto: boolean,
  enabled: boolean,
) {
  const [hasPhoto, setHasPhoto] = useState(initialHasPhoto);
  const [revision, setRevision] = useState(0);
  const [photoPreviewUrl, setPreview] = useState<string | null>(null);

  // Replacing a photo keeps hasPhoto true. Both views need a fresh signed URL.
  function photoChanged(present: boolean) {
    setPreview(null);
    setHasPhoto(present);
    setRevision((value) => value + 1);
  }

  useEffect(() => {
    setPreview(null);
    if (!hasPhoto || !enabled) return;
    let cancelled = false;
    void getPhotoPreviewUrl(getToken, cvId).then(
      ({ previewUrl }) => {
        if (!cancelled) setPreview(previewUrl);
      },
      () => {
        if (!cancelled) setPreview(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [cvId, getToken, hasPhoto, enabled, revision]);

  return { hasPhoto, photoPreviewUrl, photoChanged };
}
