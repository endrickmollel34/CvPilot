import { exampleGuidance } from './example-guidance.util';

describe('guidance for limited examples', () => {
  it.each([
    ['Review invoices and maintain payment records', 'discrepancy'],
    ['Prepare workshops', 'adapt one activity'],
    ['Resolve database incidents', 'pass on to a colleague'],
    ['Assist customers', 'everyday decision'],
  ])('selects a prospective question for %s', (job, phrase) => {
    const prompt = exampleGuidance('Currently studying for a diploma.', job);
    expect(prompt).toContain(phrase);
    expect(prompt).toContain('hypothetical');
    expect(prompt).toContain('Do not restate');
    expect(prompt).toContain('If no example is documented');
    expect(prompt).not.toContain(job);
  });

  it('uses distinct examples when available and supports long profiles with few bullets', () => {
    const long = 'coursework '.repeat(150);
    expect(exampleGuidance(long + '\n- first\n- second', '')).toContain('hypothetical');
    expect(exampleGuidance(long + '\n- first\n- second\n- third', '')).toContain(
      'different strength',
    );
  });
});
