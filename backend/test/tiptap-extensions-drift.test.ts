/**
 * Tiptap extensions drift check: backend copy is canonical; the frontend copy
 * must stay byte-identical. Run on the host (where both trees exist):
 *   cd backend && node -r ts-node/register/transpile-only test/tiptap-extensions-drift.test.ts
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const backendPath = path.join(__dirname, '..', 'src', 'manual', 'tiptap-extensions.ts');
const candidates = [
  process.env.FRONTEND_TIPTAP_EXTENSIONS,
  path.join(__dirname, '..', '..', 'frontend', 'src', 'manual', 'tiptap-extensions.ts'),
  '/opt/admin/frontend/src/manual/tiptap-extensions.ts',
].filter(Boolean);

const frontendPath = candidates.find((p: string) => fs.existsSync(p));

if (!frontendPath) {
  console.warn('  ! frontend copy not found (run on host with both trees present); skipping drift check');
  console.log('  ✓ tiptap-extensions drift check skipped (frontend unavailable)');
  process.exit(0);
}

const backend = fs.readFileSync(backendPath, 'utf8');
const frontend = fs.readFileSync(frontendPath, 'utf8');

if (backend !== frontend) {
  console.error('DRIFT: backend and frontend tiptap-extensions copies differ');
  const a = backend.split('\n');
  const b = frontend.split('\n');
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) console.error(`  line ${i + 1}:\n    backend:  ${a[i] ?? '<missing>'}\n    frontend: ${b[i] ?? '<missing>'}`);
  }
  process.exit(1);
}
console.log('  ✓ tiptap-extensions backend/frontend copies are identical');
