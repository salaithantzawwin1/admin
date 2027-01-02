import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { imageSize, sniffImageType } from '../util/image-sniff';
import { stripPhotoMetadata } from '../assets/photo-metadata';
import { ODO_FILE_NAME, ODO_PENDING_DIR } from './odometer-files';
import { AuditService } from '../audit/audit.service';
import { assertSafeUpload } from '../util/upload-security';

/**
 * The odometer capture engine — the half of a reading that is the same whether
 * the kilo belongs to a car assignment or to a ferry trip.
 *
 * What it owns: the stage vocabulary of each flow, the number guard, the
 * evidence photo on disk (size, real-image sniff, metadata strip, 0600, a name
 * only this service writes) and the safe drop of the photo it replaced.
 *
 * What it deliberately does NOT own: the row, the monotonic comparisons against
 * earlier readings, the driver-ack stamp, the audit line and the events. Those
 * read workflow state and are the caller's business — keeping them out is what
 * lets the same engine serve a ferry trip, which has no request behind it.
 *
 * Folders (under UPLOAD_PATH): car trips live in `odometer/`, ferry legs in
 * `ferry/` — a photo can only ever be opened from the tree this service wrote.
 */
export type OdoEntity = 'assignment' | 'ferry';
export type OdoStage = 'READY' | 'BACK' | 'START' | 'END';

export interface OdoPhoto {
  buffer: Buffer;
  size?: number;
}

export interface OdoCaptureRequest {
  entity: OdoEntity;
  stage: string;
  km?: number | string;
  photo?: OdoPhoto;
  /** the photo name already on the row for this stage (null when the leg is new) */
  existing?: string | null;
  /**
   * how many rows still point at the replaced name — 0 means the file is an
   * orphan now. Defaults to 1 (keep), so a caller that cannot tell never
   * deletes evidence another row may share.
   */
  stillUsed?: (name: string) => Promise<number>;
  /**
   * The other stage's stored photo on the same row. An upload identical to it
   * is the same picture sent for both readings — refused like storePhoto docs.
   */
  otherPhoto?: string | null;
}

/** The refusal reason when the SAME picture is sent for both readings (CAR-0007/0012). */
export const SAME_PHOTO_REASON = 'That is the same photo as the other reading — send a new dashboard photo for this reading';
/** A refused photo sent again after the driver fixed the number. The old photo must never be accepted as the new reading. */
export const REJECTED_PHOTO_REASON = 'That is the old refused photo — the old photo is not reused; send a new dashboard odometer photo for this reading';

export interface OdoCaptureResult {
  stage: OdoStage;
  km: number;
  /** the name the row must store: the new file, or the one already there */
  stored: string | null;
  /** the file this replace orphaned and removed (null when nothing went) */
  replaced: string | null;
}

const STAGES: Record<OdoEntity, OdoStage[]> = {
  assignment: ['READY', 'BACK'],
  ferry: ['START', 'END'],
};

const DIRS: Record<OdoEntity, string> = { assignment: 'odometer', ferry: 'ferry' };

/** 5 MB — a dashboard photo straight off a phone is well under this */
const MAX_BYTES = 5 * 1024 * 1024;

/**
 * Evidence has to be a real dashboard photo, not a test image.
 * A phone picture is tens of kilobytes; a 96×96 test gradient is 786 bytes.
 * Wide dashboard crops are valid even when the height is below 400 px, so the
 * rule is a 200 px short edge plus an 80,000-pixel total area. A 96×96 test
 * gradient is 9,216 pixels and still fails.
 */
const MIN_BYTES = 10 * 1024;
const MIN_SHORT_EDGE = 200;
const MIN_PIXELS = 80_000;

/**
 * The fingerprint of one photo after the metadata strip — the bytes that will
 * actually sit on disk. The same phone sending the same picture twice produces
 * the same stripped bytes, so an identical fingerprint means the identical
 * picture (a re-upload of the departure photo cannot pass as the return).
 * Exported so callers can compare a new upload with the photo already on the
 * row without writing anything.
 */
export function photoFingerprint(buffer: Buffer, mime: string): string {
  return crypto.createHash('sha256').update(stripPhotoMetadata(buffer, mime)).digest('hex');
}

