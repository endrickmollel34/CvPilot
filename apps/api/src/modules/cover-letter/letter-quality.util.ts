import {
  credentialSupported,
  equivalentLimitation,
  qualificationIssues,
} from './qualification-evidence.util';
/** Narrow, deterministic checks after generation. Never send another provider request here. */
export type LetterIssue = 'grounding' | 'coverage' | 'unsupported_denial' | 'repetition';

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+#]+/gu, ' ')
    .trim();
}

function includesPhrase(text: string, phrase: string): boolean {
  return (' ' + normalize(text) + ' ').includes(' ' + normalize(phrase) + ' ');
}

// Limit hard coverage checks to compact named tools and credentials in explicit lists.
// Free-form responsibilities and ambiguous alternatives need semantic review.
export function namedRequirements(job: string): string[] {
  const terms = new Set<string>();
  const heading =
    /\b(?:essential|required|mandatory|must-have)\s+(?:requirements|qualifications|skills|tools)\s*:\s*([^\r\n.!?]{1,240})(?=[.!?\r\n]|$)/gi;
  for (const match of job.matchAll(heading)) {
    for (const part of match[1]!.split(/[,;&]|\band\b/i)) {
      const term = part.trim();
      if (/\bor\b|\/|optional|preferred/i.test(term)) continue;
      if (
        /^(?:Excel|Word|Outlook|[A-Z][A-Z0-9+#]{1,14}|[A-Z][a-z]+[A-Z][A-Za-z0-9]+)$/.test(term) ||
        /^(?:[a-z]+[ -]){1,3}(?:certification|licen[cs]e|certificate)$/i.test(term)
      ) {
        terms.add(term);
      }
    }
  }
  return [...terms];
}

// Accept a narrow paraphrase of an explicit, skill-specific education limit.
// A class on its own does not rule out later professional use.
function classroomOnly(clause: string, cv: string): boolean {
  const skill = /^rather than professional ([a-z0-9+#]+(?: [a-z0-9+#]+)?) experience$/.exec(
    clause,
  )?.[1];
  if (!skill) return false;
  let limited = false;
  for (const line of cv.split(/[.!?\n]+/)) {
    if (!includesPhrase(line, skill)) continue;
    const fact = normalize(line);
    if (
      ['studied ', 'practised ', 'practiced ', 'learned '].some((verb) =>
        [' in a classroom exercise only', ' in class only', ' in the classroom only'].some(
          (end) => fact === verb + skill + end || fact === 'i ' + verb + skill + end,
        ),
      )
    ) {
      limited = true;
    } else if (
      /\b(used|using|maintained|developed|built|professional|production|deployed|managed|wrote)\b/.test(
        fact,
      )
    ) {
      return false;
    }
  }
  return limited;
}

// Identify a recurring action, object and tool from the same CV fact.
// Repeating a job title or tool alone is normal. Count distinct paragraphs.
function repeatsTask(body: string, cv: string): boolean {
  const sentences = body.split(/\n\s*\n/).map((p) => p.split(/[.!?\n]+/).map(normalize));
  if (sentences.length < 3) return false;
  for (const line of cv.split(/[.!?\n]+/)) {
    const fact =
      /\b(review|check|track|process|record|monitor|audit|verify|prepare|manage|analyse|analyze)(?:ed|d)?\s+(?:\d+\s+)?([a-z]{4,}?)s?\s+(?:(?:per|each|a) \w+ )?(?:using|in|with) ([a-z0-9+#]{3,})\b/.exec(
        normalize(line),
      );
    if (!fact) continue;
    const verb = fact[1]!.replace(/e$/, '');
    const noun = fact[2]!;
    const tool = fact[3]!;
    if (['the', 'our', 'their', 'this'].includes(tool)) continue;
    const action = new RegExp('^' + verb + '(?:e|es|ed|s|ing)?$');
    const matches = sentences.filter((paragraph) =>
      paragraph.some((sentence) => {
        const tokens = sentence.split(' ');
        return (
          tokens.includes(tool) &&
          tokens.some((t) => t === noun || t === noun + 's') &&
          tokens.some((t) => action.test(t))
        );
      }),
    );
    if (matches.length >= 3) return true;
  }
  return false;
}

const credential = /\b(?:certification|licen[cs]e|certificate)\b/i;

function impliesEligibility(body: string, term: string): boolean {
  const assurance =
    /\b(?:i|my (?:qualifications|credentials|experience|background)) (?:already |fully )?(?:meets?|satisf(?:y|ies)|fulfil(?:l)?s?) (?:it\b|(?:this|that|these|the|your|all)(?: (?:the|essential|your|certification|credential|licen[cs]e|qualification)){0,3} (?:requirements?|criteria|conditions?)\b)/i;
  let previous = '';
  for (const sentence of body.split(/[.!?\n]+/)) {
    const current = normalize(sentence);
    if (includesPhrase(current, term) || includesPhrase(previous, term)) {
      if (
        assurance.test(current) ||
        /\bi (?:hold|have|earned|possess) (?:it|this (?:certification|certificate|licen[cs]e))\b/i.test(
          current,
        )
      )
        return true;
    }
    previous = current;
  }
  return false;
}

// Only shorten an acknowledgement of the vacancy itself. Leave independent
// assertions of an award intact so the final checks can reject them.
export function clarifyCredential(body: string, cv: string, job: string): string {
  const required = namedRequirements(job).filter(
    (t) => credential.test(t) && !credentialSupported(cv, t),
  );
  if (!required.length) return body;
  return body.replace(
    /\bI understand that (?:an? )?([a-z -]+(?:certification|certificate|licen[cs]e)) is an essential requirement, and would be glad to discuss how my qualifications meet it\./gi,
    (original: string, term: string) =>
      required.some((t) => normalize(t) === normalize(term))
        ? 'I understand that you require ' + term + '.'
        : original,
  );
}

export function letterIssues(body: string, cv: string, job: string): LetterIssue[] {
  const issues = new Set<LetterIssue>();
  const terms = namedRequirements(job);
  for (const issue of qualificationIssues(body, cv, terms)) issues.add(issue);
  for (const term of terms) {
    if (!includesPhrase(body, term) && !(credential.test(term) && credentialSupported(body, term)))
      issues.add('coverage');
    const t = normalize(term);
    const verified = credential.test(t) ? credentialSupported(cv, term) : includesPhrase(cv, term);
    if (credential.test(t) && !verified && impliesEligibility(body, term)) issues.add('grounding');
    for (const prefix of ['i hold', 'i have', 'i earned', 'i obtained', 'my', 'i possess']) {
      if (prefix === 'my' && !/certification|licen[cs]e|certificate/.test(t)) continue;
      for (const article of ['', 'a ', 'the ', 'an ']) {
        const claim = prefix + ' ' + article + t;
        if (includesPhrase(body, claim) && !verified) {
          issues.add('grounding');
        }
      }
    }
    if (
      !credential.test(t) &&
      ['i lack', 'i do not have', 'i have no experience with'].some(
        (prefix) => includesPhrase(body, prefix + ' ' + t) && !includesPhrase(cv, prefix + ' ' + t),
      )
    ) {
      issues.add('unsupported_denial');
    }
  }

  const sentences = new Set<string>();
  const metrics = new Set<string>();
  for (const sentence of body.split(/[.!?\n]+/)) {
    const clean = normalize(sentence);
    // A contrast can deny experience just as directly as "I never ...".
    // Preserve explicit limitations quoted from the CV. Ignore future comparisons.
    // Separate independent clauses only. Keep coordinated lists such as
    // "without supervising staff, designing materials or leading sessions" intact.
    for (const part of sentence.split(
      /;\s*|,\s+(?=(?:so|but|yet|and\s+(?=I\b|my\b|we\b)|while|which|where|because|although)\b)|\s+(?:but|and)\s+(?=I\b|without\b|rather than\b)/i,
    )) {
      const denial = part.match(
        /\b(?:i (?:have never|never|did not|have not|lack|had no)|i['’](?:ve never|ve not)|i (?:didn['’]t|haven['’]t)|rather than|instead of|without)\s+(.+)/i,
      );
      if (denial && !/\b(?:would|will|could|plan to)\b/i.test(part.slice(0, denial.index))) {
        const clause = normalize(denial[0]);
        const explicit =
          includesPhrase(cv, clause.replace(/^i /, '')) || equivalentLimitation(cv, clause);
        const task =
          /\b(?:lead|led|leading|design(?:ed|ing)?|manag(?:e|ed|ing)|supervis(?:e|ed|ing)|coordinat(?:e|ed|ing)|approv(?:e|ed|ing)|us(?:e|ed|ing)|work(?:ed|ing)?|experience|training)\b/i;
        if (
          !explicit &&
          !classroomOnly(clause, cv) &&
          task.test(clause) &&
          /\b(?:i|my|me)\b/i.test(sentence)
        ) {
          issues.add('unsupported_denial');
        }
      }
    }
    if (clean.split(' ').length >= 9 && sentences.has(clean)) issues.add('repetition');
    sentences.add(clean);
    // Repeated quantified evidence, e.g. "45 invoices per month", even in a new sentence.
    for (const found of clean.matchAll(
      /\b\d+ [a-z]+ (?:per|each|a) (?:day|week|month|year|shift|term)\b/g,
    )) {
      if (metrics.has(found[0])) issues.add('repetition');
      metrics.add(found[0]);
    }
  }
  if (repeatsTask(body, cv)) issues.add('repetition');
  return [...issues];
}

/** Remove only redundant wording in new drafts. Never add a claim to meet a word count. */
export function trimLetterEchoes(body: string, cv: string): string {
  return body
    .split(/(\n\s*\n)/)
    .map((paragraph) => {
      const cleaned = paragraph.replace(
        /([.!?])\s+([A-Za-z][\w+#.-]*) is (?:also )?a tool I use in my current work\./g,
        (sentence: string, punctuation: string, tool: string, offset: number) => {
          const before = paragraph.slice(0, offset);
          return includesPhrase(before, 'using ' + tool) &&
            /\bI (?:use|review|check|prepare|maintain|track|process)\b/i.test(before)
            ? punctuation
            : sentence;
        },
      );
      return cleaned
        .replace(
          /\bMy ([a-z]+) studies are ongoing; I am currently studying for a (diploma|degree) and have not yet graduated\./gi,
          (original: string, subject: string, award: string) =>
            includesPhrase(cv, award + ' in ' + subject)
              ? 'I am currently studying for a ' + award + ' in ' + subject + '.'
              : original,
        )
        .replace(
          /\bMy ([a-z]+) studies are ongoing; I am currently studying for (a (?:diploma|degree) in \1)\b/gi,
          'I am currently studying for $2',
        );
    })
    .join('');
}

export interface LetterContext {
  cv: string;
  job: string;
  title: string;
  employer: string;
}

/** Extra screening for short letters, in addition to normal factual and repetition checks. */
export function hasShortLetterEvidence(body: string, context: LetterContext): boolean {
  const paragraphs = body.trim().split(/\n\s*\n/);
  if (paragraphs.length < 3) return false;
  const opening = paragraphs[0]!;
  const closing = paragraphs[paragraphs.length - 1]!;
  if (
    !context.title.trim() ||
    !context.employer.trim() ||
    !includesPhrase(opening, context.title) ||
    !includesPhrase(opening, context.employer)
  )
    return false;
  if (
    !/\bthank(?:s| you)\b/i.test(closing) ||
    !/\b(?:discuss|conversation|speak|talk|meet|interview|hearing from|hear from)\b/i.test(closing)
  )
    return false;

  // Look for a concrete phrase shared with the CV and a separate link to a job duty.
  const middle = normalize(paragraphs.slice(1, -1).join(' '));
  const tokens = middle.split(' ');
  const source = ' ' + normalize(context.cv) + ' ';
  const matchesCv = tokens.some((_, i) => {
    const phrase = tokens.slice(i, i + 3);
    return (
      phrase.length === 3 &&
      phrase.filter((t) => t.length >= 4 || /^\d+$/.test(t)).length >= 2 &&
      source.includes(' ' + phrase.join(' ') + ' ')
    );
  });
  const terms = new Set(
    normalize(context.job)
      .split(' ')
      .filter(
        (t) =>
          t.length >= 5 &&
          !includesPhrase(context.title + ' ' + context.employer, t) &&
          !/^(?:about|would|their|which|these|experience|skills|position|application|candidate|required|requirements|successful|working|company)$/.test(
            t,
          ),
      ),
  );
  return matchesCv && new Set(tokens.filter((t) => terms.has(t))).size >= 2;
}
