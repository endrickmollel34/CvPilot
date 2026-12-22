import { cvCountLabel, cvDisplayTitle } from './cvDisplay';

const details = { fullName: '  Asha   Sample QA ', jobTitle: 'QA Test — Office Assistant' };

it('uses singular only for one CV', () => {
  expect([0, 1, 2].map(cvCountLabel)).toEqual(['CVs', 'CV', 'CVs']);
});

it('names existing placeholder CVs and follows changes to their headline', () => {
  expect(cvDisplayTitle('builder', 'Untitled CV', details)).toBe(
    'Asha Sample QA — QA Test — Office Assistant',
  );
  expect(cvDisplayTitle('builder', null, { ...details, jobTitle: 'Clerk' })).toBe(
    'Asha Sample QA — Clerk',
  );
});

it('handles blank and partial drafts', () => {
  expect(cvDisplayTitle('builder')).toBe('Untitled CV');
  expect(cvDisplayTitle('builder', '', { fullName: 'Asha', jobTitle: ' ' })).toBe('Asha CV');
  expect(cvDisplayTitle('builder', undefined, { jobTitle: 'Clerk' })).toBe('Clerk CV');
});

it('preserves custom, example and non-builder titles', () => {
  for (const title of ['Example CV', 'My application']) {
    expect(cvDisplayTitle('builder', title, details)).toBe(title);
  }
  for (const source of ['prefill', 'tailored', 'upload']) {
    expect(cvDisplayTitle(source, 'Untitled CV', details)).toBe('Untitled CV');
    expect(cvDisplayTitle(source, undefined, details)).toBeUndefined();
  }
});
