#!/usr/bin/env node
/**
 * npm `build` launcher — the single entry point from frontend/package.json.
 *
 * Two environments, one script:
 *
 *  1. Repo checkout (workstation, mapped Y:\frontend): the sibling
 *     ../scripts/dev/build-npm-guard.cjs exists — delegate to it. That guard
 *     refuses UNC cwds with a clear message and builds from the mapped
 *     Y:\frontend drive (see that file for the full SMB/esbuild story).
 *
 *  2. Docker/CI image: the build context is frontend/ only, so ../scripts
 *     does not exist inside the image (frontend/Dockerfile: COPY . .).
 *     The image cwd (/app) is a plain local path — never UNC — so run vite
 *     directly. This branch kept `npm run build` green in the production
 *     image after the UNC guard was introduced (deploy 2026-10-22).
 *
 * BOTH branches typecheck first. `vite build` alone happily compiles a page
 * that references an identifier it never imported, so the Requests tab reached
 * :8030 with "Select is not defined" (2026-12-10). A failed tsc now stops the
 * build here, before anything is written to dist/.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const repoGuard = path.join(__dirname, '..', 'scripts', 'dev', 'build-npm-guard.cjs');
const useGuard = fs.existsSync(repoGuard);

// ---- typecheck (fatal): a runtime crash in the bundle is not worth the seconds
const tsBin = path.join(__dirname, 'node_modules', 'typescript', 'bin', 'tsc');
if (!fs.existsSync(tsBin)) {
  console.error('typescript is not installed — run `npm ci` in frontend/ before building');
  process.exit(1);
}
// on the workstation the guard builds from the mapped Y: drive; typecheck there
// too, so both steps read the same tree and the same node_modules
const mappedDrive = 'Y:\\frontend';
const tscCwd =
  useGuard && fs.existsSync(path.join(mappedDrive, 'package.json')) ? mappedDrive : __dirname;
console.log(`typecheck: tsc --noEmit (cwd ${tscCwd})`);
const tsc = spawnSync(process.execPath, [tsBin, '--noEmit', '-p', 'tsconfig.json'], {
  cwd: tscCwd,
  stdio: 'inherit',
  timeout: 600000,
  windowsHide: true,
});
if (tsc.error || tsc.status !== 0) {
  console.error(
    (tsc.error && tsc.error.message) ||
      'typecheck failed — fix the TypeScript errors above, nothing was built',
  );
  process.exit(1);
}
const target = useGuard ? repoGuard : path.join(__dirname, 'node_modules', 'vite', 'bin', 'vite.js');
const args = useGuard ? [repoGuard, 'build'] : [target, 'build'];

const res = spawnSync(process.execPath, args, {
  cwd: __dirname,
  stdio: 'inherit',
  timeout: 600000,
  windowsHide: true,
});

if (res.error) {
  console.error(res.error.message);
  process.exit(1);
}
process.exit(res.status === null ? 1 : res.status);
