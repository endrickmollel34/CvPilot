import { recoverEmployer } from '../cv/prefill-extraction.service';
import { applicableSuggestion, applyDecisions } from './tailoring.service';
import type { CvContent, TailoringSuggestion } from '@cvpilot/shared';

const role = {
  title: 'Clerk',
  company: 'Kigoma Trade',
  location: 'Kigoma',
  current: true,
  startDate: '2024',
  bullets: ['Filed reports.'],
};
const cv: CvContent = {
  version: 1,
  sectionOrder: [],
  personalDetails: { fullName: 'Test', email: 'test@example.invalid' },
  workExperience: [
    { ...role, id: 'one' },
    { ...role, id: 'two', company: 'Central' },
  ],
  education: [],
  skills: [],
  languages: [],
  certifications: [],
  projects: [],
  references: [],
};
const suggestion: TailoringSuggestion = {
  id: 'edit',
  section: 'workExperience',
  field: 'Central | Clerk',
  originalContent: '• Filed  reports.',
  suggestedContent: '• Organised reports for filing.',
  reason: 'Clarity',
  priority: 'MEDIUM',
};
describe('targeting work history changes', () => {
  it('uses employer and role when two employers share a bullet', () => {
    const match = applicableSuggestion(suggestion, cv)!;
    expect(match.originalContent).toBe('Filed reports.');
    const changed = applyDecisions(cv, [match], [{ suggestionId: 'edit', decision: 'accepted' }]);
    expect(changed.workExperience.map((e) => e.bullets[0])).toEqual([
      'Filed reports.',
      'Organised reports for filing.',
    ]);
    expect(cv.workExperience[1]!.bullets[0]).toBe('Filed reports.');
  });
  it('rejects ambiguous, stale, missing and unsupported targets', () => {
    for (const patch of [
      { field: undefined },
      { field: 'Unknown | Clerk' },
      { originalContent: '' },
      { originalContent: 'Different.' },
      { section: 'education' as const },
      { section: 'certifications' as const },
    ]) {
      expect(applicableSuggestion({ ...suggestion, ...patch }, cv)).toBeUndefined();
    }
    expect(() =>
      applyDecisions(
        cv,
        [{ ...suggestion, field: undefined }],
        [{ suggestionId: 'edit', decision: 'accepted' }],
      ),
    ).toThrow();
  });
  it('recovers tab-separated names with a trailing date range only when unambiguous', () => {
    const entry = { ...role, company: 'Trade' };
    const header = 'Clerk\tKigoma Trade\tKigoma';
    expect(recoverEmployer(header, entry)).toBe('Kigoma Trade');
    expect(recoverEmployer(header + '\t2024-01 – Present', entry)).toBe('Kigoma Trade');
    expect(recoverEmployer(header + '\tOther text', entry)).toBe('Trade');
    expect(recoverEmployer(header + '\nClerk\tOther\tKigoma', entry)).toBe('Trade');
  });
});
