import type { CvEvidence } from './cv-evidence.util';

/**
 * Conservative, narrow-scope deterministic guard against the specific
 * hallucination pattern discovered in manual regression testing: a cover
 * letter asserting the candidate currently POSSESSES a technology/skill/soft
 * skill that never appears anywhere in their CV, phrased as a factual claim
 * rather than genuine aspiration — e.g. "I am proficient in Python" vs "I am
 * interested in learning Python." Both mention Python; only the first is a
 * fabrication.
 *
 * V2 (Cover Letter Quality V2): the original version checked every claim
 * against one flat blob of "CV text + candidate skills" — which meant a term
 * that was ONLY ever listed in a skills section (never demonstrated in a
 * work bullet) was treated as fully equivalent to genuine work experience.
 * That let the model inflate "REST APIs" (a skills-list entry) into "I
 * developed scalable REST APIs at Toyota" (an unearned experience claim) —
 * production QA's exact "semantic claim inflation" finding. This version
 * checks each claim against the RIGHT evidence tier for its strength (see
 * CvEvidence in cv-evidence.util.ts):
 *   - An EXPERIENCE-strength claim ("I have experience with X", "I
 *     developed X", "X prepared me to...") must be grounded in
 *     `evidence.experienceText` specifically — a skills-list entry alone is
 *     not enough.
 *   - A KNOWLEDGE-strength claim ("I have knowledge of X", "familiar with
 *     X") is grounded by EITHER tier — a skills-list entry is genuinely
 *     sufficient for a modest knowledge claim.
 *
 * This also extends the checked-term list beyond technologies to a small
 * set of commonly-hallucinated SOFT_SKILL_TERMS (attention to detail,
 * problem-solving, teamwork, agile, leadership, communication, ...) — the
 * second production QA finding ("unsupported soft-skill/team claims"),
 * checked with the same tiered logic (e.g. "I have agile experience"
 * requires "agile" to actually appear in experienceText, not just anywhere).
 *
 * V2.1: production QA found a subtler loophole — the model stopped claiming
 * unsupported PAST experience, but started implying unsupported FUTURE
 * CAPABILITY instead, e.g. "I am eager to leverage my database design and
 * MySQL knowledge to contribute to ... implementing secure authentication
 * systems" (no CV evidence of authentication at all). The old
 * NON_CLAIM_OVERRIDE_PATTERNS exempted the *entire* sentence unconditionally
 * once it spotted an aspirational opener like "eager to" or "interested
 * in" — so a genuinely unsafe capability claim later in the same sentence
 * was never even checked. Two changes fix this:
 *   - A new CAPABILITY_CLAIM_PATTERNS category ("I can/could/am able to/am
 *     ready to contribute/implement/deliver/handle/lead/apply/build/help")
 *     — present-tense capability claims, distinct from past-tense
 *     experience claims but held to the same bar: grounded in
 *     experienceText specifically, never by a skills-list entry alone (a
 *     skill only ever supports "I'd like to develop this," never "I can
 *     deliver this").
 *   - The former NON_CLAIM_OVERRIDE_PATTERNS is split into
 *     ASPIRATIONAL_OVERRIDE_PATTERNS (soft — "interested in," "eager to,"
 *     ...) and NEGATION_OVERRIDE_PATTERNS (hard — "haven't," "without,"
 *     ...). Aspirational framing no longer exempts a sentence that ALSO
 *     matches an experience/capability claim pattern — the capability claim
 *     wins, since aspirational language can otherwise be used to smuggle in
 *     an unearned capability claim. Negation framing still always wins
 *     unconditionally — explicitly disclaiming a technology is inherently
 *     honest regardless of what else the sentence says.
 *
 * V2.1.1: V2.1's tier classification was still WHOLE-SENTENCE — the moment
 * any part of a sentence matched an experience/capability pattern, EVERY
 * checked term anywhere else in that same sentence was required to be
 * experience-grounded, even a genuinely separate, honestly-phrased
 * knowledge-only mention. In production this caused a real availability
 * regression: "My familiarity with Python, Java, and REST APIs, along with
 * my knowledge of database design and MySQL, provides a strong foundation
 * for tackling the responsibilities of this role." was rejected outright,
 * because "a strong foundation" (an EXPERIENCE_CLAIM_PATTERN) appearing
 * anywhere in the sentence promoted Python/Java/REST APIs/database
 * design/MySQL — all genuinely skills-only, all honestly phrased via
 * "familiarity with"/"knowledge of" — into an experience-tier requirement
 * they could never satisfy, exhausting all 3 retries on every attempt
 * regardless of what the model actually wrote.
 *
 * The fix: claim-pattern matches are now POSITIONAL (findClaimSpans), and
 * each checked-term OCCURRENCE is graded only against its NEAREST governing
 * claim pattern (resolveGoverningTier) — preferring the nearest one that
 * precedes the term (natural English word order puts the governing phrase
 * before its object: "familiarity with Python," "can implement
 * authentication"). This is still fully deterministic/regex-based (no NLP),
 * reuses every existing pattern list unchanged, and correctly separates
 * "My knowledge of MySQL [safe knowledge claim], and I can contribute to
 * implementing authentication [unsafe capability claim]" into two
 * independently-graded claims about two different terms, even with no
 * clause-boundary punctuation between them.
 *
 * V3 (RABBIT_NOTEBOOK.md §55): production found a real letter claiming "I am
 * also familiar with React and Node.js" for a CV with neither anywhere in
 * it — both names are explicit EMPLOYER_REQUIREMENTS (the job description
 * literally says "Develop... using React" and "Build... using Node.js"), so
 * this is exactly the class of bug this guard exists to catch. Root cause:
 * KNOWN_TECH_TERMS below is a fixed, curated list, and "react"/"node"/
 * "node.js" simply were not on it — so those specific terms were never
 * checked at all, regardless of how clearly the sentence matched a
 * KNOWLEDGE_CLAIM_PATTERN. Confirmed directly: the SAME generated letter
 * correctly used honest, aspirational wording for "REST APIs" and
 * "PostgreSQL" — both ARE on the list — proving the deterministic guard
 * (not the prompt alone) is what enforces this, and that anything off the
 * list is completely unguarded.
 *
 * A fixed list, however large, can only ever chase the specific
 * technologies someone thought to add — the general fix is to derive
 * checked terms from the SPECIFIC job description each letter is actually
 * generated against, not a static vocabulary. `extractJobDescriptionTerms`
 * below extracts technology-shaped tokens directly from EMPLOYER_REQUIREMENTS
 * for that one generation call: dotted framework names (Node.js, Next.js),
 * mixed-internal-capital compound names (PostgreSQL, GraphQL, TypeScript),
 * and short all-caps acronyms (SQL, REST, AWS) — shapes that are
 * overwhelmingly technology names in real English prose, so this needs no
 * hardcoded vocabulary at all and automatically covers any future
 * technology with one of these shapes. This is deliberately safe even when
 * it over-extracts a non-technology token (e.g. a company-name acronym):
 * an extracted term only ever causes a violation if the LETTER ALSO makes
 * an unsupported possession/experience/capability claim ABOUT it — an
 * innocuous over-extracted term that the letter never mentions in a claim
 * position is completely inert.
 *
 * The one gap this can't close: ordinary-cased common framework names with
 * no distinctive shape at all — "React" has no internal capital and isn't
 * an acronym, so no syntactic rule catches it. COMMON_FRAMEWORK_NAMES below
 * is a small, explicitly-labelled supplement for exactly this residual
 * class (checked the same way, by simple presence in the job description) —
 * not a replacement for the syntactic mechanism above, which remains the
 * actual generalizing fix for anything with a distinctive shape.
 *
 * This deliberately does NOT attempt general free-form factual verification
 * (that is a semantic-entailment problem regex cannot solve reliably — see
 * the investigation report). It only flags a sentence when BOTH:
 *   1. it names a known term absent from the required evidence tier, AND
 *   2. it matches a well-known claim-strength phrasing pattern for that
 *      tier,
 * and it NEVER flags a sentence that also matches a clear non-claim
 * (aspirational, learning-interest, or negated/disclaiming) phrasing pattern
 * — that override always wins. Anything more ambiguous than that (no clear
 * claim pattern either way) is intentionally left unflagged, trusting the
 * strengthened system prompt rather than risking a brittle heuristic that
 * damages honest, naturally-written text.
 */

