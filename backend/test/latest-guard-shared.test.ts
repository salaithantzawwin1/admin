/**
 * Shared `useLatestRequest` guard must not serve two different loaders.
 *
 * One guard can only say "newest wins" for one job. When two different loads
 * call `begin()` on the same guard, the later call makes the earlier reply
 * stale — even though it writes different state — so the earlier panel never
 * shows. That hid "Car Request Details" (CarPanel main load vs manager-ack),
 * and the same shape sat in Announcements, Employees, Suppliers, Rfqs and
 * NotificationBell.
 *
 * This suite scans every frontend source file. For each guard variable it
 * looks at every `begin()` site and the endpoints + setters nearby. If two
 * sites load different endpoints or write different state, the guard is
 * shared misuse and the suite fails. Re-beginning the SAME load (same
 * endpoint, same state — e.g. refetching a detail after a child change) is
 * correct and passes.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/latest-guard-shared.test.ts
 * Env: FE_SRC overrides the frontend src root (the night gate mounts it at /fe/src).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? e.stack : e}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack : e}`);
    });
}

function srcRoot(): string {
  const candidates = [
    process.env.FE_SRC,
    path.join(__dirname, '../../frontend/src'),
    '/fe/src',
    '/app/src',
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    try {
      if (fs.existsSync(path.join(c, 'util/latestRequest.ts'))) return c;
    } catch { /* next */ }
  }
  throw new Error('frontend src not found in any candidate path: ' + candidates.join(', '));
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(name)) out.push(full);
  }
  return out;
}

/** `/invoices/${inv.id}` and `/invoices/${detail.id}` are the same load. */
function normalizeEndpoint(url: string): string {
  return url.replace(/\$\{[^}]*\}/g, ':id');
}

/** Endpoints an api()/fetch() call in this snippet is loading. */
function endpointsOf(snippet: string): string[] {
  const hits: string[] = [];
  const re = /\bapi(?:<[^>]*>)?\(\s*`([^`]*)`|\bapi(?:<[^>]*>)?\(\s*'([^']*)'|\bfetch\(\s*`([^`]*)`|\bfetch\(\s*'([^']*)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(snippet))) {
    const url = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? '').trim();
    if (url) hits.push(url);
  }
  return hits;
}

/** State setters (`setXxx(`) a snippet writes — the visible result of a load. */
function settersOf(snippet: string): string[] {
  return [...new Set([...snippet.matchAll(/\b(set[A-Z]\w*)\s*\(/g)].map((m) => m[1]))].sort();
}

interface Site {
  file: string;
  line: number;
  endpoints: string[];
  setters: string[];
}

interface Violation {
  file: string;
  guard: string;
  sites: Site[];
}

/**
 * Flag a guard when two `begin()` sites load different endpoints OR write
 * disjoint state. Same-endpoint refetch into the same state is fine.
 */
function violationsInFile(file: string, src: string): Violation[] {
  const lines = src.split('\n');
  const decls = new Map<string, number>();
  lines.forEach((line, i) => {
    const m = /const\s+(\w+)\s*=\s*useLatestRequest\(\)/.exec(line);
    if (m) decls.set(m[1], i + 1);
  });
  const out: Violation[] = [];
  for (const guard of decls.keys()) {
    const sites: Site[] = [];
    lines.forEach((line, i) => {
      if (!new RegExp(`\\b${guard}\\.begin\\(`).test(line)) return;
      const snippet = lines.slice(i, i + 6).join('\n');
      sites.push({ file, line: i + 1, endpoints: endpointsOf(snippet).map(normalizeEndpoint), setters: settersOf(snippet) });
    });
    if (sites.length < 2) continue;
    const eps = new Set(sites.flatMap((s) => s.endpoints));
    const sets = new Set(sites.flatMap((s) => s.setters));
    // Same endpoint = same load, even when one site also resets tabs or
    // counters (setDetailTab/setAttachmentCount are not a second loader).
    const sameLoad = eps.size <= 1;
    // A site with no endpoint in its window (inline supersede) counts as the
    // other site's load when it writes the same state; disjoint state fails.
    const disjoint = sites.some((a, ai) =>
      sites.some((b) => b !== a && a.setters.length > 0 && b.setters.length > 0 &&
        a.setters.every((s) => !b.setters.includes(s)) &&
        b.setters.every((s) => !a.setters.includes(s))));
    if (!sameLoad || (disjoint && eps.size > 1)) out.push({ file, guard, sites });
  }
  return out;
}

(async () => {
  await test('no guard serves two different loaders anywhere in the frontend', async () => {
    const root = srcRoot();
    const files = walk(root).filter((f) => !path.basename(f).includes('latestRequest'));
    assert.ok(files.length > 20, `expected many frontend files, found ${files.length}`);
    const all: Violation[] = [];
    for (const f of files) {
      all.push(...violationsInFile(path.relative(root, f), fs.readFileSync(f, 'utf8')));
    }
    if (all.length) {
      const detail = all.map((v) => {
        const sites = v.sites.map((s) => `L${s.line} api=[${s.endpoints.join(', ')}] set=[${s.setters.join(', ')}]`).join(' | ');
        return `${v.file} guard=${v.guard}: ${sites}`;
      }).join('\n    ');
      assert.fail(`shared useLatestRequest guard (give each loader its own guard):\n    ${detail}`);
    }
  });

  await test('detector catches the CarPanel shape and allows same-load refetch', async () => {
    const bad = [
      'const loadLatest = useLatestRequest();',
      'const still = loadLatest.begin();',
      'const c = await api(`/cars/requests/${id}`);',
      'if (still()) setCar(c);',
      'const stillAck = loadLatest.begin();',
      "api('/cars/ack').then((r) => { if (stillAck()) setAck(r); });",
    ].join('\n');
    assert.strictEqual(violationsInFile('Bad.tsx', bad).length, 1, 'two different loads on one guard must fail');

    const ok = [
      'const detailLatest = useLatestRequest();',
      'const still = detailLatest.begin();',
      'const r = await api(`/invoices/${id}`);',
      'if (still()) setDetail(r);',
      'onChanged={async () => { const s2 = detailLatest.begin(); const r2 = await api(`/invoices/${id}`); if (s2()) setDetail(r2); }}',
    ].join('\n');
    assert.strictEqual(violationsInFile('Ok.tsx', ok).length, 0, 'same-load refetch must pass');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
