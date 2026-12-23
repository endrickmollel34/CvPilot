/** @jest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { getPhotoPreviewUrl } from '../../lib/cvApi';
import { usePhotoPreview } from './usePhotoPreview';

jest.mock('../../lib/cvApi', () => ({ getPhotoPreviewUrl: jest.fn() }));

it('refreshes a replacement and ignores earlier signed URLs arriving late', async () => {
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const prior = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = true;
  const token = async () => 'fixture';
  const fetchPreview = jest.mocked(getPhotoPreviewUrl);
  let finish!: (v: { previewUrl: string }) => void;
  fetchPreview
    .mockResolvedValueOnce({ previewUrl: 'original' })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce({ previewUrl: 'latest' });
  let preview!: ReturnType<typeof usePhotoPreview>;
  function Harness() {
    preview = usePhotoPreview('cv', token, true, true);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(<Harness />));
    expect(preview.photoPreviewUrl).toBe('original');
    await act(async () => preview.photoChanged(true));
    expect(preview.photoPreviewUrl).toBeNull();
    await act(async () => preview.photoChanged(true));
    await act(async () => finish({ previewUrl: 'stale' }));
    expect(preview.photoPreviewUrl).toBe('latest');
    await act(async () => preview.photoChanged(false));
    expect(preview.photoPreviewUrl).toBeNull();
    expect(fetchPreview).toHaveBeenCalledTimes(3);
  } finally {
    act(() => root.unmount());
    env.IS_REACT_ACT_ENVIRONMENT = prior;
  }
});
