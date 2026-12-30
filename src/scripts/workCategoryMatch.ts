/** One line of the file: a VA at a client. Both are typed by hand. */
export interface PlanRow {
  va: string;
  client: string;
  roleType: string;
  extra: string[];
}

export interface Plan {
  shared: string[];
  roleTypes: { name: string; categories: string[] }[];
  assignments: PlanRow[];
}

/** An open assignment in the CRM. */
export interface Target {
  id: string;
  va: string;
  client: string;
  contacts: string[];
}

const words = (text: string): string[] =>
  text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** Letters to change, add or drop to get from one word to the other. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(
        row[j] + 1,
        next[j - 1] + 1,
        row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    row = next;
  }
  return row[b.length];
}

/**
 * The same person: same first name, and the same last name give or take one
 * letter ("Manalata" and "Manalanta"). Middle names are often left out.
 */
export function isSamePerson(a: string, b: string): boolean {
  const [x, y] = [words(a), words(b)];
  if (x.length < 2 || y.length < 2 || x[0] !== y[0]) return false;
  return distance(x[x.length - 1], y[y.length - 1]) <= 1;
}

/** Words that say nothing about which client it is. */
const COMMON = new Set(
  'a and ankle care center clinic dr entities foot for group health inc llc md medical of pa pllc podiatric podiatry the'.split(' ')
);
const telling = (text: string) => words(text).filter(w => !COMMON.has(w));

/** How many telling words a typed client shares with one in the CRM. */
const clientScore = (typed: string, target: Target): number => {
  const known = new Set(telling([target.client, ...target.contacts].join(' ')));
  return new Set(telling(typed).filter(w => known.has(w))).size;
};

/**
 * Finds the assignment of each row. The VA's name decides; the client is only
 * needed when the VA has several rows or assignments. Never guesses.
 */
export function matchAssignments(
  rows: PlanRow[],
  targets: Target[]
): {
  matched: { row: PlanRow; target: Target }[];
  unmatched: (PlanRow & { reason: string })[];
  leftOver: Target[];
} {
  const matched: { row: PlanRow; target: Target }[] = [];
  const unmatched: (PlanRow & { reason: string })[] = [];

  for (const row of rows) {
    const theirs = targets.filter(t => isSamePerson(row.va, t.va));
    const theirRows = rows.filter(r => isSamePerson(row.va, r.va));
    if (theirs.length === 0) {
      unmatched.push({ ...row, reason: 'no open assignment for this VA' });
      continue;
    }
    if (theirs.length === 1 && theirRows.length === 1) {
      matched.push({ row, target: theirs[0] });
      continue;
    }
    const scored = theirs
      .map(target => ({ target, score: clientScore(row.client, target) }))
      .sort((a, b) => b.score - a.score);
    const [best, second] = scored;
    if (best.score === 0 || best.score === second?.score) {
      unmatched.push({ ...row, reason: 'client not recognized for this VA' });
      continue;
    }
    matched.push({ row, target: best.target });
  }

  // Two rows on one assignment: neither can be trusted.
  const times = (id: string) => matched.filter(m => m.target.id === id).length;
  const sure = matched.filter(m => times(m.target.id) === 1);
  for (const { row, target } of matched)
    if (times(target.id) > 1)
      unmatched.push({ ...row, reason: 'another line has the same assignment' });

  const used = new Set(sure.map(m => m.target.id));
  return {
    matched: sure,
    unmatched,
    leftOver: targets.filter(t => !used.has(t.id)),
  };
}
