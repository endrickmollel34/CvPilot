import type { CvContent } from '@cvpilot/shared';

export const cvCountLabel = (count: number) => (count === 1 ? 'CV' : 'CVs');

// Keep the stored placeholder so editing a name or headline updates the label
// without a second save, and a manual rename always wins.
export function cvDisplayTitle(
  source: string,
  title?: string | null,
  details?: Partial<CvContent['personalDetails']>,
) {
  if (source !== 'builder' || (title?.trim() && title.trim() !== 'Untitled CV')) return title;
  const clean = (value: unknown) =>
    typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  const name = clean(details?.fullName);
  const role = clean(details?.jobTitle);
  if (!name && !role) return 'Untitled CV';
  return name && role ? `${name} — ${role}` : `${name || role} CV`;
}
