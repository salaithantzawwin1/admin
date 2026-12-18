/**
 * Migration identifier-case guard.
 *
 * PostgreSQL folds every UNQUOTED identifier to lowercase. Prisma names columns
 * in camelCase ("createdAt", "meetingRoomRequestId") and quotes them, so a
 * migration that writes a camelCase column/table name without double quotes
 * creates `createdat` in the database while Prisma keeps asking for
 * `"createdAt"` — every query on that model fails at runtime
 * (meeting_participants, 2026-12-18).
 *
 * This suite scans every prisma/migrations/<dir>/migration.sql and fails on any
 * unquoted identifier that mixes upper and lower case, unless it is a known
 * SQL keyword/type/function. Double-quoted identifiers, single-quoted strings
 * (incl. E'...'), dollar-quoted bodies and SQL comments are ignored.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/migration-identifier-case.test.ts
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e: unknown) {
    failures.push(`${name}: ${e instanceof Error ? e.stack : e}`);
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack : e}`);
  }
}

/** SQL keywords / built-in types / functions that may legitimately be mixed case. */
const MIXED_CASE_SQL = new Set<string>([
  // geospatial / misc types if ever written in title case
  'TimeStamp', 'TimeStampTZ', 'CurrentTimestamp', 'CurrentDate', 'CurrentTime',
  // type names (normally uppercase, tolerated in title case)
  'Uuid', 'Text', 'Varchar', 'Integer', 'BigInt', 'SmallInt', 'Boolean', 'Json', 'JsonB', 'Numeric', 'Decimal', 'Double', 'Real', 'Date', 'Time', 'Serial',
]);

interface Tok {
  word: string;
  line: number;
  quoted: boolean;
}

/** Split SQL into tokens; quotes/strings/comments are tracked so their content is skipped. */
function tokenize(sql: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let line = 1;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (c === '\n') { line++; i++; continue; }
    if (c === '-' && sql[i + 1] === '-') {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) {
        if (sql[i] === '\n') line++;
        i++;
      }
      i += 2;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let word = '';
      while (j < n) {
        if (sql[j] === '"') {
          if (sql[j + 1] === '"') { word += '"'; j += 2; continue; }
          break;
        }
        if (sql[j] === '\n') line++;
        word += sql[j];
        j++;
      }
      out.push({ word, line, quoted: true });
      i = j + 1;
      continue;
    }
    if (c === "'" || ((c === 'E' || c === 'e') && sql[i + 1] === "'")) {
      let j = c === "'" ? i + 1 : i + 2;
      while (j < n) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") { j += 2; continue; }
          break;
        }
        if (sql[j] === '\\' && j + 1 < n) { j += 2; continue; }
        if (sql[j] === '\n') line++;
        j++;
      }
      i = j + 1;
      continue;
    }
    if (c === '$') {
      const m = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end === -1) { i += tag.length; continue; }
        for (let k = i; k < end; k++) if (sql[k] === '\n') line++;
        i = end + tag.length;
        continue;
      }
    }
    const w = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i));
    if (w) {
      out.push({ word: w[0], line, quoted: false });
      i += w[0].length;
      continue;
    }
    i++;
  }
  return out;
}

function unquotedMixedCase(sql: string): Array<{ word: string; line: number }> {
  const hits: Array<{ word: string; line: number }> = [];
  for (const t of tokenize(sql)) {
    if (t.quoted) continue;
    if (!/[A-Z]/.test(t.word) || !/[a-z]/.test(t.word)) continue;
    if (MIXED_CASE_SQL.has(t.word)) continue;
    hits.push({ word: t.word, line: t.line });
  }
  return hits;
}

const MIGRATIONS_DIR = path.join(__dirname, '..', 'prisma', 'migrations');

test('the scanner catches the original bug (unquoted camelCase column names)', () => {
  const bad = `CREATE TABLE meeting_participants (\n  id UUID NOT NULL,\n  meetingRoomRequestId UUID NOT NULL,\n  userId UUID NOT NULL,\n  createdAt TIMESTAMP(3)\n);`;
  const hits = unquotedMixedCase(bad);
  assert.deepStrictEqual(hits.map((h) => h.word), ['meetingRoomRequestId', 'userId', 'createdAt']);
});

test('the scanner ignores quoted identifiers, strings, comments and SQL keywords', () => {
  const good = `-- comment with camelCaseWord\nCREATE TABLE t (\n  "meetingRoomRequestId" UUID NOT NULL,\n  note TEXT DEFAULT 'mixedCaseValue',\n  "createdAt" TIMESTAMP(3)\n);\nALTER TABLE t ADD COLUMN IF NOT EXISTS "driverRequired" BOOLEAN;\nCREATE UNIQUE INDEX t_a_b_key ON t ("meetingRoomRequestId", "userId");`;
  assert.deepStrictEqual(unquotedMixedCase(good), []);
});

test('every migration file uses only quoted or lowercase identifiers', () => {
  const dirs = fs.readdirSync(MIGRATIONS_DIR).filter((d: string) =>
    fs.existsSync(path.join(MIGRATIONS_DIR, d, 'migration.sql')),
  );
  assert.ok(dirs.length > 0, 'no migration.sql files found');
  const bad: string[] = [];
  for (const dir of dirs) {
    const file = path.join(MIGRATIONS_DIR, dir, 'migration.sql');
    const sql = fs.readFileSync(file, 'utf8');
    for (const hit of unquotedMixedCase(sql)) {
      bad.push(`${dir}/migration.sql:${hit.line}: unquoted "${hit.word}" (PostgreSQL folds it to "${hit.word.toLowerCase()}") — put it in double quotes`);
    }
  }
  assert.strictEqual(bad.length, 0, `unquoted camelCase identifier(s) found:\n  ${bad.join('\n  ')}`);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
