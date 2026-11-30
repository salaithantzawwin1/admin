import * as fs from 'fs';
import { PrismaService } from '../prisma/prisma.module';

/**
 * "Are the uploads on storage that survives this container?"
 *
 * Twice now the answer has mattered: files uploaded on 2026-11-03/04 were written
 * into the backend container's own writable layer (no volume existed yet), the
 * container was recreated on 2026-11-30 with a fresh named volume, and every one
 * of those 29 files was gone while the database kept pointing at them. The
 * nightly uploads backup could not help: it had only ever archived an empty
 * volume, because the files were never in it.
 *
 * A mount check at boot is the cheap, reliable version of "did we wire the
 * volume": the container's writable layer is thrown away by `up --build`, a
 * mount is not. Everything here is read-only and never throws — a guard must not
 * be able to take the API down.
 */

/** Where uploads are written (compose sets UPLOAD_PATH=/app/uploads). */
export const UPLOAD_ROOT = (process.env.UPLOAD_PATH || '/app/uploads').replace(/\/+$/, '');

export type UploadsStatus = 'ok' | 'ephemeral' | 'unwritable' | 'empty-but-expected';

export interface UploadsHealth {
  status: UploadsStatus;
  path: string;
  /** true when the path is a named volume / bind mount, not the container layer */
  mounted: boolean;
  writable: boolean;
  /** files actually on disk under the upload root */
  files: number;
  /** rows in the database that name a file (attachments, photos, odometer, assets, stock) */
  dbRefs: number;
  checkedAt: string;
}

/**
 * True when `target` appears as a mount point in /proc/self/mountinfo
 * (a named Docker volume and a bind mount both do).
 */
export function isMountPoint(target: string): boolean {
  let real = target;
  try {
    real = fs.realpathSync(target);
  } catch {
    /* path does not exist yet — compare the literal target */
  }
  try {
    const table = fs.readFileSync('/proc/self/mountinfo', 'utf8');
    for (const line of table.split('\n')) {
      // mountinfo fields: id parent major:minor root mountpoint options ...
      const mountPoint = line.split(' ')[4];
      if (mountPoint && (mountPoint === target || mountPoint === real)) return true;
    }
  } catch {
    /* not Linux / no procfs (a dev laptop): cannot tell, so do not claim a mount */
  }
  return false;
}

/** Files below `root`, bounded so a huge volume can never stall boot. */
export function countFiles(root: string, maxDepth = 6, maxFiles = 50_000): number {
  let files = 0;
  const stack: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
  while (stack.length && files < maxFiles) {
    const { dir, depth } = stack.pop() as { dir: string; depth: number };
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (depth + 1 <= maxDepth) stack.push({ dir: `${dir}/${e.name}`, depth: depth + 1 });
      } else {
        files += 1;
        if (files >= maxFiles) break;
      }
    }
  }
  return files;
}

/** Rows that name a file on the uploads volume. */
async function countDbRefs(prisma: PrismaService): Promise<number> {
  const [attachments, vehiclePhotos, assets, stockItems, odometer] = await Promise.all([
    prisma.attachment.count(),
    prisma.vehiclePhoto.count(),
    prisma.asset.count({ where: { photoStoredName: { not: null } } }),
    prisma.inventoryItem.count({ where: { imageStoredName: { not: null } } }),
    prisma.carAssignment.count({
      where: { OR: [{ startOdoPhoto: { not: null } }, { endOdoPhoto: { not: null } }] },
    }),
  ]);
  return attachments + vehiclePhotos + assets + stockItems + odometer;
}

const TTL_MS = 60_000;
let cached: { at: number; value: UploadsHealth } | null = null;
let inflight: Promise<UploadsHealth> | null = null;

/** Cached (60 s) uploads health — cheap enough to call from /api/health. */
export async function uploadsHealth(prisma: PrismaService): Promise<UploadsHealth> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.value;
  if (inflight) return inflight;
  inflight = (async (): Promise<UploadsHealth> => {
    const mounted = isMountPoint(UPLOAD_ROOT);
    let writable = false;
    try {
      fs.accessSync(UPLOAD_ROOT, fs.constants.W_OK);
      writable = true;
    } catch {
      writable = false;
    }
    const files = countFiles(UPLOAD_ROOT);
    let dbRefs = 0;
    try {
      dbRefs = await countDbRefs(prisma);
    } catch {
      dbRefs = 0; // the DB may still be starting; never fail the health call for it
    }
    const status: UploadsStatus = !mounted
      ? 'ephemeral'
      : !writable
        ? 'unwritable'
        : dbRefs > 0 && files === 0
          ? 'empty-but-expected'
          : 'ok';
    const value: UploadsHealth = {
      status,
      path: UPLOAD_ROOT,
      mounted,
      writable,
      files,
      dbRefs,
      checkedAt: new Date().toISOString(),
    };
    cached = { at: Date.now(), value };
    return value;
  })();
  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}

/** One line for the boot log, loud when the storage cannot be trusted. */
export function describeUploads(h: UploadsHealth): string {
  const base = `uploads ${h.path}: ${h.status} (mounted=${h.mounted}, writable=${h.writable}, ${h.files} files, ${h.dbRefs} db refs)`;
  switch (h.status) {
    case 'ephemeral':
      return `⚠️  ${base}\n    NO volume is mounted at ${h.path} — uploads land in the container's writable layer and are LOST on the next recreate. Fix compose.yaml (uploads_data:${h.path}) before the next deploy.`;
    case 'unwritable':
      return `⚠️  ${base}\n    ${h.path} is not writable — every upload will fail with 500.`;
    case 'empty-but-expected':
      return `⚠️  ${base}\n    The database names ${h.dbRefs} uploaded file(s) but the volume holds none — the volume was replaced, or the files were written outside it. Restore the volume before uploading new files.`;
    default:
      return `✅ ${base}`;
  }
}
