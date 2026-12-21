/** Conservative English evidence matching. Silence never establishes either polarity. */
type Status = 'held' | 'absent' | 'pending' | 'expired' | 'unknown';
type Fact = { kind: string; subject: string; status: Status };
const clean = (s: string) =>
  s
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/\bi'm\b/g, 'i am')
    .replace(/\bi've\b/g, 'i have')
    .replace(/\b(do|does|did|have|has|is)n't\b/g, '$1 not')
    .replace(/\blicen[cs]e\b/g, 'license')
    .replace(/\bcertificate\b/g, 'certification')
    .replace(/[^\p{L}\p{N}+#]+/gu, ' ')
    .trim();
const parts = (s: string) =>
  s
    .split(/[.!?;\n]+|,\s+(?=(?:but|and|yet|although)\s+(?:I|my)\b)/i)
    .map(clean)
    .filter(Boolean);
const noun = /\b(certification|license|diploma|degree|qualification|credential)\b/;
const pending =
  /\b(pending|studying|pursuing|in progress|preparing|seeking|planned|awaiting|candidate for|working towards?|ongoing|expected|enrolled|training for)\b/;
const absent =
  /\b(no|without|lack|lacking|never|not (?:yet )?(?:have|hold|possess|earned|obtained|certified|licensed|awarded|completed|graduated))\b/;
const possess =
  /\b(?:i (?:currently |already )?(?:hold|have|possess|earned|obtained|completed|received|was awarded)|my|i am (?:certified|licensed))\b/;

function status(line: string): Status {
  if (/\b(expired|lapsed|revoked)\b/.test(line)) return 'expired';
  if (pending.test(line)) return 'pending';
  if (absent.test(line)) return 'absent';
  if (
    /\b(required|requirement|preferred|interested|intend|hope|want|goal|wish|would|plan|not)\b/.test(
      line,
    )
  )
    return 'unknown';
  return 'held';
}

// Normalise both "certificate in project management" and "project management certification".
// Retain the subject: an unrelated award cannot establish a requested one.
function fact(line: string): Fact | undefined {
  const m = noun.exec(line);
  const adjective = /\b(certified|licensed) in (.+)$/.exec(line);
  if (!m && !adjective) return undefined;
  const kind = m?.[0] ?? (adjective?.[1] === 'licensed' ? 'license' : 'certification');
  const before = m ? line.slice(0, m.index).trim() : '';
  const after = m ? line.slice(m.index + kind.length).trim() : '';
  const suffix = adjective?.[2] ?? /^(?:in|for) (.+)$/.exec(after)?.[1];
  const subject = suffix
    ? suffix
        .split(
          /\b(?:from|at|by|issued|awarded|completed|since|and|with|in|is|pending|expired|\d{4})\b/,
        )[0]!
        .trim()
    : before
        .split(
          /\b(?:my|a|an|the|this|that|your|with|without|hold|have|earned|possess|obtained|no|lack|ongoing|confirmed|valid|current|completed|received|awarded|require|requires|required|pending|expired|for|and|in)\b/,
        )
        .pop()!
        .trim();
  return { kind, subject, status: status(line) };
}

function evidence(cv: string, claim: Fact): Status {
  if (!claim.subject) {
    if (
      claim.status === 'pending' &&
      parts(cv).some((line) => {
        const entry = fact(line);
        return entry?.kind === claim.kind && entry.status === 'pending';
      })
    )
      return 'pending';
    return 'unknown';
  }
  const states = new Set<Status>();
  const subjects = new Set<string>();
  for (const line of parts(cv.replace(/\|/g, ';'))) {
    const entry = fact(line);
    if (entry?.kind === claim.kind && entry.subject) subjects.add(entry.subject);
    if (entry?.kind === claim.kind && entry.subject === claim.subject) states.add(entry.status);
    // Bachelor and master are degree types, not evidence for unrelated subjects.
    if (
      claim.kind === 'degree' &&
      /\b(?:bachelor|master)\b/.test(line) &&
      (' ' + line + ' ').includes(' in ' + claim.subject + ' ')
    )
      states.add(status(line));
  }
  const pendingEntry = parts(cv).some((line) => {
    const entry = fact(line);
    return entry?.kind === claim.kind && !entry.subject && entry.status === 'pending';
  });
  if (pendingEntry && states.has('held')) return subjects.size === 1 ? 'pending' : 'unknown';
  return states.size === 1 ? [...states][0]! : 'unknown';
}

export function credentialSupported(cv: string, term: string): boolean {
  const target = fact(clean(term));
  return !!target && evidence(cv, target) === 'held';
}

export function qualificationIssues(body: string, cv: string, terms: string[]) {
  const issues = new Set<'grounding' | 'unsupported_denial'>();
  const required = terms.map((t) => fact(clean(t))).filter((f): f is Fact => !!f && !!f.subject);
  let prior: Fact | undefined;
  for (const line of parts(body)) {
    let claim = fact(line);
    const reference = prior ?? (required.length === 1 ? required[0] : undefined);
    const linked =
      /\b(?:i (?:do not |already )?(?:have|hold|possess|lack) it|(?:i|my qualifications|my credentials) (?:fully )?(?:meet|satisfy|fulfil) (?:it|this requirement|the requirement))\b/.test(
        line,
      );
    if (linked && reference) claim = reference;
    if (!claim) {
      prior = undefined;
      continue;
    }
    if (!claim.subject && reference?.kind === claim.kind) claim = reference;
    prior = claim;
    const negative = absent.test(line) && /\b(?:i|my|without)\b/.test(line);
    const personal =
      possess.test(line) ||
      linked ||
      /\bi am (?:currently )?(?:studying|pursuing|working towards?|awaiting)\b/.test(line);
    if (!negative && !personal) continue;
    if (
      /\b(?:would like to|hope to|plan to|intend to|if i|interested in)\b/.test(line) &&
      !negative &&
      !linked
    )
      continue;
    const actual = evidence(cv, claim);
    const asserted = linked && !negative ? 'held' : status(line);
    if (asserted === 'unknown' && !linked) continue;
    if (actual !== asserted) issues.add(asserted === 'absent' ? 'unsupported_denial' : 'grounding');
  }
  return issues;
}

/** Keep the entire object/list. A denial about staff does not extend to budgets or design. */
export function equivalentLimitation(cv: string, clause: string): boolean {
  const canonical = (line: string) =>
    clean(line)
      .replace(/^.*?\b(?:without|rather than|instead of|did not|never|not responsible for)\s+/, '')
      .replace(/\b(supervise|supervised|supervising|supervision of)\b/g, 'supervise')
      .replace(/\b(lead|led|leading)\b/g, 'lead')
      .replace(/\b(design|designed|designing)\b/g, 'design')
      .replace(/\b(manage|managed|managing)\b/g, 'manage')
      .replace(/\b(staff members|employees|personnel)\b/g, 'staff');
  const target = canonical(clause);
  return parts(cv).some(
    (line) =>
      /\b(without|rather than|instead of|did not|never|not responsible for)\b/.test(line) &&
      canonical(line) === target,
  );
}
