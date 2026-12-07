/**
 * Employee numbers (`EMP-0015`).
 *
 * They are issued by the server, one past the highest existing number, so a
 * fresh employee never has to be told a number by hand — and a hand-typed one
 * is still honoured (the admin may be copying a paper HR record).
 *
 * Pure so the rule can be tested without a database: `EMP-0015` → `EMP-0016`,
 * holes are irrelevant (the highest wins), and the width grows past 9999
 * instead of wrapping to a duplicate.
 */
const EMPLOYEE_NO_RE = /^EMP-(\d+)$/;

/** `16` → `EMP-0016` (at least four digits, more when the number is bigger). */
export function formatEmployeeNo(n: number): string {
  return `EMP-${String(Math.max(1, Math.trunc(n))).padStart(4, '0')}`;
}

/** The next number: highest `EMP-####` + 1 (+ `offset` when a race must retry). */
export function nextEmployeeNo(existing: Iterable<string | null | undefined>, offset = 0): string {
  let max = 0;
  for (const no of existing) {
    const m = EMPLOYEE_NO_RE.exec(String(no ?? '').trim());
    if (!m) continue;
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return formatEmployeeNo(max + 1 + offset);
}