const KNOWN_TECH_TERMS: readonly string[] = [
  'python',
  'java',
  'typescript',
  'javascript',
  'rest api',
  'rest apis',
  'restful',
  'postgresql',
  'postgres',
  'mysql',
  'sql',
  // V3 (RABBIT_NOTEBOOK.md §56): added alongside 'sql' — NOT a generalization
  // that "database experience" implies these; each remains its own
  // independently-checked term, matched only against its own literal
  // occurrence, exactly like every other entry in this list. Generic
  // database-management work (e.g. this CV's real "managed internal
  // databases") must never, by itself, satisfy a claim naming SQL or
  // relational databases specifically — a candidate could equally have
  // worked with a NoSQL store, a spreadsheet, or no database engine at all.
  'relational database',
  'relational databases',
  'database design',
  'git',
  'github',
  'docker',
  'kubernetes',
  'ci/cd',
  'ci cd',
  'continuous integration',
  'continuous deployment',
  'aws',
  'azure',
  'gcp',
  'google cloud',
  'cloud platform',
  'cloud platforms',
  'cloud computing',
  'scalable system',
  'scalable systems',
  'scalability',
  'database query optimization',
  'query optimization',
  'database optimization',
  // Deliberately just the bare word, not "authentication system(s)" /
  // "secure authentication" as separate entries — containsWholePhrase's
  // whole-word matching already finds "authentication" inside any of those
  // longer phrases, so a CV that says "Implemented authentication using
  // OAuth" correctly grounds a claim about "authentication systems" too;
  // adding the longer phrases as their OWN separate terms would instead
  // require an exact-phrase match and wrongly reject that case.
  'authentication',
  'authorization',
];

