import {
  clarifyCredential,
  letterIssues,
  hasShortLetterEvidence,
  trimLetterEchoes,
} from './letter-quality.util';

const job = 'Essential requirements: PowerPoint and project management certification.';
const cv =
  'Assisted with seven workshops using PowerPoint. Supported a lead without supervising staff.';
const neutral =
  'I recognise the project management certification requirement. I assisted with seven workshops using PowerPoint.';

describe('letter quality before saving', () => {
  it('distinguishes interest in learning a required tool from omitting or denying it', () => {
    const tools = 'Required skills: Excel and SPSS.';
    expect(letterIssues('I use Excel.', 'Excel', tools)).toEqual(['coverage']);
    expect(letterIssues('I use Excel. I would learn SPSS.', 'Excel', tools)).toEqual([]);
    expect(letterIssues('I use Excel. I lack SPSS.', 'Excel', tools)).toContain(
      'unsupported_denial',
    );
    expect(letterIssues('I use Excel.', 'Excel', 'Required skills: Excel or SPSS.')).toEqual([]);
  });

  it('preserves explicit boundaries without inferring other limitations', () => {
    expect(
      letterIssues(neutral + ' I supported a lead without supervising staff.', cv, job),
    ).toEqual([]);
    expect(
      letterIssues(
        neutral + ' My contribution was to assist rather than lead or design materials.',
        cv,
        job,
      ),
    ).toContain('unsupported_denial');
    expect(letterIssues(neutral + ' I never designed workshop materials.', cv, job)).toContain(
      'unsupported_denial',
    );
    expect(
      letterIssues(
        neutral + ' I would check the records rather than approve them immediately.',
        cv,
        job,
      ),
    ).toEqual([]);
  });

  it('does not turn silence or a pending credential into a qualification', () => {
    const claim = 'I have a project management certification. I use PowerPoint.';
    for (const source of [cv, cv + ' Project management certification pending.']) {
      expect(letterIssues(claim, source, job)).toContain('grounding');
    }
    expect(letterIssues(claim, cv + ' Project management certification awarded.', job)).toEqual([]);
    expect(letterIssues(neutral, cv, job)).toEqual([]);
  });

  it('detects copied sentences and repeated rates without rejecting different figures', () => {
    const sentence = 'I checked the source registers against the summaries during site visits. ';
    expect(letterIssues(sentence.repeat(2), '', '')).toEqual(['repetition']);
    const fact = 'I checked 45 invoices per month. ';
    expect(letterIssues(fact + 'Reviewing 45 invoices per month helped.', '', '')).toEqual([
      'repetition',
    ]);
    expect(letterIssues(fact + 'I filed 20 reports per month.', '', '')).toEqual([]);
  });
});

describe('specificity of saved letter checks', () => {
  const comparison = 'I studied SQL in class, rather than professional SQL experience.';
  const limited = 'Studied SQL in a classroom exercise only.';
  it('accepts a stated classroom limit only for the matching skill', () => {
    expect(letterIssues(comparison, limited, '')).toEqual([]);
    for (const cv of [
      'Studied SQL in class.',
      'Studied Oracle in class only.',
      limited + ' Used SQL in production.',
    ]) {
      expect(letterIssues(comparison, cv, '')).toContain('unsupported_denial');
    }
    expect(letterIssues('I never designed workshop materials.', limited, '')).toContain(
      'unsupported_denial',
    );
  });

  it('counts paraphrased tasks in separate paragraphs but allows distinct uses of a tool', () => {
    const source = 'Reviewed 45 invoices per month using Excel.';
    const intro = 'My responsibilities include reviewing invoices using Excel.\n\n';
    const example = 'I review 45 invoices per month using Excel.\n\n';
    expect(letterIssues(intro + example + 'I use Excel for invoice review.', source, '')).toContain(
      'repetition',
    );
    expect(
      letterIssues(intro + example + 'I would track outstanding cases in Excel.', source, ''),
    ).toEqual([]);
  });
});

