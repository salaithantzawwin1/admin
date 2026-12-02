/**
 * The password rule, in one place — the same checks the server enforces in
 * `backend/src/util/password-policy.ts` (min 10, a letter, a number).
 *
 * This used to score variety instead (length, mixed case, digit, symbol), so a
 * 12-character password with mixed case and a symbol but no digit read
 * “Strength: Strong” in green while the Create Employee button stayed grey —
 * the button asked for a digit the meter never mentioned.
 */

/** Minimum length the server accepts (password-policy.ts). */
export const PASSWORD_MIN = 10;
const PASSWORD_MAX = 128;

export interface PasswordChecks {
  /** at least PASSWORD_MIN characters */
  length: boolean;
  /** contains a letter (a–z / A–Z) */
  letter: boolean;
  /** contains a digit (0–9) */
  number: boolean;
  /** does not start or end with a space (the server refuses it) */
  edges: boolean;
  /** not longer than the server's maximum */
  max: boolean;
}

export function passwordChecks(pw: string): PasswordChecks {
  return {
    length: pw.length >= PASSWORD_MIN,
    letter: /[A-Za-z]/.test(pw),
    number: /\d/.test(pw),
    edges: pw.length > 0 && !/^\s|\s$/.test(pw),
    max: pw.length <= PASSWORD_MAX,
  };
}

/** True only when the server would accept this password. */
export function passwordOk(pw: string): boolean {
  const c = passwordChecks(pw);
  return c.length && c.letter && c.number && c.edges && c.max;
}

/**
 * One sentence naming exactly what the password still needs — the same words
 * the form's disabled button is waiting on. Null means nothing is missing.
 */
export function passwordHint(pw: string): string | null {
  if (!pw) return `Password needs at least ${PASSWORD_MIN} characters, a letter and a number`;
  const c = passwordChecks(pw);
  const missing: string[] = [];
  if (!c.length) {
    const more = PASSWORD_MIN - pw.length;
    missing.push(`${more} more character${more === 1 ? '' : 's'}`);
  }
  if (!c.letter) missing.push('a letter');
  if (!c.number) missing.push('a number');
  if (!c.edges) missing.push('no space at either end');
  if (!c.max) missing.push(`at most ${PASSWORD_MAX} characters`);
  return missing.length ? `Password still needs ${missing[0]}` : null;
}

const RULES = [
  { key: 'length', label: `At least ${PASSWORD_MIN} characters` },
  { key: 'letter', label: 'A letter (a–z)' },
  { key: 'number', label: 'A number (0–9)' },
] as const;

/** Rule chips + the one line that says why the form still refuses to save. */
export function PasswordStrength({ value, className = '' }: { value: string; className?: string }) {
  const checks = passwordChecks(value);
  const ok = passwordOk(value);
  const hint = passwordHint(value);

  return (
    <div className={`mt-1.5 ${className}`} aria-live="polite">
      <div className="flex flex-wrap gap-1.5">
        {RULES.map((r) => {
          const pass = checks[r.key];
          return (
            <span
              key={r.key}
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                pass
                  ? 'border-green-200 bg-green-50 text-green-700'
                  : 'border-gray-200 bg-gray-50 text-gray-500'
              }`}
            >
              <span aria-hidden="true">{pass ? '✓' : '•'}</span>
              {r.label}
              {r.key === 'length' && !pass && value.length > 0 && (
                <span className="text-gray-400">
                  ({PASSWORD_MIN - value.length} more)
                </span>
              )}
            </span>
          );
        })}
      </div>
      <div className={`mt-1 text-xs ${ok ? 'text-green-700' : 'text-gray-500'}`}>
        {!value
          ? `Needs at least ${PASSWORD_MIN} characters, a letter and a number.`
          : hint ?? 'Password meets the rule — the form can be saved.'}
      </div>
    </div>
  );
}