// Commonly-hallucinated soft skills / team methodologies — never inferable
// from unrelated technical work (e.g. debugging software does not, by
// itself, establish "attention to detail" or "agile experience").
const SOFT_SKILL_TERMS: readonly string[] = [
  'attention to detail',
  'problem-solving',
  'problem solving',
  'teamwork',
  'team player',
  'cross-functional collaboration',
  'agile',
  'scrum',
  'leadership',
  'communication skills',
  'strong communication',
  'stakeholder management',
  'collaborative',
];

// See the module header's V3 comment. Deliberately a small, explicitly-
// labelled supplement, not a replacement for the syntactic extraction below
// — only for extremely common ordinary-cased framework/language names that
// have no distinctive shape a regex could reliably identify on its own.
//
// Fix (RABBIT_NOTEBOOK.md §56): originally only consulted INSIDE
// extractJobDescriptionTerms, so a term like "react" was only ever checked
// when a job description happened to be supplied — an unnecessary and
// fragile dependency. There is no principled reason a claim of possessing a
// well-known technology should go unguarded just because no job
// description was passed to this call; these are now part of the ALWAYS-
// checked ALL_CHECKED_TERMS below, exactly like "python"/"docker" already
// are. Only the SYNTACTIC shape-based extraction further below (dotted/
// mixed-case/acronym) genuinely needs the job description's own text to
// run against, since it finds terms that were never enumerated anywhere.
const COMMON_FRAMEWORK_NAMES: readonly string[] = [
  'react',
  'vue',
  'angular',
  'svelte',
  'ember',
  'node',
  'django',
  'flask',
  'rails',
  'express',
  'redux',
  'jquery',
  'bootstrap',
  'tailwind',
  'sass',
  'webpack',
  'vite',
  'go',
  'golang',
  'rust',
  'swift',
  'kotlin',
  'flutter',
  'ruby',
  'php',
  'html',
  'css',
];

const ALL_CHECKED_TERMS: readonly string[] = [
  ...KNOWN_TECH_TERMS,
  ...SOFT_SKILL_TERMS,
  ...COMMON_FRAMEWORK_NAMES,
];

// Framework/language names with a distinctive dotted suffix — Node.js,
// Next.js, Vue.js, Nest.js, ASP.NET, .NET. Case-insensitive so "node.JS" or
// "Node.Js" still matches; the shape (a word immediately followed by a
// recognised dotted suffix) is what makes this safe, not the casing.
const DOTTED_SUFFIX_RE = /\b[a-z][a-z0-9]*\.(?:js|net)\b/gi;

// Compound names with an internal capital after a lowercase letter —
// PostgreSQL, JavaScript, TypeScript, GitHub, GraphQL, MongoDB, WebSocket,
// OAuth, NestJS. Ordinary English prose never capitalizes mid-word, so this
// shape is inherently high-precision for real technology names without
// needing a hardcoded list of them.
const MIXED_CASE_RE = /\b[a-zA-Z]*[a-z][A-Z][a-zA-Z0-9]*\b/g;

// Short all-caps acronyms — SQL, REST, API, AWS, JWT, ORM, CI, CD. Bounded
// to 2-6 letters; an over-extracted non-technology acronym (e.g. a company
// abbreviation) is harmless on its own — see the module header's safety
// argument — so no stoplist is needed here.
const ACRONYM_RE = /\b[A-Z]{2,6}\b/g;

/**
 * Extracts candidate technology-shaped tokens directly from a specific job
 * description (RABBIT_NOTEBOOK.md §55) — the general mechanism that lets
 * `findUnsupportedPossessionClaims` check a possession claim about ANY
 * technology the employer actually asked for, not just the fixed
 * KNOWN_TECH_TERMS list. See this module's header comment for the full
 * rationale and the deliberate safety property that makes over-extraction
 * harmless. Returns lowercase, deduplicated terms.
 *
 * §56: no longer also re-checks COMMON_FRAMEWORK_NAMES here — those are now
 * part of the permanent, always-checked ALL_CHECKED_TERMS (see its own
 * comment), so re-deriving them per job description would be redundant.
 * This function now only covers what genuinely NEEDS the job description's
 * own text: shapes that were never enumerated anywhere.
 */
