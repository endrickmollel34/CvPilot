import { letterIssues } from './letter-quality.util';
import {
  credentialSupported,
  equivalentLimitation,
  qualificationIssues,
} from './qualification-evidence.util';

const required = ['project management certification'];
const job = 'Essential requirements: project management certification.';
const held = 'Certificate in project management awarded in 2024.';
const absent = 'No project management certification.';
const applicant = 'Supported the project lead without supervising staff.';

describe('matching supported facts across wording changes', () => {
  it.each([
    'rather than supervising staff',
    'instead of supervising employees',
    'without supervision of staff',
    'did not supervise personnel',
  ])('matches %s', (clause) => {
    expect(equivalentLimitation(applicant, clause)).toBe(true);
  });
  it.each([
    'rather than supervising students',
    'without designing workshops',
    'without supervising staff or managing funds',
  ])('preserves scope for %s', (clause) => {
    expect(equivalentLimitation(applicant, clause)).toBe(false);
  });
  it('does not convert support into proof of a limitation', () => {
    expect(equivalentLimitation('Supported the project lead.', 'without supervising staff')).toBe(
      false,
    );
  });
  it.each([
    'I hold a project management certificate.',
    'I am certified in project management.',
    'I have a certificate in project management.',
  ])('checks %s against the same subject', (claim) => {
    expect(qualificationIssues(claim, held, required).size).toBe(0);
    for (const cv of [
      '',
      absent,
      'Certificate in accounting.',
      'Project management certification pending.',
      held + ' ' + absent,
    ]) {
      expect(qualificationIssues(claim, cv, required)).toContain('grounding');
    }
  });
  it.each([
    'I lack project management certification.',
    'I do not hold a certificate in project management.',
    'I am not certified in project management.',
    'I don’t have a confirmed certification to cite.',
  ])('requires evidence for %s', (claim) => {
    expect(qualificationIssues(claim, absent, required).size).toBe(0);
    for (const cv of [
      '',
      held,
      'Project management certification pending.',
      'Project management certification expired.',
    ]) {
      expect(qualificationIssues(claim, cv, required)).toContain('unsupported_denial');
    }
  });
  it('distinguishes study from graduation', () => {
    const cv =
      'Currently studying for a diploma and have not graduated. Diploma in Procurement at Central College.';
    expect(letterIssues('I have a Diploma in Procurement.', cv, '')).toContain('grounding');
    expect(letterIssues('I am studying for a diploma in procurement.', cv, '')).toEqual([]);
    expect(letterIssues('I am pursuing a diploma in accounting.', cv, '')).toContain('grounding');
  });
  it('requires the appropriate jurisdiction-independent credential type', () => {
    expect(credentialSupported('Driving licence issued in 2024.', 'driving license')).toBe(true);
    expect(credentialSupported('Driving certificate.', 'driving license')).toBe(false);
  });
  it('checks a reference independently of the supported supervision limit', () => {
    const first =
      'I supported a lead rather than supervising staff, so I know the workshop setting.';
    const notice = ' Project management certification is essential.';
    expect(letterIssues(first + notice, applicant, job)).toEqual([]);
    expect(
      letterIssues(
        first + notice + ' I don’t have a confirmed certification to cite.',
        applicant,
        job,
      ),
    ).toEqual(['unsupported_denial']);
    expect(letterIssues(first + notice + ' I hold it.', applicant, job)).toContain('grounding');
  });
});
