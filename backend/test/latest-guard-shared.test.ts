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
 * looks at every `begin()` site and the endpoints + setters nearby. A guard
 * fails when:
 *   - two sites load different endpoints, OR
 *   - two sites on the SAME endpoint write disjoint state (no shared setter).
 * Re-beginning the SAME load (same endpoint, overlapping state — e.g.
 * refetching a detail after a child change) is correct and passes.
 * A site with no endpoint and no setter in its window (a bare supersede,
 * e.g. PettyCash cash refresh) cannot be classified and is ignored.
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
 * Flag a guard when two classified `begin()` sites are different loaders:
 * different endpoints, or same endpoint with disjoint state.
 * A site is classified when it names an endpoint or writes state.
 */
function violationsInFile(file: string, src: string): Violation[] {
  const lines = src.split('\n');
  const decls = new Map<string, number>();
  lines.forEach((line, i) => {
    const m = /const\s+(\w+)\s*=\s*useLatestRequest\(\)/.exec(line);
    if (m) decls.set(m[1], i + 1);
  });
  const out: Violation[] = [];
  // One file can hold several components, each with its own guard of the
  // same name. Group begin() sites by the component/function that owns the
  // declaration line, so separate components never mix.
  function ownerOf(lineNo: number): number {
    let owner = 0;
    for (const d of decls.values()) if (d <= lineNo) owner = d;
    return owner;
  }
  for (const guard of decls.keys()) {
    const all: Site[] = [];
    lines.forEach((line, i) => {
      if (!new RegExp(`\\b${guard}\\.begin\\(`).test(line)) return;
      // Window ends at the next begin() of this guard, so one site never
      // borrows the setters of the site below it.
      let end = Math.min(lines.length, i + 10);
      for (let j = i + 1; j < end; j++) {
        if (new RegExp(`\\b${guard}\\.begin\\(`).test(lines[j])) { end = j; break; }
      }
      const snippet = lines.slice(i, end).join('\n');
      const site: Site & { owner: number } = { file, line: i + 1, endpoints: endpointsOf(snippet).map(normalizeEndpoint), setters: settersOf(snippet), owner: ownerOf(i + 1) };
      all.push(site);
    });
    const groups = new Map<number, Site[]>();
    for (const s of all) {
      const g = groups.get(s.owner) ?? [];
      g.push(s);
      groups.set(s.owner, g);
    }
    for (const group of groups.values()) {
    const sites = group.filter((s) => s.endpoints.length > 0 || s.setters.length > 0);
    if (sites.length < 2) continue;
    const eps = new Set(sites.flatMap((s) => s.endpoints));
    const differentEndpoints = eps.size > 1;
    const disjointState = sites.some((a) =>
      sites.some((b) => b !== a &&
        a.setters.length > 0 && b.setters.length > 0 &&
        !a.setters.some((s) => b.setters.includes(s))));
    if (differentEndpoints || disjointState) out.push({ file, guard, sites });
    }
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

  await test('detector catches different-endpoint sharing (CarPanel shape)', async () => {
    const bad = [
      'const loadLatest = useLatestRequest();',
      'const still = loadLatest.begin();',
      'const c = await api(`/cars/requests/${id}`);',
      'if (still()) setCar(c);',
      'const stillAck = loadLatest.begin();',
      "api('/cars/ack').then((r) => { if (stillAck()) setAck(r); });",
    ].join('\n');
    assert.strictEqual(violationsInFile('Bad.tsx', bad).length, 1, 'two different loads on one guard must fail');
  });

  await test('detector catches same-endpoint loaders writing disjoint state', async () => {
    const bad = [
      'const filesLatest = useLatestRequest();',
      'const still = filesLatest.begin();',
      'const rows = await api(`/attachments/announcement/${a.id}`);',
      'if (still()) setFiles(rows);',
      'const still2 = filesLatest.begin();',
      'const rows2 = await api(`/attachments/announcement/${a.id}`);',
      'if (still2()) setDetailFiles(rows2);',
    ].join('\n');
    assert.strictEqual(violationsInFile('BadSame.tsx', bad).length, 1, 'same endpoint, disjoint state must fail');
  });

  await test('detector allows same-load refetch with overlapping state', async () => {
    const ok = [
      'const detailLatest = useLatestRequest();',
      'const still = detailLatest.begin();',
      'const r = await api(`/invoices/${id}`);',
      'if (still()) { setDetailTab("details"); setDetail(r); }',
      'onChanged={async () => { const s2 = detailLatest.begin(); const r2 = await api(`/invoices/${detail.id}`); if (s2()) setDetail(r2); }}',
    ].join('\n');
    assert.strictEqual(violationsInFile('Ok.tsx', ok).length, 0, 'same-load refetch must pass');
  });

  await test('detector ignores a bare supersede with no endpoint or setter', async () => {
    const ok = [
      'const cashLatest = useLatestRequest();',
      'const still = cashLatest.begin();',
      "api('/petty-cash').then((d) => { if (still()) setCashBalance(d); });",
      'if (!dirty) { cashLatest.begin(); }',
    ].join('\n');
    assert.strictEqual(violationsInFile('OkBare.tsx', ok).length, 0, 'bare supersede must pass');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
