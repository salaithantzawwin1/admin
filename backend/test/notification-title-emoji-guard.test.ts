/**
 * Notification headings are plain text.
 *
 * The bell list renders `title` verbatim and the Telegram mirror copies it, so
 * a leading 🛣️/⏰/⌛/📢 only repeats what the type and body already say. The
 * prefixes were removed from every writer and from the rows already stored
 * (migration 20261202120000_strip_notification_title_emoji); this guard keeps
 * them from creeping back in.
 *
 * It parses src with the TypeScript compiler instead of grepping, so a comment
 * that merely mentions "⏰ …" cannot trip it, and a multi-line conditional
 * heading is read whole. Only values that land in notifications.title count:
 *   - `title:` inside notify() / notifyMany() arguments, and inside
 *     prisma.notification.create() / createMany() payloads;
 *   - every `const title = …` / `let title = …`, because several call sites
 *     build the heading first and pass the variable on.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/notification-title-emoji-guard.test.ts
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ts = require('typescript');

const BACKEND = path.join(__dirname, '..');
const SRC = path.join(BACKEND, 'src');
/** The prefixes this guard exists for (🛣 matches 🛣️ with the variation selector too). */
const BANNED = ['🛣', '⏰', '⌛', '📢'];

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e: unknown) {
    failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
  }
}

type Heading = { file: string; line: number; text: string };

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [full] : [];
  });
}

function objectArg(call: ts.CallExpression, index: number): ts.ObjectLiteralExpression | null {
  const arg = call.arguments[index];
  return arg && ts.isObjectLiteralExpression(arg) ? arg : null;
}

function propertyOf(obj: ts.ObjectLiteralExpression, name: string): ts.Expression | null {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && prop.name && (prop.name as { text?: string }).text === name) {
      return prop.initializer;
    }
  }
  return null;
}

/** `title` values of notify()/notifyMany()/prisma.notification.create|createMany(). */
function headingValues(sf: ts.SourceFile): ts.Expression[] {
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isIdentifier(callee)
          ? callee.text
          : '';
      const chain = callee.getText(sf);
      if (name === 'notify' || name === 'notifyMany') {
        const payload = objectArg(node, name === 'notifyMany' ? 1 : 0);
        const title = payload && propertyOf(payload, 'title');
        if (title) found.push(title);
      } else if (name === 'create' && /notification\.create$/.test(chain)) {
        const payload = objectArg(node, 0);
        const data = payload && propertyOf(payload, 'data');
        const title = data && ts.isObjectLiteralExpression(data) ? propertyOf(data, 'title') : null;
        if (title) found.push(title);
      } else if (name === 'createMany' && /notification\.createMany$/.test(chain)) {
        const payload = objectArg(node, 0);
        const data = payload && propertyOf(payload, 'data');
        if (data && ts.isArrayLiteralExpression(data)) {
          for (const element of data.elements) {
            const title = ts.isObjectLiteralExpression(element) ? propertyOf(element, 'title') : null;
            if (title) found.push(title);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** `const title = …` / `let title = …` — the heading a call site passes on. */
function titleVariables(sf: ts.SourceFile): ts.Expression[] {
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'title' &&
      node.initializer
    ) {
      found.push(node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function collectHeadings(): Heading[] {
  const headings: Heading[] = [];
  for (const file of sourceFiles(SRC)) {
    const source = fs.readFileSync(file, 'utf8');
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    for (const expression of [...headingValues(sf), ...titleVariables(sf)]) {
      headings.push({
        file,
        line: sf.getLineAndCharacterOfPosition(expression.getStart(sf)).line + 1,
        text: expression.getText(sf),
      });
    }
  }
  return headings;
}

const hasBannedEmoji = (text: string) => BANNED.some((emoji) => text.includes(emoji));
const headings = collectHeadings();

test('the emoji check flags what it is meant to flag', () => {
  assert.strictEqual(hasBannedEmoji('⏰ Window ended — CAR-202611-0050'), true);
  assert.strictEqual(hasBannedEmoji('🛣️ Odometer missing — CAR-202611-0033'), true);
  assert.strictEqual(hasBannedEmoji('⌛ Closed unserved — CAR-202611-0050'), true);
  assert.strictEqual(hasBannedEmoji('📢 Notice'), true);
  assert.strictEqual(hasBannedEmoji('Window ended — CAR-202611-0050'), false);
});

test('the scan actually reaches the notification writers', () => {
  assert.ok(
    headings.length >= 30,
    `${headings.length} heading(s) found — the scan is not reaching notify()/const title, so a pass would be meaningless`,
  );
  const modules = new Set(headings.map((h) => path.basename(path.dirname(h.file))));
  for (const module of ['meeting-rooms', 'announcements', 'cars']) {
    assert.ok(modules.has(module), `no notification heading scanned in ${module}/`);
  }
});

test('no notification heading carries 🛣️, ⏰, ⌛ or 📢', () => {
  const violations = headings.filter((h) => hasBannedEmoji(h.text));
  assert.deepStrictEqual(
    violations.map((v) => `${path.relative(BACKEND, v.file)}:${v.line}  ${v.text}`),
    [],
    'notification titles must be plain text — move the emoji into the Telegram card/message instead',
  );
});

const summary = failures.length ? `\nFAILED (${failures.length}): ${failures.join(' | ')}` : `\n${passed} passed, 0 failed`;
console.log(summary);
process.exitCode = failures.length ? 1 : 0;
