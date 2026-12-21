import { countLetterWords } from './letter-word-count.util';

/** Select writing guidance, never infer an applicant's seniority from CV length. */
export function exampleGuidance(cv: string, vacancy: string): string {
  const bullets = cv.match(/^[ \t]*[-•*▪][ \t]+/gm)?.length ?? 0;
  if (countLetterWords(cv) >= 140 && (bullets === 0 || bullets >= 3)) {
    return (
      'Choose the most relevant example, then add another only if it shows a different strength. ' +
      'If only one example fits, use it once and explain how you would approach a different duty.'
    );
  }

  // Only fixed editorial questions are selected here. No vacancy or CV text is promoted to instructions.
  const question = /\b(invoices?|payments?|payables)\b/i.test(vacancy)
    ? 'What discrepancy might deserve a second look before a payment, and what information would help resolve it?'
    : /\b(workshops?|training sessions?)\b/i.test(vacancy)
      ? 'How could you adapt one activity for the people attending and find out whether it helped?'
      : /\b(incidents?|support tickets?|troubleshoot\w*)\b/i.test(vacancy)
        ? 'What would you check first when someone reports a problem, and what would you pass on to a colleague?'
        : 'What everyday decision would you need to make in this role, and who would benefit from getting it right?';

  return [
    'Plan a letter of about 310 words before writing. Do not describe the applicant as inexperienced.',
    'Open with a specific reason this work matters to you. Save the strongest example for the next paragraph.',
    'Tell that example once. A course, project, volunteer contribution or placement counts if documented.',
    'Keep the task, tool and any figure together. Do not restate them as a skill or repeat them in the closing.',
    'If no example is documented, use an actual detail from the CV and keep any application of it prospective.',
    'Give the reader a glimpse of your judgement on a different duty. Imagine one realistic situation.',
    question,
    'Use this question to think, not as a heading. Make clear the situation is hypothetical and explain why your choice matters.',
    'Use another paragraph for a distinct responsibility or one practical learning step. Preserve ongoing study and the limits of your role.',
    'End with a short invitation about the work itself. Avoid generic claims about how your experience could support the company.',
    'Read for meaning. If two sentences make the same point, keep the more specific one. Keep a complete shorter draft. If below 220 words, explain a relevant decision and why it matters. Never restate a tool or ongoing study just to add words.',
  ].join(' ');
}
