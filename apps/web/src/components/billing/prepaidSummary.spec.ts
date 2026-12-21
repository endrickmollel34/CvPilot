import { prepaidSummary } from './billingLabels';

it.each(['refunded', 'reversed'])('explains a %s payment only on effective Free', (kind) => {
  expect(prepaidSummary('free', undefined, kind)).toContain(`payment was ${kind}`);
  expect(prepaidSummary('pro', '2030-01-01T22:30:00Z', kind)).not.toContain(kind);
  expect(prepaidSummary(undefined, undefined, kind)).toContain('refresh');
});

it('shows the Tanzania cutoff across midnight and excludes automatic renewal', () => {
  const label = prepaidSummary('pro', '2030-01-01T22:30:00Z');
  expect(label).toMatch(/2 Jan 2030.*01:30 EAT/);
  expect(label).toContain('No automatic renewal');
});

it('uses effective Free even if the stored pass still has a date', () => {
  expect(prepaidSummary('free', '2030-01-01T22:30:00Z')).toContain('Current plan: Free');
});

it('avoids claiming access if usage or the cutoff is unavailable', () => {
  expect(prepaidSummary(undefined, '2030-01-01T22:30:00Z')).toContain('refresh');
  expect(prepaidSummary('pro', 'invalid')).toContain('refresh');
});