export function extractJobDescriptionTerms(jobDescription: string): string[] {
  const found = new Set<string>();

  for (const match of jobDescription.matchAll(DOTTED_SUFFIX_RE)) found.add(match[0].toLowerCase());
  for (const match of jobDescription.matchAll(MIXED_CASE_RE)) found.add(match[0].toLowerCase());
  for (const match of jobDescription.matchAll(ACRONYM_RE)) found.add(match[0].toLowerCase());

  return [...found];
}

// Sentence matches ANY of these → a claim of genuinely demonstrated,
// hands-on experience — must be grounded in experienceText specifically,
// never satisfied by a skills-list entry alone.
const EXPERIENCE_CLAIM_PATTERNS: readonly RegExp[] = [
  /\b(experienced|well[- ]versed|expert)\s+(in|with)\b/i,
  /\b(strong|solid|extensive|deep|thorough|proven|hands[- ]on|practical)\s+([a-z0-9/-]+\s+){0,3}(experience|expertise|knowledge|understanding|background|foundation|proficiency)\b/i,
  /\b(have|has|had)\s+([a-z0-9-]+\s+){0,3}experience\b/i,
  // V5 (RABBIT_NOTEBOOK.md §57): "my professional experience with
  // JavaScript and React is limited" — a REAL production sentence that
  // slipped through both this and the §56 fix. Unlike "I have limited
  // experience with X" (already caught by the "have ... experience"
  // pattern above), this word order has no "have/has/had" verb at all — the
  // term sits BETWEEN "experience with" and "is limited," with nothing
  // matching any existing pattern. "Limited" experience still asserts SOME
  // existing experience (as opposed to none) and must be grounded like any
  // other experience-tier claim — a candidate with genuinely ZERO
  // experience should say "I have no experience with X" (a NEGATION_OVERRIDE
  // match) or express pure learning interest, never "my experience ... is
  // limited." The non-greedy middle group spans across the named
  // technologies between "experience with" and "is limited," so a term
  // anywhere in that span is governed by this one claim.
  /\b(my|our)\s+([a-z0-9/-]+\s+){0,2}(experience|knowledge|familiarity|proficiency|expertise)\s+(with|in|of)\s+.+?\s+is\s+(limited|minimal|basic|modest)\b/i,
  /\bexpertise\s+(in|with)\b/i,
  /\bbackground\s+in\b/i,
  /\b(developed|developing|develops|built|building|builds|designed|designing|designs|implemented|implementing|implements|delivered|delivering|delivers|deployed|deploying|deploys|architected|architecting|engineered|engineering|optimi[sz]ed|optimi[sz]ing|maintained|maintaining|maintains|debugged|debugging|automated|automating|configured|configuring|shipped|shipping)\b/i,
  /\b(prepared|equipped|enabled)\s+me\s+(\S+\s+){0,3}(to|for)\b/i,
  /\bresponsible for\b/i,
  // V4 (RABBIT_NOTEBOOK.md §56): found via this fix's own real-call
  // verification (not the original reported pair) — "this experience honed
  // my ability to work with relational databases" for a CV whose real
  // experience only ever says generic "managed internal databases," never
  // "relational." Same shape as "prepared/equipped/enabled me to" above.
  /\b(honed|sharpened|refined)\s+my\s+(\S+\s+){0,3}(ability|abilities|skills?)\b/i,
  // V6 (RABBIT_NOTEBOOK.md §58): moved here from KNOWLEDGE_CLAIM_PATTERNS —
  // "I am proficient in Java, C++, and Python" for a CV whose only mention
  // of those languages is a bare "Programming Languages: ..." list entry,
  // with no experience bullet or proficiency qualifier anywhere. "Proficient
  // in"/"skilled in"/"fluent in"/"competent in" are self-assessed SKILL-LEVEL
  // claims — the same shape as the already-strict "experienced in"/"expert
  // in"/"well-versed in" just above, not a modest "I have knowledge of X" —
  // so a bare skills-list entry alone must not be enough to ground them;
  // genuine experienceText evidence is required, exactly like its siblings.
  /\b(proficient|skilled|fluent|competent)\s+(in|with)\b/i,
];

