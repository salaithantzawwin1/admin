import * as path from 'path';

/**
 * The dashboard photos of the car-trip flow, and how long they are trusted.
 *
 * One place for the names and the lifetime, because three pieces of the flow
 * share them: the Telegram bot arms a capture and resumes it after a restart
 * (how long a persisted capture is worth resuming), the janitor reclaims files
 * no row names (the same lifetime), and they must agree — a loader that trusts
 * a capture the janitor has deleted asks the driver for a photo that is gone.
 */

/** Folder under UPLOAD_PATH: saved readings (startOdoPhoto / endOdoPhoto). */
export const ODO_DIR = 'odometer';

/** Sub-folder of ODO_DIR: a capture waiting for the driver's number. */
export const ODO_PENDING_DIR = 'pending';

/** A capture nobody finished, and a photo no row names, are orphan after a day. */
export const ODO_FILE_TTL_MS = 24 * 3600 * 1000;

/** 15 minutes: the kilo nudge delay and the dashboard missing-departure grace.
 *  The summary and list queries each read NOW(), so at the exact boundary the
 *  count and list can differ for one request briefly. */
export const KILO_NUDGE_AFTER_MS = 15 * 60 * 1000;

/** A refused reading's photo the panel still shows — kept for two weeks (14 days). */
export const ODO_REJECTED_TTL_MS = 14 * 24 * 3600 * 1000;

/** Only names this service writes: a uuid plus an image extension. */
export const ODO_FILE_NAME = /^[0-9a-f-]{36}\.(jpg|png|webp)$/;

/** Absolute path of a folder (or file) under the odometer tree. */
export function odoPath(...segments: string[]): string {
  return path.join(process.env.UPLOAD_PATH || '/app/uploads', ODO_DIR, ...segments);
}

/**
 * Is this photo still the evidence of a car odometer refusal inside the 14-day
 * window? Such a file must survive a pending-capture clear, a new rejection or a
 * saved reading — the trip log keeps showing it through its audit row.
 * Best-effort: if the lookup fails, keep the file; the 6-hourly sweep reclaims it
 * after the evidence window.
 */
export async function isCarRejectedPhotoEvidence(prisma: any, name: string): Promise<boolean> {
  if (!name || !ODO_FILE_NAME.test(name)) return false;
  const auditLog = prisma?.auditLog;
  if (!auditLog || typeof auditLog.findFirst !== 'function') return false;
  try {
    const hit = await auditLog.findFirst({
      where: {
        action: 'CAR_ODOMETER_REJECTED',
        module: 'CARS',
        createdAt: { gte: new Date(Date.now() - ODO_REJECTED_TTL_MS) },
        newValue: { path: ['photoName'], equals: name },
      },
      select: { id: true },
    });
    return !!hit;
  } catch {
    return true;
  }
}