describe('concise cover letters', () => {
  const context = {
    title: 'Accounts Clerk',
    employer: 'Kijani Group',
    cv: 'Reviewed 45 invoices per month using Excel. Diploma in Procurement.',
    job: 'Review invoices and maintain payment records.',
  };
  const letter =
    'I am applying for the Accounts Clerk position at Kijani Group.\n\n' +
    'I review 45 invoices per month using Excel. I would check payment records.\n\n' +
    'I would welcome a conversation about payments. Thank you for your time.';
  it('requires role, employer, evidence, job relevance and a separate close', () => {
    expect(hasShortLetterEvidence(letter, context)).toBe(true);
    for (const key of ['title', 'employer', 'cv', 'job']) {
      expect(hasShortLetterEvidence(letter, { ...context, [key]: 'something else' })).toBe(false);
    }
    expect(hasShortLetterEvidence(letter.replaceAll('\n', ' '), context)).toBe(false);
  });

  it('removes a repeated tool but preserves different tools and unconfirmed education details', () => {
    const first = 'I review invoices using Excel.';
    const extra = ' Excel is also a tool I use in my current work.';
    expect(trimLetterEchoes(first + extra, context.cv)).toBe(first);
    expect(trimLetterEchoes(first + extra.replace('Excel', 'Word'), context.cv)).toContain('Word');
    const study =
      'My procurement studies are ongoing; I am currently studying for a diploma and have not yet graduated.';
    expect(trimLetterEchoes(study, context.cv)).toBe(
      'I am currently studying for a diploma in procurement.',
    );
    expect(trimLetterEchoes(study, 'Diploma in Accounting')).toBe(study);
  });
});

describe('sentence boundaries and certification wording', () => {
  const support = 'I supported the project lead without supervising staff';
  const evidence = 'Supported the project lead without supervising staff.';
  const risky =
    'I understand that a project management certification is an essential requirement, and would be glad to discuss how my qualifications meet it.';
  const safe = 'I understand that you require project management certification.';
  it('separates a supported limitation from a new thought', () => {
    for (const next of [
      ', so I’d welcome a conversation.',
      '; I would enjoy working with you.',
      ', which taught me a lot.',
    ]) {
      expect(letterIssues(support + next, evidence, '')).toEqual([]);
    }
    for (const next of [
      ', but I never designed materials.',
      '; I did not lead sessions.',
      ', and designing materials.',
      ' or designing materials.',
    ]) {
      expect(letterIssues(support + next, evidence, '')).toContain('unsupported_denial');
    }
    expect(letterIssues('I would help, but I never led a team.', '', '')).toContain(
      'unsupported_denial',
    );
  });
  it('neutralizes the saved implication and still rejects separate unsupported claims', () => {
    expect(letterIssues(risky, cv, job)).toContain('grounding');
    expect(clarifyCredential(risky, cv, job)).toBe(safe);
    expect(letterIssues(safe + ' I use PowerPoint.', cv, job)).toEqual([]);
    for (const extra of [
      'I meet this requirement.',
      'My credentials satisfy it.',
      'I hold this certification.',
      'I have a project management certification.',
    ]) {
      expect(letterIssues(clarifyCredential(risky + ' ' + extra, cv, job), cv, job)).toContain(
        'grounding',
      );
    }
    expect(letterIssues(safe + ' I meet the team weekly.', cv, job)).not.toContain('grounding');
  });
  it('requires evidence of a completed credential', () => {
    for (const status of ['pending', 'expired', 'in progress', 'not awarded']) {
      expect(clarifyCredential(risky, 'Project management certification ' + status, job)).toBe(
        safe,
      );
    }
    const qualified = 'Project management certification awarded in 2024.';
    expect(clarifyCredential(risky, qualified, job)).toBe(risky);
    expect(letterIssues(risky, qualified, job)).not.toContain('grounding');
  });
});