// V2.1: present-tense/future CAPABILITY claims — "I can contribute to X,"
// "I am ready to implement X." Distinct from EXPERIENCE_CLAIM_PATTERNS
// (which match past-tense/gerund evidence of having actually done
// something), but held to the same bar: a capability claim about a
// requirement is only honest if the candidate has genuinely demonstrated
// evidence for it, never a bare skills-list entry (see the module header
// comment's production QA example: "eager to leverage my ... knowledge to
// contribute to ... implementing secure authentication systems").
const CAPABILITY_CLAIM_PATTERNS: readonly RegExp[] = [
  /\b(can|could|am able to|is able to|am ready to|is ready to)\s+(\S+\s+){0,4}(contribute|implement|deliver|handle|lead|apply|build|help)\b/i,
];

// V3 (RABBIT_NOTEBOOK.md §56): "further develop MY skills in X" — a second
// production letter, generated AFTER the §55 fix deployed, claimed exactly
// this for React/JavaScript. Distinct from CAPABILITY_CLAIM_PATTERNS (no
// "can/ready to") and from the genuinely aspirational "develop further
// experience with X" (an already-accepted good example — see this file's
// own spec): here "further" modifies the VERB ("further develop" = CONTINUE
// developing something already begun) and the object is POSSESSIVE ("my
// skills," not "further experience") — together these presuppose an
// existing capability being extended, not a clean statement of interest in
// acquiring a new one. Held to the same strict, experienceText-only bar as
// CAPABILITY_CLAIM_PATTERNS — a bare skills-list entry never satisfies it,
// matching this module's existing "a skill only ever supports 'I'd like to
// develop this,' never 'I can deliver this'" philosophy, extended to "I'm
// continuing to develop my already-existing [X] skill."
const IMPLIED_EXISTING_SKILL_PATTERNS: readonly RegExp[] = [
  /\bfurther\s+(develop|expand|build|grow|strengthen|deepen)(ing)?\s+my\b/i,
  /\bcontinue\s+to\s+(develop|build|grow|strengthen|deepen)\s+my\b/i,
  /\bbuild(ing)?\s+(up\s+)?on\s+my\s+(existing\s+)?/i,
];

// Sentence matches ANY of these (and no EXPERIENCE/CAPABILITY_CLAIM_PATTERNS)
// → a modest knowledge/familiarity claim — a skills-list entry alone is
// sufficient grounding.
const KNOWLEDGE_CLAIM_PATTERNS: readonly RegExp[] = [
  /\bknowledge\s+of\b/i,
  /\bfamiliar(ity)?\s+with\b/i,
  // V3 (RABBIT_NOTEBOOK.md §56): "my foundational understanding of SQL"
  // slipped through entirely uncaught — "understanding of" was simply
  // absent from every pattern list, so the sentence had NO claim span at
  // all and was skipped before any term was even checked, regardless of
  // whether "sql" itself was a recognised checked term (it already was).
  /\bunderstanding\s+of\b/i,
  /\b(my|the)\s+(technical\s+)?skills\s+(include|encompass|comprise)\b/i,
  // "I have excellent problem-solving skills" / "I have strong X skills" — a
  // self-assessed trait/skill claim, not a claim of having done the work on
  // the job, so a skills-list entry (or an experience mention) is enough.
  /\b(have|has|had)\s+([a-z0-9-]+\s+){0,3}skills?\b/i,
];

// "Soft" override — genuinely aspirational/learning-interest framing, but
// (V2.1) it must NOT exempt a sentence that also asserts an experience or
// capability claim: aspirational language can otherwise be used to smuggle
// in an unearned capability claim later in the same sentence (see the
// module header comment). V3 (§56): the growth-verb pattern below now
// excludes "further VERB my ..." specifically (negative lookbehind) — that
// exact construction is handled by IMPLIED_EXISTING_SKILL_PATTERNS above
// instead, at the stricter bar; plain "develop my skills in X" (no
// "further") and "develop further experience with X" (further modifying
// the NOUN, not the verb) are unaffected and remain safely aspirational.
const ASPIRATIONAL_OVERRIDE_PATTERNS: readonly RegExp[] = [
  // Keep the strength adjective inside the stated learning goal. A standalone
  // "strong understanding" still requires evidence of experience.
  /\b(?:eager|keen|excited|hoping|looking)\s+to\s+(?:develop|build)\s+a\s+strong\s+understanding\b/i,
  /\b(interested in|keen to|eager to|excited to|hope to|hoping to|looking to|aim to|would love to|would welcome the opportunity to|look forward to)\b/i,
  // "proficiency" added in §57 — "expanding my proficiency in X" is the
  // same genuine growth-language shape as "developing my skills in X",
  // just a different noun; must stay exempt on its own (see the real
  // production sentence this section traces, where it was the OTHER half —
  // "experience ... is limited" above — that made the claim unsupported,
  // not this clause).
  /\b(?<!further\s)(develop|expand|build|grow|strengthen|deepen)(ing)?\s+(my\s+)?(knowledge|skills?|experience|understanding|proficiency)\b/i,
  /\bnew to\b/i,
  /\bstill learning\b/i,
];

