// Use the API's effective plan so a stale subscription cannot imply paid access.
export function prepaidSummary(plan?: string, end?: string, adjustment?: string): string {
  if (plan === 'free' && (adjustment === 'refunded' || adjustment === 'reversed')) {
    return `Current plan: Free. Your prepaid payment was ${adjustment}. Your saved CVs are still available.`;
  }
  if (plan === 'free') return 'Current plan: Free. No active prepaid pass.';
  if (plan !== 'pro' || !end || !Number.isFinite(Date.parse(end))) {
    return 'Could not confirm prepaid access. Please refresh in a moment.';
  }
  const cutoff = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Dar_es_Salaam',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(end));
  return `Pro (Prepaid) · Access until ${cutoff} EAT. No automatic renewal.`;
}

// A cancel-at-period-end subscription is still active and still paid — Stripe
// keeps `status: 'active'` for the rest of the period — so "Renews" would
// wrongly tell the user their card will be charged again. Kept in its own
// plain .ts module (not inline in BillingSummary.tsx) so this exact branch is
// unit-testable under this repo's existing jest setup, which only resolves
// .ts modules (no jsdom/testing-library, no .tsx in moduleFileExtensions) —
// see authFetch.spec.ts for the established plain-function test pattern.
export function resolvePeriodLabel(cancelAtPeriodEnd: boolean): string {
  return cancelAtPeriodEnd ? 'Access until' : 'Renews';
}

// Stripe uses trialing for the delayed monthly charge after the paid first week.
export function resolveIntroLabel(product?: string): string {
  return product === 'pro_monthly' ? 'Paid introductory period' : 'Trial';
}
