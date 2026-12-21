import { resolveIntroLabel, resolvePeriodLabel } from './billingLabels';

it('identifies the monthly paid introduction without assuming other trials are paid', () => {
  expect(resolveIntroLabel('pro_monthly')).toBe('Paid introductory period');
  expect(resolveIntroLabel('pro_annual')).toBe('Trial');
  expect(resolveIntroLabel()).toBe('Trial');
});

describe('resolvePeriodLabel', () => {
  it('shows "Renews" when the subscription is not scheduled to cancel', () => {
    expect(resolvePeriodLabel(false)).toBe('Renews');
  });

  it('shows "Access until" — not "Renews" — when cancelAtPeriodEnd is true, so a cancelled-but-still-active subscription never implies another charge is coming', () => {
    expect(resolvePeriodLabel(true)).toBe('Access until');
  });
});