// "Hard" override — explicit negation/disclaimer framing always wins,
// regardless of anything else in the sentence: disclaiming a technology is
// inherently honest no matter what else is said.
const NEGATION_OVERRIDE_PATTERNS: readonly RegExp[] = [
  /\b(haven'?t|hasn'?t|have not|has not|don'?t have|do not have|without|lack(ing)?)\b/i,
];

function splitIntoSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Whole-word/whole-phrase containment — "git" must not match inside
 *  "digit" or "legitimate", "sql" must not match inside "sequel", etc. */
function containsWholePhrase(haystack: string, phrase: string): boolean {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, 'i').test(haystack);
}

/** All start indices of `phrase` in `text` as a whole word/phrase — same
 *  boundary rule as containsWholePhrase, but position-aware (global scan). */
function findWholePhraseIndices(text: string, phrase: string): number[] {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`(^|[^a-z0-9])(${escaped})($|[^a-z0-9])`, 'gi');
  const indices: number[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    indices.push(match.index + match[1]!.length);
    // The boundary chars around the phrase are shared with any adjacent
    // match — step back so an immediately-following occurrence isn't missed.
    regex.lastIndex = match.index + match[1]!.length + match[2]!.length;
  }
  return indices;
}

interface PatternMatch {
  index: number;
  length: number;
}