/** SHA-256 hex of a file's bytes, or null when it cannot be read. */
export function fileFingerprint(file: string): string | null {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

/** Same picture? True only when both fingerprints exist and match. */
export function samePhoto(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a === b;
}

function assertRealPhoto(buffer: Buffer) {
  if (buffer.length < MIN_BYTES) {
    throw new BadRequestException(
      'That image is too small to be an odometer photo (' +
        Math.round(buffer.length / 1024) +
        ' KB) — send the dashboard picture itself, not a thumbnail or a test image',
    );
  }
  const size = imageSize(buffer);
  if (!size) {
    throw new BadRequestException(
      'The odometer photo is not a readable image — send a JPEG, PNG or WebP dashboard photo',
    );
  }
  const shortEdge = Math.min(size.width, size.height);
  const pixels = size.width * size.height;
  if (shortEdge < MIN_SHORT_EDGE || pixels < MIN_PIXELS) {
    throw new BadRequestException(
      'The odometer photo is too small (this one is ' +
        size.width +
        '×' +
        size.height +
        ' px) — it must be at least ' +
        MIN_SHORT_EDGE +
        ' px on the short edge and ' +
        MIN_PIXELS.toLocaleString('en-US') +
        ' total pixels',
    );
  }
}

@Injectable()
export class OdometerCaptureService {
  private readonly root = process.env.UPLOAD_PATH || '/app/uploads';

  constructor(@Optional() private audit?: AuditService) {}

  /** The stage for this entity, or null when the caller sent something else. */
  stageOf(entity: OdoEntity, stage?: string): OdoStage | null {
    return STAGES[entity].includes(stage as OdoStage) ? (stage as OdoStage) : null;
  }

  /** Whole kilometres only: a typo here becomes a wrong monthly distance forever. */
  kmOf(km?: number | string): number {
    const value = Number(km);
    if (!Number.isInteger(value) || value < 0 || value > 9_999_999) {
      throw new BadRequestException('Enter the odometer reading as whole kilometres');
    }
    return value;
  }

  /** Absolute folder for an entity's photos, created on first use. */
  dir(entity: OdoEntity): string {
    const dir = path.join(this.root, DIRS[entity]);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
    return dir;
  }

  /**
   * Put one evidence photo on disk (or keep the one already there).
   *
   * Split out of `capture()` because a ferry leg stores its photo and its number
   * as two separate arrivals (§7 D2): the photo must be safe on disk before the
   * number shows up. Same rules either way — size, real-image sniff, metadata
   * strip, 0600, and never dropping a file another row still names.
   */
  async storePhoto(
    entity: OdoEntity,
    photo: OdoPhoto | undefined,
    existing: string | null,
    stillUsed?: (name: string) => Promise<number>,
    /**
     * The OTHER leg's stored photo on the same row. A new upload whose bytes
     * match that file is the departure picture sent again as the return (or
     * the reverse) — CAR-202612-0007/0012 did exactly this and read 0 km.
     * Refused before anything is written.
     */
    otherPhoto?: string | null,
  ): Promise<{ stored: string | null; replaced: string | null }> {
    const buffer = photo?.buffer;
    let stored = existing ?? null;
    let replaced: string | null = null;
    if (!buffer?.length) return { stored, replaced };

    if (buffer.length > MAX_BYTES) throw new BadRequestException('Photo too large (max 5 MB)');
    const type = sniffImageType(buffer);
    if (!type) throw new BadRequestException('The odometer photo must be a JPEG, PNG or WebP image');
    assertRealPhoto(buffer);
    await assertSafeUpload(buffer, type.mime, { audit: this.audit, module: 'ODOMETER' });
    const stripped = stripPhotoMetadata(buffer, type.mime);
    if (otherPhoto && ODO_FILE_NAME.test(otherPhoto)) {
      const otherHash = fileFingerprint(path.join(this.dir(entity), otherPhoto));
      if (otherHash && otherHash === crypto.createHash('sha256').update(stripped).digest('hex')) {
        throw new BadRequestException(SAME_PHOTO_REASON);
      }
    }
    stored = `${crypto.randomUUID()}.${type.ext}`;
    fs.writeFileSync(path.join(this.dir(entity), stored), stripped, { mode: 0o600 });
    // a replaced photo is dead weight on the volume — drop the old file, but only
    // after the new one is safely on disk, and never one another row still names
    if (existing && existing !== stored && ODO_FILE_NAME.test(existing)) {
      const still = stillUsed ? await stillUsed(existing).catch(() => 1) : 1;
      if (still === 0) {
        try {
          fs.unlinkSync(path.join(this.dir(entity), existing));
          replaced = existing;
        } catch {
          /* the row is the source of truth */
        }
      }
    }
    return { stored, replaced };
  }

  /**
   * Validate the reading and put its evidence photo on disk.
   * A reading that already has a photo may be corrected without sending one
   * again (the same file is reused); a new reading without one is refused.
   */
  async capture(req: OdoCaptureRequest): Promise<OdoCaptureResult> {
    const stage = this.stageOf(req.entity, req.stage);
    if (!stage) {
      throw new BadRequestException(`stage must be ${STAGES[req.entity].join(' or ')}`);
    }
    const km = this.kmOf(req.km);
    const { stored, replaced } = await this.storePhoto(req.entity, req.photo, req.existing ?? null, req.stillUsed, req.otherPhoto);
    if (!stored) throw new BadRequestException('Attach a photo of the odometer');

    return { stage, km, stored, replaced };
  }

  /**
   * Keep a REFUSED photo as evidence. The photo is stripped of metadata and
   * written under the same name rules a saved reading uses. With `pending`
   * true it goes into `odometer/pending/` (where the car PENDING photo route
   * and capture reuse read); otherwise it goes in the entity's photo folder
   * (ferry rejected evidence). Returns the name a row can point at, or null
   * when the upload is not a real photo to keep — a non-photo refusal must
   * never fail because the evidence could not be kept.
   */
  async storeRejectedPhoto(entity: OdoEntity, photo: OdoPhoto | undefined, pending = false): Promise<string | null> {
    const buffer = photo?.buffer;
    if (!buffer?.length || buffer.length > MAX_BYTES) return null;
    try {
      const type = sniffImageType(buffer);
      if (!type) return null;
      assertRealPhoto(buffer);
      await assertSafeUpload(buffer, type.mime, { audit: this.audit, module: 'ODOMETER' });
      const name = `${crypto.randomUUID()}.${type.ext}`;
      const dir = pending ? path.join(this.dir(entity), ODO_PENDING_DIR) : this.dir(entity);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
      fs.writeFileSync(path.join(dir, name), stripPhotoMetadata(buffer, type.mime), { mode: 0o600 });
      return name;
    } catch {
      return null;
    }
  }
}