/** Every match of any of `patterns` within `text`, with position and length. */
function findAllPatternMatches(patterns: readonly RegExp[], text: string): PatternMatch[] {
  const matches: PatternMatch[] = [];
  for (const pattern of patterns) {
    const global = new RegExp(
      pattern.source,
      pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`,
    );
    let match: RegExpExecArray | null;
    while ((match = global.exec(text)) !== null) {
      matches.push({ index: match.index, length: match[0].length });
      if (match[0].length === 0) global.lastIndex++; // guard against a zero-width match looping forever
    }
  }
  return matches;
}

type ClaimTier = 'experience' | 'knowledge' | 'aspirational' | 'negation';

function isExemptTier(tier: ClaimTier): boolean {
  return tier === 'aspirational' || tier === 'negation';
}

interface ClaimSpan {
  index: number;
  length: number;
  tier: ClaimTier;
}

/** Clause-boundary start offsets, approximated by splitting on commas and
 *  semicolons — deliberately simple (not a real parser), used only to bound
 *  how far negation's shielding effect (see below) can reach. */
function clauseBoundaries(sentence: string): number[] {
  const starts = [0];
  const regex = /[,;]\s*/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(sentence)) !== null) starts.push(match.index + match[0].length);
  return starts;
}

function clauseIndexOf(position: number, boundaries: readonly number[]): number {
  let clause = 0;
  for (let i = 0; i < boundaries.length; i++) {
    if (position >= boundaries[i]!) clause = i;
  }
  return clause;
}

/**
 * Finds every claim-pattern match in `sentence` (V2.1.1) — every EXPERIENCE,
 * CAPABILITY, KNOWLEDGE, ASPIRATIONAL, and NEGATION pattern occurrence, each
 * tagged with its tier and *position*. Positions are what let
 * `resolveGoverningTier` associate a specific checked-term occurrence with
 * the claim phrase that actually governs it, instead of letting one
 * claim-pattern match anywhere in the sentence apply to every term in it.
 *
 * Two bounded refinements on top of the raw matches:
 *  1. A KNOWLEDGE/EXPERIENCE match nested INSIDE an ASPIRATIONAL/NEGATION
 *     match's own matched text is dropped, not treated as a second,
 *     independent claim — e.g. "develop my knowledge" (aspirational) and
 *     "knowledge of" (knowledge) both match on the shared word "knowledge"
 *     in "develop my knowledge of Kubernetes," but there is only one claim
 *     here (aspirational growth language), not two.
 *  2. An EXPERIENCE/CAPABILITY match in the SAME clause (comma/semicolon-
 *     delimited) as a NEGATION match is treated as negated too — "haven't
 *     directly built X" must not let "built" survive as its own,
 *     ungoverned experience claim just because it is a few words away from
 *     "haven't." This never reaches into a later, independent clause
 *     ("..., but I have experience with Y" is unaffected).
 */
/** True when two spans' text ranges share any character position. */
function spansOverlap(
  a: { index: number; length: number },
  b: { index: number; length: number },
): boolean {
  return a.index < b.index + b.length && b.index < a.index + a.length;
}

function findClaimSpans(sentence: string): ClaimSpan[] {
  const rawSpans: ClaimSpan[] = [];
  const collect = (patterns: readonly RegExp[], tier: ClaimTier) => {
    for (const { index, length } of findAllPatternMatches(patterns, sentence)) {
      rawSpans.push({ index, length, tier });
    }
  };

  collect(NEGATION_OVERRIDE_PATTERNS, 'negation');
  collect(ASPIRATIONAL_OVERRIDE_PATTERNS, 'aspirational');
  collect(EXPERIENCE_CLAIM_PATTERNS, 'experience');
  collect(CAPABILITY_CLAIM_PATTERNS, 'experience');
  collect(IMPLIED_EXISTING_SKILL_PATTERNS, 'experience');
  collect(KNOWLEDGE_CLAIM_PATTERNS, 'knowledge');

  // V7 (RABBIT_NOTEBOOK.md §59): general precedence fix — a weaker
  // OVERLAPPING claim span must never govern territory a stronger claim
  // pattern also covers. Production example: "I have a STRONG UNDERSTANDING
  // of Java, C++, and Python" (bare skills-list evidence only, no
  // experienceText). The strict EXPERIENCE pattern `strong ... understanding`
  // matches "strong ... understanding" (index at "strong"); the separate,
  // looser KNOWLEDGE pattern `understanding of` ALSO matches, starting at
  // "understanding" — a position INSIDE the experience span's own range,
  // since "understanding" is the shared word both patterns anchor on. Before
  // this fix, resolveGoverningTier()'s "nearest PRECEDING span wins" rule
  // (itself a deliberate, still-needed fix — see this function's own header
  // comment on whole-sentence over-classification) picked the KNOWLEDGE span
  // simply because it starts later/closer to the named terms, silently
  // downgrading an experience-tier claim to knowledge-tier and letting a
  // bare skills-list entry wrongly ground it. This is a narrower, targeted
  // fix scoped to genuine text OVERLAP only (not mere proximity) — two
  // spans covering physically overlapping text are, by construction, two
  // readings of the SAME underlying claim, so the strictest applicable tier
  // must win. Two spans that merely sit near each other but cover disjoint
  // text (e.g. a separate, genuinely independent knowledge-only mention
  // elsewhere in the sentence) are NOT affected — that case is exactly what
  // "nearest preceding" still correctly handles unchanged.
  const nonExemptSpans = rawSpans.filter((s) => !isExemptTier(s.tier));
  const strongSpans = nonExemptSpans.filter((s) => s.tier === 'experience');
  const withoutOverriddenKnowledge = rawSpans.filter((span) => {
    if (span.tier !== 'knowledge') return true;
    return !strongSpans.some((strong) => spansOverlap(span, strong));
  });

  const exemptSpans = withoutOverriddenKnowledge.filter((s) => isExemptTier(s.tier));
  const withoutNestedMatches = withoutOverriddenKnowledge.filter((span) => {
    if (isExemptTier(span.tier)) return true;
    return !exemptSpans.some((e) => span.index >= e.index && span.index < e.index + e.length);
  });

  const boundaries = clauseBoundaries(sentence);
  const negatedClauses = new Set(
    withoutNestedMatches
      .filter((s) => s.tier === 'negation')
      .map((s) => clauseIndexOf(s.index, boundaries)),
  );

  return withoutNestedMatches.map((span) =>
    (span.tier === 'experience' || span.tier === 'knowledge') &&
    negatedClauses.has(clauseIndexOf(span.index, boundaries))
      ? { ...span, tier: 'negation' }
      : span,
  );
}

/**
 * Resolves which claim tier governs a specific term occurrence at
 * `termIndex` — the *nearest* claim-pattern span, preferring one that
 * precedes the term (natural English word order: "familiarity with
 * Python," "can implement authentication" — the governing phrase comes
 * before its object) and falling back to the nearest one that follows only
 * if none precedes it. Returns undefined if no claim pattern exists
 * anywhere in the sentence (an unclaimed, bare mention — left unflagged, as
 * before).
 */
function resolveGoverningTier(
  termIndex: number,
  spans: readonly ClaimSpan[],
): ClaimTier | undefined {
  let nearestPreceding: ClaimSpan | undefined;
  let nearestFollowing: ClaimSpan | undefined;

  for (const span of spans) {
    if (span.index <= termIndex) {
      if (!nearestPreceding || span.index > nearestPreceding.index) nearestPreceding = span;
    } else if (!nearestFollowing || span.index < nearestFollowing.index) {
      nearestFollowing = span;
    }
  }

  return (nearestPreceding ?? nearestFollowing)?.tier;
}

/**
 * Returns a human-readable description of each unsupported possession claim
 * found in `letterText`, checked against `evidence` — the candidate's CV
 * split into experience vs skills-only tiers (see cv-evidence.util.ts). An
 * empty array means no violation was found.
 *
 * V3 (RABBIT_NOTEBOOK.md §55): `jobDescription`, when supplied, is used
 * ONLY to derive additional terms to CHECK for (via
 * `extractJobDescriptionTerms`) — never as evidence that the candidate
 * possesses anything (that would defeat the entire point of this guard).
 * See the module header's V3 comment for the full rationale.
 *
 * V2.1.1: each checked-term OCCURRENCE is graded against the claim pattern
 * that actually governs *it* (by nearest position — see
 * resolveGoverningTier), not by whichever claim pattern happens to appear
 * anywhere in the same sentence. Production QA found the prior whole-sentence
 * classification treated an entire sentence as one experience-strength claim
 * the moment ANY part of it matched an experience/capability pattern — e.g.
 * "...provides a strong foundation for tackling the responsibilities of this
 * role" — which wrongly promoted unrelated, genuinely skills-only mentions
 * earlier in the same sentence ("my familiarity with Python, Java...") into
 * a requirement for work-history evidence, rejecting valid letters until all
 * retries were exhausted.
 *
 * Reliability fix (see the module report): a SOFT_SKILL_TERMS entry never
 * held to the strict experienceText-only bar even when its governing claim
 * pattern is nominally 'experience' tier. Unlike a technology — which has a
 * meaningful "used it on the job" vs. "merely listed" distinction — a soft
 * skill has no equivalent clean split; requiring one to be found in
 * experienceText specifically (and not, say, a structured CV's own skills
 * entry naming that trait) was an unintentionally stricter bar than hard
 * technologies get for a genuinely modest, honestly-hedged claim. Hard
 * technologies/concepts keep their existing tier bars completely unchanged
 * — including the deliberate skills-list-only capability-claim strictness
 * (see the "day one" test in possession-claim-guard.util.spec.ts).
 */
/**
 * Lists every checked term (the permanent list plus whatever
 * `extractJobDescriptionTerms` finds in this specific job description) that
 * appears NOWHERE in `evidence` at all — neither tier (RABBIT_NOTEBOOK.md
 * §57). Used PROACTIVELY, before the model ever generates a first draft, to
 * tell it upfront exactly what it must not claim — reducing how often the
 * REACTIVE repair-retry loop (buildRepairInstruction, triggered only after
 * an actual rejection) is even needed, without changing what
 * `findUnsupportedPossessionClaims` itself accepts or rejects. Deliberately
 * the same loose, tier-agnostic "found in fullEvidenceText at all" check
 * `findUnsupportedPossessionClaims` uses for its most permissive
 * (knowledge-tier) bar — a term absent even from that loose check is
 * absent under every stricter bar too, so this can never under-warn.
 */
export function computeUnestablishedJdTerms(
  jobDescription: string,
  evidence: CvEvidence,
): string[] {
  const fullEvidenceText = `${evidence.experienceText}\n${evidence.skillsOnlyTerms.join(', ')}`;
  const checkedTerms = [
    ...new Set([...ALL_CHECKED_TERMS, ...extractJobDescriptionTerms(jobDescription)]),
  ];
  return checkedTerms.filter(
    // Restricted to terms the job description actually names — the static
    // list alone (soft skills, every known framework, ...) would otherwise
    // flood this with technologies this specific job never asked for,
    // making the guidance noisy rather than targeted.
    (term) =>
      containsWholePhrase(jobDescription, term) && !containsWholePhrase(fullEvidenceText, term),
  );
}

export function findUnsupportedPossessionClaims(
  letterText: string,
  evidence: CvEvidence,
  jobDescription?: string,
): string[] {
  const violations: string[] = [];
  const fullEvidenceText = `${evidence.experienceText}\n${evidence.skillsOnlyTerms.join(', ')}`;
  const checkedTerms = jobDescription
    ? [...new Set([...ALL_CHECKED_TERMS, ...extractJobDescriptionTerms(jobDescription)])]
    : ALL_CHECKED_TERMS;

  for (const sentence of splitIntoSentences(letterText)) {
    const spans = findClaimSpans(sentence);
    if (spans.length === 0) continue; // no claim pattern anywhere — nothing to check

    for (const term of checkedTerms) {
      for (const termIndex of findWholePhraseIndices(sentence, term)) {
        const tier = resolveGoverningTier(termIndex, spans);
        if (tier === undefined || isExemptTier(tier)) continue;

        const isSoftSkill = (SOFT_SKILL_TERMS as readonly string[]).includes(term);
        const requiredEvidence =
          tier === 'experience' && !isSoftSkill ? evidence.experienceText : fullEvidenceText;
        if (!containsWholePhrase(requiredEvidence, term)) {
          violations.push(`"${term}" in: "${sentence}"`);
        }
      }
    }
  }

  return violations;
}
