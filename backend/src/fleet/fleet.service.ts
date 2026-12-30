import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DriverStatus, Prisma, VehicleStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { TelegramService } from '../telegram/telegram.service';
import { PermissionsService } from '../auth/permissions.service';
import { PERMISSIONS } from '../auth/permissions';
import { TimetableService } from '../settings/timetable.service';
import { EventsService } from '../events/events.service';
import { Actor } from '../org/org.service';
import { FleetComplianceService, ComplianceViolation } from './compliance.service';
import { VehiclePhotosService } from './vehicle-photos.service';
import { NumberingService } from '../numbering/numbering.service';
import { legModelEnabled } from '../cars/leg-model';
import { liveRideWhere, openReturnLegDriverIds, openReturnLegs, openReturnLegVehicleIds, outOnRoadWhere, resolveReturnOverdue, staleReturnAfterMinutesFrom } from '../cars/overdue.util';
import { openFerryDriverIds } from '../cars/ferry-availability.util';

/**
 * A convoy writes one `car_trips` row per assignment (same numbers, one shared
 * group id), so a vehicle 360 would list the same journey twice. Collapse each
 * group to its newest row — callers pass rows newest-first — and leave solo
 * trips alone. `assignment` is a join used only for grouping, never displayed.
 */
export function collapseConvoyTrips<
  T extends { assignment?: { carRequest?: { sharedTripId?: string | null } | null } | null },
>(rows: T[]): Array<Omit<T, 'assignment'>> {
  const seen = new Set<string>();
  return rows
    .filter((r) => {
      const group = r.assignment?.carRequest?.sharedTripId ?? null;
      if (!group) return true;
      if (seen.has(group)) return false;
      seen.add(group);
      return true;
    })
    .slice(0, 20)
    .map((r) => {
      const copy: Record<string, unknown> = { ...r };
      delete copy.assignment;
      return copy as unknown as Omit<T, 'assignment'>;
    });
}
import { EXPIRY_WARNING_DAYS, ExpiryStatus, expiryStatus, daysUntilExpiry, ymd } from './expiry';

import { fillTemplate } from '../settings/odo-reject-templates';
import { resolveDriverTemplates } from '../settings/driver-templates';
// Phase A helpers moved to ./expiry.ts in Phase B — re-exported so existing
// importers (tests, dashboard code) keep working unchanged.
export { EXPIRY_WARNING_DAYS, ExpiryStatus, expiryStatus, daysUntilExpiry } from './expiry';

/** The petty-cash code embedded in a description: "Fuel — YGN-1234 · PC-202612-0001". */
function pcCodeInDescription(description?: string | null): string | null {
  const m = /(?:^|\s)(PC-[0-9A-Za-z]+(?:-[0-9A-Za-z]+)*)/.exec(description ?? '');
  return m ? m[1] : null;
}

/** Leave granularity against the Company Time Table. */
export type AbsenceDayType = 'FULL' | 'HALF';
export type AbsencePeriod = 'FULL_DAY' | 'MORNING' | 'EVENING';

// ---------- document expiry (VMS spec §6.3) — see ./expiry.ts (Phase B) ----------

/** §6.3 per-type reminder thresholds — whole days 1–365, deduped, descending. */
function normalizeWarningDays(days?: number[]): number[] {
  if (!days) return [];
  if (days.some((n) => !Number.isInteger(n) || n < 1 || n > 365)) {
    throw new BadRequestException('Warning days must be whole numbers between 1 and 365');
  }
  return [...new Set(days)].sort((a, b) => b - a);
}

/** Optional date body param: undefined = leave unchanged, ''/null = clear,
 *  anything unparseable = 400 (never silently stored). */
function parseOptionalDate(value: string | null | undefined, field: string): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new BadRequestException(`${field} must be a valid date`);
  return d;
}

export interface ExpiryAlert {
  kind: 'VEHICLE' | 'DRIVER' | 'DOCUMENT';
  id: string;
  /** vehicleNo, driver name, or "vehicleNo — doc type" */
  label: string;
  doc: string; // 'registration' | 'insurance' | 'license' | document-type code
  docLabel: string;
  expiry: Date;
  status: 'EXPIRED' | 'DUE_TODAY' | 'UPCOMING';
  daysLeft: number;
  /** per-type reminder thresholds (§6.2); undefined = global 30/14/7/1 */
  thresholds?: readonly number[];
}

/** Dedup key per §6.4: document + expiry date + threshold. The recipient is
 *  appended per notification (spec includes recipient in the key). */
const alertKey = (a: ExpiryAlert) =>
  `doc-expiry:${a.kind}:${a.id}:${a.doc}:${ymd(a.expiry)}:${a.status === 'UPCOMING' ? `d${a.daysLeft}` : a.status.toLowerCase()}`;

@Injectable()
export class FleetService {
  private readonly logger = new Logger(FleetService.name);
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private events: EventsService,
    private telegram: TelegramService,
    private notifications: NotificationsService,
    private permissions: PermissionsService,
    private timetable: TimetableService,
    /** Phase B — optional so legacy test constructions (7 args) keep working;
     *  the app provides it via FleetComplianceModule. */
    @Optional() private compliance?: FleetComplianceService,
    /** Vehicle pictures — optional so legacy test constructions keep working. */
    @Optional() private vehiclePhotos?: VehiclePhotosService,
    /** PC numbering for fuel fills paid from petty cash — optional so legacy
     *  test constructions (7/8 args) keep working; the app injects the global. */
    @Optional() private numbering?: NumberingService,
  ) {}

  // ---------- vehicle type master data (Plan §6) ----------

  /** All types for managers; pickers filter to active on the client. */
  listVehicleTypes() {
    return this.prisma.vehicleTypeMaster.findMany({ orderBy: { name: 'asc' } });
  }

  async createVehicleType(name: string, actor: Actor) {
    const exists = await this.prisma.vehicleTypeMaster.findUnique({ where: { name } });
    if (exists) throw new ConflictException(`Vehicle type "${name}" already exists`);
    if (!/^[A-Z][A-Z0-9_]{1,31}$/.test(name)) {
      throw new BadRequestException('Use letters/numbers/underscore (e.g. STAFF_BUS) — stored uppercase like the existing list');
    }
    // keep the Postgres enum in sync so vehicles/requests can actually use the
    // new value (regex-validated name — safe to inline)
    try {
      await this.prisma.$executeRawUnsafe(`ALTER TYPE "VehicleType" ADD VALUE IF NOT EXISTS '${name}'`);
    } catch (e) {
      console.error(`[fleet] could not extend VehicleType enum with '${name}':`, (e as Error).message);
    }
    const type = await this.prisma.vehicleTypeMaster.create({ data: { name } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'VEHICLE_TYPE_CREATED', module: 'FLEET', recordId: type.id,
      newValue: { name: type.name },
    });
    return type;
  }

  /** Toggle active (hide from pickers). Renames are not allowed — the name
   *  is the enum value stored on vehicles/requests. */
  async updateVehicleType(id: string, data: { active?: boolean }, actor: Actor) {
    const type = await this.prisma.vehicleTypeMaster.findUnique({ where: { id } });
    if (!type) throw new NotFoundException('Vehicle type not found');
    const updated = await this.prisma.vehicleTypeMaster.update({ where: { id }, data: { active: data.active } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'VEHICLE_TYPE_UPDATED', module: 'FLEET', recordId: id,
      oldValue: { active: type.active }, newValue: { active: updated.active },
    });
    return updated;
  }

  /**
   * Delete only when no vehicle or car request uses the type —
   * otherwise deactivate it so history stays intact.
   */
  async deleteVehicleType(id: string, actor: Actor) {
    const type = await this.prisma.vehicleTypeMaster.findUnique({ where: { id } });
    if (!type) throw new NotFoundException('Vehicle type not found');
    const countEnum = async (field: 'vehicleType' | 'vehicleTypeRequired') => {
      try {
        return field === 'vehicleType'
          ? await this.prisma.vehicle.count({ where: { vehicleType: type.name as never } })
          : await this.prisma.carRequest.count({ where: { vehicleTypeRequired: type.name as never } });
      } catch {
        // a name that is not (yet) a Postgres enum value cannot exist in an
        // enum column — treat as unused
        return 0;
      }
    };
    const [vehicles, requests] = await Promise.all([countEnum('vehicleType'), countEnum('vehicleTypeRequired')]);
    if (vehicles + requests > 0) {
      throw new ConflictException(
        `Cannot delete "${type.name}": ${vehicles} vehicle(s) / ${requests} request(s) use it — deactivate it instead`,
      );
    }
    await this.prisma.vehicleTypeMaster.delete({ where: { id } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'VEHICLE_TYPE_DELETED', module: 'FLEET', recordId: id,
      oldValue: { name: type.name },
    });
    return { ok: true };
  }

  // ---------- document types (VMS spec §6.1 — Phase B) ----------

  /** Active types drive the register pickers; managers pass ?all=true. */
  listDocumentTypes(all = false) {
    return this.prisma.vehicleDocumentType.findMany({
      where: all ? undefined : { active: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
  }

  async createDocumentType(
    dto: { code: string; name: string; vehicleType?: string | null; mandatoryForDispatch?: boolean; allowNoExpiry?: boolean; warningDays?: number[]; sortOrder?: number },
    actor: Actor,
  ) {
    const code = dto.code.trim().toUpperCase().replace(/\s+/g, '_');
    if (!/^[A-Z][A-Z0-9_]{1,31}$/.test(code)) {
      throw new BadRequestException('Code: letters/numbers/underscore (e.g. ROAD_TAX) — stored uppercase like the existing list');
    }
    const name = dto.name?.trim() ?? '';
    if (name.length < 2 || name.length > 120) throw new BadRequestException('Name must be 2–120 characters');
    const exists = await this.prisma.vehicleDocumentType.findUnique({ where: { code } });
    if (exists) throw new ConflictException(`Document type "${code}" already exists`);
    const type = await this.prisma.vehicleDocumentType.create({
      data: {
        code, name,
        vehicleType: (dto.vehicleType || null) as never,
        mandatoryForDispatch: dto.mandatoryForDispatch ?? false,
        allowNoExpiry: dto.allowNoExpiry ?? false,
        warningDays: normalizeWarningDays(dto.warningDays),
        sortOrder: dto.sortOrder ?? 0,
      },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'DOCUMENT_TYPE_CREATED', module: 'FLEET', recordId: type.id,
      newValue: { code: type.code, name: type.name, vehicleType: type.vehicleType, mandatoryForDispatch: type.mandatoryForDispatch },
    });
    return type;
  }

  async updateDocumentType(
    id: string,
    dto: { name?: string; vehicleType?: string | null; mandatoryForDispatch?: boolean; allowNoExpiry?: boolean; warningDays?: number[]; active?: boolean; sortOrder?: number },
    actor: Actor,
  ) {
    const type = await this.prisma.vehicleDocumentType.findUnique({ where: { id } });
    if (!type) throw new NotFoundException('Document type not found');
    const data: Record<string, unknown> = {};
    if (dto.name !== undefined) {
      const name = dto.name.trim();
      if (name.length < 2 || name.length > 120) throw new BadRequestException('Name must be 2–120 characters');
      data.name = name;
    }
    if (dto.vehicleType !== undefined) data.vehicleType = (dto.vehicleType || null) as never;
    if (dto.mandatoryForDispatch !== undefined) data.mandatoryForDispatch = dto.mandatoryForDispatch;
    if (dto.allowNoExpiry !== undefined) data.allowNoExpiry = dto.allowNoExpiry;
    if (dto.warningDays !== undefined) data.warningDays = normalizeWarningDays(dto.warningDays);
    if (dto.active !== undefined) data.active = dto.active;
    if (dto.sortOrder !== undefined) data.sortOrder = dto.sortOrder;
    const updated = await this.prisma.vehicleDocumentType.update({ where: { id }, data });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'DOCUMENT_TYPE_UPDATED', module: 'FLEET', recordId: id,
      oldValue: { name: type.name, mandatoryForDispatch: type.mandatoryForDispatch, allowNoExpiry: type.allowNoExpiry, active: type.active, vehicleType: type.vehicleType, warningDays: type.warningDays },
      newValue: { name: updated.name, mandatoryForDispatch: updated.mandatoryForDispatch, allowNoExpiry: updated.allowNoExpiry, active: updated.active, vehicleType: updated.vehicleType, warningDays: updated.warningDays },
    });
    return updated;
  }

  /** Delete only when no document record uses the type — otherwise deactivate
   *  so the register/history stays intact (same rule as vehicle types). */
  async deleteDocumentType(id: string, actor: Actor) {
    const type = await this.prisma.vehicleDocumentType.findUnique({ where: { id } });
    if (!type) throw new NotFoundException('Document type not found');
    const used = await this.prisma.vehicleDocument.count({ where: { documentTypeId: id } });
    if (used > 0) {
      throw new ConflictException(`Cannot delete "${type.name}": ${used} document record(s) use it — deactivate it instead`);
    }
    await this.prisma.vehicleDocumentType.delete({ where: { id } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'DOCUMENT_TYPE_DELETED', module: 'FLEET', recordId: id,
      oldValue: { code: type.code, name: type.name },
    });
    return { ok: true };
  }

  // ---------- vehicle document register (VMS spec §6.2 — Phase B) ----------

  /** Full register for one vehicle: current rows AND superseded history
   *  (spec §6.2: versions are kept, a renewal never overwrites the old date). */
  async listVehicleDocuments(vehicleId: string) {
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: vehicleId }, select: { id: true, vehicleNo: true } });
    if (!vehicle) throw new NotFoundException('Vehicle not found');
    const docs = await this.prisma.vehicleDocument.findMany({
      where: { vehicleId },
      include: {
        documentType: { select: { id: true, code: true, name: true, mandatoryForDispatch: true, allowNoExpiry: true } },
        attachment: { select: { id: true, filename: true, mimeType: true, size: true } },
      },
      orderBy: [{ documentTypeId: 'asc' }, { createdAt: 'desc' }],
    });
    return docs.map((d) => {
      const current = d.supersededById === null;
      return {
        ...d,
        current,
        // status only for current rows — superseded history shows renewalStatus
        status: current ? expiryStatus(d.expiryDate) : null,
        daysLeft: current && d.expiryDate ? daysUntilExpiry(d.expiryDate) : null,
      };
    });
  }

  async createVehicleDocument(
    vehicleId: string,
    dto: { documentTypeId: string; documentNo?: string; issuingAuthority?: string; issueDate?: string; expiryDate?: string | null; renewalStatus?: string; notes?: string; attachmentId?: string },
    actor: Actor,
  ) {
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: vehicleId }, select: { id: true, vehicleNo: true } });
    if (!vehicle) throw new NotFoundException('Vehicle not found');
    const type = await this.prisma.vehicleDocumentType.findUnique({ where: { id: dto.documentTypeId } });
    if (!type) throw new NotFoundException('Document type not found');
    const expiry = parseOptionalDate(dto.expiryDate, 'expiryDate');
    if (!expiry && !type.allowNoExpiry) {
      throw new BadRequestException(`"${type.name}" requires an expiry date (enable "no expiry" on the type if this document never expires)`);
    }
    const issue = parseOptionalDate(dto.issueDate, 'issueDate');
    if (issue && expiry && issue > expiry) throw new BadRequestException('Issue date cannot be after the expiry date');
    // one CURRENT record per vehicle+type — renewals create versions, not duplicates
    const existing = await this.prisma.vehicleDocument.findFirst({
      where: { vehicleId, documentTypeId: type.id, supersededById: null },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException(`"${type.name}" already has a record for ${vehicle.vehicleNo} — renew it instead of adding a second one`);
    }
    await this.assertAttachment(dto.attachmentId);
    const doc = await this.prisma.vehicleDocument.create({
      data: {
        vehicleId,
        documentTypeId: type.id,
        documentNo: dto.documentNo?.trim() || null,
        issuingAuthority: dto.issuingAuthority?.trim() || null,
        issueDate: issue,
        expiryDate: expiry,
        renewalStatus: (dto.renewalStatus as never) || 'NOT_STARTED',
        notes: dto.notes?.trim() || null,
        attachmentId: dto.attachmentId || null,
      },
    });
    await this.mirrorLegacyExpiry(vehicleId, type.code, expiry ?? null);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'VEHICLE_DOCUMENT_CREATED', module: 'FLEET', recordId: doc.id,
      newValue: { vehicleNo: vehicle.vehicleNo, document: type.name, expiryDate: expiry, documentNo: doc.documentNo },
    });
    return doc;
  }

  /** Edit the CURRENT record in place (history rows are immutable — renewals
   *  preserve the old date, spec §6.2). */
  async updateVehicleDocument(
    id: string,
    dto: { documentNo?: string | null; issuingAuthority?: string | null; issueDate?: string | null; expiryDate?: string | null; renewalStatus?: string; notes?: string | null; attachmentId?: string | null },
    actor: Actor,
  ) {
    const doc = await this.prisma.vehicleDocument.findUnique({
      where: { id },
      include: { documentType: true, vehicle: { select: { vehicleNo: true } } },
    });
    if (!doc) throw new NotFoundException('Document not found');
    if (doc.supersededById) {
      throw new ConflictException('This record was superseded by a renewal — history is preserved and cannot be edited');
    }
    const expiry = dto.expiryDate !== undefined ? parseOptionalDate(dto.expiryDate, 'expiryDate') : undefined;
    if (expiry === null && !doc.documentType.allowNoExpiry) {
      throw new BadRequestException(`"${doc.documentType.name}" requires an expiry date (enable "no expiry" on the type first)`);
    }
    const issue = dto.issueDate !== undefined ? parseOptionalDate(dto.issueDate, 'issueDate') : undefined;
    const effectiveExpiry = expiry === undefined ? doc.expiryDate : expiry;
    const effectiveIssue = issue === undefined ? doc.issueDate : issue;
    if (effectiveIssue && effectiveExpiry && effectiveIssue > effectiveExpiry) {
      throw new BadRequestException('Issue date cannot be after the expiry date');
    }
    const data: Record<string, unknown> = {};
    if (dto.documentNo !== undefined) data.documentNo = dto.documentNo?.trim() || null;
    if (dto.issuingAuthority !== undefined) data.issuingAuthority = dto.issuingAuthority?.trim() || null;
    if (issue !== undefined) data.issueDate = issue;
    if (expiry !== undefined) data.expiryDate = expiry;
    if (dto.renewalStatus !== undefined) {
      if (dto.renewalStatus === 'RENEWED') throw new BadRequestException('renewalStatus=RENEWED is written by the renew action, not by hand');
      data.renewalStatus = dto.renewalStatus;
    }
    if (dto.notes !== undefined) data.notes = dto.notes?.trim() || null;
    if (dto.attachmentId !== undefined) data.attachmentId = dto.attachmentId || null;
    await this.assertAttachment(dto.attachmentId);
    const updated = await this.prisma.vehicleDocument.update({ where: { id }, data });
    if (expiry !== undefined) await this.mirrorLegacyExpiry(doc.vehicleId, doc.documentType.code, expiry);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'VEHICLE_DOCUMENT_UPDATED', module: 'FLEET', recordId: id,
      oldValue: { expiryDate: doc.expiryDate, renewalStatus: doc.renewalStatus, documentNo: doc.documentNo },
      newValue: { expiryDate: updated.expiryDate, renewalStatus: updated.renewalStatus, documentNo: updated.documentNo },
    });
    return updated;
  }

  /** Renewal (spec §6.2): a NEW record points at the old one, the old row gets
   *  supersededById + renewalStatus=RENEWED — the previous expiry is never
   *  overwritten (§6.4: renewal closes the old reminders and schedules the new). */
  async renewVehicleDocument(
    id: string,
    dto: { documentNo?: string; issuingAuthority?: string; issueDate?: string; expiryDate?: string | null; notes?: string; attachmentId?: string },
    actor: Actor,
  ) {
    const old = await this.prisma.vehicleDocument.findUnique({
      where: { id },
      include: { documentType: true, vehicle: { select: { vehicleNo: true } } },
    });
    if (!old) throw new NotFoundException('Document not found');
    if (old.supersededById) {
      throw new ConflictException('This record was already renewed — open the current record instead');
    }
    const expiry = parseOptionalDate(dto.expiryDate, 'expiryDate');
    if (!expiry && !old.documentType.allowNoExpiry) {
      throw new BadRequestException(`The renewed "${old.documentType.name}" record requires an expiry date`);
    }
    const issue = parseOptionalDate(dto.issueDate, 'issueDate');
    if (issue && expiry && issue > expiry) throw new BadRequestException('Issue date cannot be after the expiry date');
    await this.assertAttachment(dto.attachmentId);

    const created = await this.prisma.$transaction(async (tx) => {
      const doc = await tx.vehicleDocument.create({
        data: {
          vehicleId: old.vehicleId,
          documentTypeId: old.documentTypeId,
          documentNo: dto.documentNo?.trim() || null,
          issuingAuthority: dto.issuingAuthority?.trim() || null,
          issueDate: issue,
          expiryDate: expiry,
          notes: dto.notes?.trim() || null,
          attachmentId: dto.attachmentId || null,
          previousId: old.id,
        },
      });
      await tx.vehicleDocument.update({
        where: { id: old.id },
        data: { supersededById: doc.id, renewalStatus: 'RENEWED' },
      });
      return doc;
    });
    await this.mirrorLegacyExpiry(old.vehicleId, old.documentType.code, expiry ?? null);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'VEHICLE_DOCUMENT_RENEWED', module: 'FLEET', recordId: created.id,
      oldValue: { expiryDate: old.expiryDate, documentNo: old.documentNo },
      newValue: { vehicleNo: old.vehicle.vehicleNo, document: old.documentType.name, expiryDate: expiry, documentNo: created.documentNo, previousId: old.id },
    });
    return created;
  }

  /** Delete a CURRENT record only (superseded history is never removed). */
  async deleteVehicleDocument(id: string, actor: Actor) {
    const doc = await this.prisma.vehicleDocument.findUnique({
      where: { id },
      include: { documentType: true, vehicle: { select: { vehicleNo: true } } },
    });
    if (!doc) throw new NotFoundException('Document not found');
    if (doc.supersededById) {
      throw new ConflictException('Cannot delete a superseded record — renewals are kept as history (spec §6.2)');
    }
    await this.prisma.vehicleDocument.delete({ where: { id } });
    // the legacy column mirrors whatever current record remains (usually none → null)
    const remaining = await this.prisma.vehicleDocument.findFirst({
      where: { vehicleId: doc.vehicleId, documentTypeId: doc.documentTypeId, supersededById: null },
      select: { expiryDate: true },
      orderBy: { createdAt: 'desc' },
    });
    await this.mirrorLegacyExpiry(doc.vehicleId, doc.documentType.code, remaining?.expiryDate ?? null);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'VEHICLE_DOCUMENT_DELETED', module: 'FLEET', recordId: id,
      oldValue: { vehicleNo: doc.vehicle.vehicleNo, document: doc.documentType.name, expiryDate: doc.expiryDate },
    });
    return { ok: true };
  }

  /** §6.5 compliance for one vehicle — the same rules the assign/dispatch
   *  block uses, exposed for the vehicle documents panel. */
  async vehicleCompliance(vehicleId: string) {
    if (!this.compliance) return { violations: [] as ComplianceViolation[] };
    const violations = (await this.compliance.violationsForVehicle(vehicleId)) ?? [];
    return { violations };
  }

  /** Linking a file is by id (upload happens through POST /attachments/upload);
   *  validate the target exists so a typo cannot store a dangling reference. */
  private async assertAttachment(attachmentId?: string | null) {
    if (!attachmentId) return;
    const a = await this.prisma.attachment.findUnique({ where: { id: attachmentId }, select: { id: true } });
    if (!a) throw new BadRequestException('attachmentId does not exist — upload the file first');
  }

  /** The two legacy Phase A columns stay in sync with the register so the fleet
   *  table's Expiry column and the Phase A list statuses keep working. */
  private async mirrorLegacyExpiry(vehicleId: string, code: string, expiry: Date | null) {
    if (code === 'REGISTRATION') {
      await this.prisma.vehicle.update({ where: { id: vehicleId }, data: { registrationExpiry: expiry } });
    } else if (code === 'INSURANCE') {
      await this.prisma.vehicle.update({ where: { id: vehicleId }, data: { insuranceExpiry: expiry } });
    }
  }

  // ---------- vehicles ----------
  /**
   * Vehicle list with EFFECTIVE status. The DB column is written at ASSIGN time
   * (assign()/reassign() flip it to IN_USE), so it describes "committed to a
   * trip", not "physically on the road". The fleet table shows the physical
   * truth instead: a booking whose window covers now → IN_USE, maintenance
   * states kept, everything else AVAILABLE (future bookings stay listed as
   * booked windows elsewhere, they don't make the car "in use").
   */
  /** `now` is injectable for tests (list statuses are stamped against it;
   *  production callers omit it for the real clock). */
  async listVehicles(status?: VehicleStatus, now: Date = new Date()) {
    const rows = await this.prisma.vehicle.findMany({
      where: status ? { status } : undefined,
      orderBy: { vehicleNo: 'asc' },
      // photo metadata (never the stored name) so the table can show a thumbnail
      include: {
        driver: true,
        photos: { select: { id: true, kind: true, size: true, updatedAt: true }, orderBy: [{ kind: 'asc' }, { sortOrder: 'asc' }, { createdAt: 'asc' }] },
      },
    });
    const live = await this.prisma.carRequest.findMany({
      // same filter as requesterFleetOverview: base document status is the
      // single source of truth (CarRequest.status can stay DRAFT forever)
      where: {
        request: { status: { in: ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'] as never[] } },
        startDate: { lte: now },
        endDate: { gte: now },
        vehicleId: { not: null },
      },
      select: { vehicleId: true },
    });
    const onRoad = new Set(live.map((r) => r.vehicleId as string));
    // §6.5 dispatch-compliance chip (only when the compliance service is wired)
    const blocked = this.compliance ? await this.compliance.blockedMap(rows, now) : null;
    // Two ways a car is physically out: a STARTED trip running past its window
    // (keep IN_USE until the odometer close-out, or a running-late ride flashes
    // AVAILABLE and someone else books it mid-trip), and a ride that left the
    // office and never came back — the janitor's hold has no STARTED trip, so
    // that car used to read AVAILABLE while it was still on the road.
    const liveRides = await this.prisma.carAssignment.findMany({
      where: liveRideWhere,
      select: {
        vehicleId: true, releasedAt: true, driverBackAtOfficeAt: true, endOdoAt: true,
        startOdoKm: true, startOdoAt: true, driverArrivedAt: true, pendingOdoStage: true,
        estimatedReturnAt: true, requesterDelayUntil: true,
        trip: { select: { status: true } },
        request: { select: { carRequest: { select: { endDate: true, sharedTripId: true } } } },
      },
    });
    const returningVehicles = await openReturnLegVehicleIds(this.prisma);
    const onRide = new Set([...liveRides.map((t) => t.vehicleId), ...returningVehicles]);
    // W7 — ONE server stale-return flag: STARTED trips are included, the
    // effective end uses requester delay + the shared group's latest end, and
    // the configurable threshold delays the badge until the return is stale.
    // A RETURNING old leg of a swap is still out on the road and stays flagged.
    const staleAfter = await staleReturnAfterMinutesFrom(this.timetable);
    const overdueReturn = new Set<string>(returningVehicles);
    for (const t of liveRides) {
      if (!t.vehicleId) continue;
      const verdict = await resolveReturnOverdue(this.prisma, t, { now, staleAfterMinutes: staleAfter });
      if (verdict.overdueReturn) overdueReturn.add(t.vehicleId);
    }
    return rows.map((v) => {
      const violations = blocked?.get(v.id);
      return {
        ...v,
        status: onRoad.has(v.id) || onRide.has(v.id)
          ? 'IN_USE'
          : v.status === 'IN_USE'
            ? 'AVAILABLE'
            : v.status,
        // the badge must never say AVAILABLE for a car whose ride never returned
        overdueReturn: overdueReturn.has(v.id),
        // VMS spec §6.3 — shared server-side expiry status (lists, dashboard, alerts)
        registrationExpiryStatus: expiryStatus(v.registrationExpiry, now),
        insuranceExpiryStatus: expiryStatus(v.insuranceExpiry, now),
        // VMS spec §6.5 — mandatory-document compliance (assign/dispatch block)
        dispatchBlocked: !!violations?.length,
        dispatchBlockReason: violations?.length ? violations.map((x) => x.detail).join(' · ') : null,
      };
    });
  }

  async createVehicle(data: {
    vehicleNo: string; vehicleType: string; brandModel: string; capacity?: number;
    driverId?: string; registrationExpiry?: string; insuranceExpiry?: string; notes?: string;
    vin?: string; fuelType?: string; engineNo?: string; chassisNo?: string; make?: string; model?: string; year?: number;
    serviceIntervalKm?: number; lastServiceKm?: number; lastServiceAt?: string;
  }, actor: Actor) {
    const exists = await this.prisma.vehicle.findUnique({ where: { vehicleNo: data.vehicleNo } });
    if (exists) throw new BadRequestException('Vehicle number already exists');
    if (data.vin) {
      const vinTaken = await this.prisma.vehicle.findUnique({ where: { vin: data.vin } });
      if (vinTaken) throw new BadRequestException(`VIN already registered to ${vinTaken.vehicleNo}`);
    }

    const vehicle = await this.prisma.vehicle.create({
      data: {
        vehicleNo: data.vehicleNo,
        vehicleType: data.vehicleType as never,
        brandModel: data.brandModel,
        capacity: data.capacity,
        driverId: data.driverId,
        registrationExpiry: data.registrationExpiry ? new Date(data.registrationExpiry) : undefined,
        insuranceExpiry: data.insuranceExpiry ? new Date(data.insuranceExpiry) : undefined,
        notes: data.notes,
        vin: data.vin || null,
        fuelType: data.fuelType || null,
        engineNo: data.engineNo || null,
        chassisNo: data.chassisNo || null,
        make: data.make || null,
        model: data.model || null,
        year: data.year ?? null,
        serviceIntervalKm: data.serviceIntervalKm ?? null,
        lastServiceKm: data.lastServiceKm ?? null,
        lastServiceAt: data.lastServiceAt ? new Date(data.lastServiceAt) : null,
      },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'VEHICLE_CREATED', module: 'FLEET', recordId: vehicle.id,
      newValue: { vehicleNo: vehicle.vehicleNo },
    });
    return vehicle;
  }

  async updateVehicle(id: string, data: {
    brandModel?: string; vehicleType?: string; capacity?: number; driverId?: string | null; status?: string;
    registrationExpiry?: string | null; insuranceExpiry?: string | null; notes?: string; currentMileage?: number;
    vin?: string | null; fuelType?: string | null; engineNo?: string | null; chassisNo?: string | null;
    make?: string | null; model?: string | null; year?: number | null;
    serviceIntervalKm?: number | null; lastServiceKm?: number | null; lastServiceAt?: string | null;
  }, actor: Actor) {
    const old = await this.prisma.vehicle.findUnique({ where: { id }, include: { driver: { select: { name: true } } } });
    if (!old) throw new NotFoundException('Vehicle not found');

    // driverId: null or "" = clear ("blank"), undefined = unchanged, string = reassign (must exist)
    let driverId: string | null | undefined = data.driverId === null || data.driverId === '' ? null : data.driverId;
    if (driverId) {
      const driver = await this.prisma.driver.findUnique({ where: { id: driverId }, select: { id: true } });
      if (!driver) throw new BadRequestException('Driver not found');
    }

    const vehicle = await this.prisma.vehicle.update({
      where: { id },
      include: { driver: { select: { name: true } } },
      data: {
        brandModel: data.brandModel,
        // type is editable per-vehicle — the vehicle-type DELETE guard still
        // protects the master list, so in-use types cannot be orphaned
        ...(data.vehicleType ? { vehicleType: data.vehicleType as never } : {}),
        capacity: data.capacity,
        driverId,
        status: data.status as VehicleStatus | undefined,
        // null clears ("" handled by the frontend as null), undefined leaves unchanged
        registrationExpiry: data.registrationExpiry === null ? null : data.registrationExpiry ? new Date(data.registrationExpiry) : undefined,
        insuranceExpiry: data.insuranceExpiry === null ? null : data.insuranceExpiry ? new Date(data.insuranceExpiry) : undefined,
        notes: data.notes,
        currentMileage: data.currentMileage,
        // Tier 1: null clears the field, undefined leaves it unchanged ("" treated as clear)
        ...(data.vin === undefined ? {} : { vin: data.vin || null }),
        ...(data.fuelType === undefined ? {} : { fuelType: data.fuelType || null }),
        ...(data.engineNo === undefined ? {} : { engineNo: data.engineNo || null }),
        ...(data.chassisNo === undefined ? {} : { chassisNo: data.chassisNo || null }),
        ...(data.make === undefined ? {} : { make: data.make || null }),
        ...(data.model === undefined ? {} : { model: data.model || null }),
        ...(data.year === undefined ? {} : { year: data.year }),
        // service tracking: recording a new last-service resets the weekly nudge
        ...(data.serviceIntervalKm === undefined ? {} : { serviceIntervalKm: data.serviceIntervalKm }),
        ...(data.lastServiceKm === undefined ? {} : { lastServiceKm: data.lastServiceKm, serviceNudgedAt: null }),
        ...(data.lastServiceAt === undefined ? {} : { lastServiceAt: data.lastServiceAt ? new Date(data.lastServiceAt) : null }),
      },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'VEHICLE_UPDATED', module: 'FLEET', recordId: id,
      oldValue: { status: old.status, currentMileage: old.currentMileage, driver: old.driver?.name ?? null },
      newValue: { status: vehicle.status, currentMileage: vehicle.currentMileage, driver: vehicle.driver?.name ?? null },
    });
    return vehicle;
  }

  /**
   * Delete a vehicle.
   * Real usage (trip history, expenses, live assignments, ferry trips) still
   * BLOCKS deletion — suggest OUT_OF_SERVICE so history keeps its vehicle
   * reference. ferry_trips.vehicleId is a RESTRICT foreign key: without the
   * count below the delete could only fail with a raw P2003 (HTTP 500).
   * Leftovers from terminal workflows are cleaned up in the same transaction:
   * assignments whose request ended CANCELLED/REJECTED never became a ride
   * (e.g. CAR-202609-0007 on YGN-5678 — assigned then cancelled 19 min later),
   * so they are audit-log noise, not history worth keeping.
   */
  async deleteVehicle(id: string, actor: Actor) {
    const vehicle = await this.prisma.vehicle.findUnique({
      where: { id },
      include: {
        _count: { select: { assignments: true, expenses: true, carRequests: true, ferryTrips: true } },
        assignments: { select: { id: true, requestId: true, request: { select: { status: true } } } },
      },
    });
    if (!vehicle) throw new NotFoundException('Vehicle not found');

    const expenses = vehicle._count.expenses;
    const ferryTrips = vehicle._count.ferryTrips;
    const live = vehicle.assignments.filter((a) => !['CANCELLED', 'REJECTED'].includes(a.request.status));
    const deadAssignmentIds = vehicle.assignments.filter((a) => ['CANCELLED', 'REJECTED'].includes(a.request.status)).map((a) => a.id);
    if (expenses > 0 || live.length > 0 || vehicle._count.carRequests > 0 || ferryTrips > 0) {
      const used = expenses + live.length + vehicle._count.carRequests + ferryTrips;
      throw new BadRequestException(
        `Cannot delete ${vehicle.vehicleNo}: it has ${used} related record(s) (assignments/expenses/requests/ferry trips). Set it to OUT_OF_SERVICE instead to keep history intact.`,
      );
    }

    try {
      await this.prisma.$transaction([
        // drop only the CANCELLED/REJECTED-only leftovers, then the vehicle itself
        ...(deadAssignmentIds.length
          ? [this.prisma.carAssignment.deleteMany({ where: { id: { in: deadAssignmentIds } } })]
          : []),
        this.prisma.vehicle.delete({ where: { id } }),
      ]);
    } catch (e) {
      // a ferry trip (or assignment) opened between the count above and the delete
      // still holds a RESTRICT foreign key — same advice instead of a 500
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2003') {
        throw new BadRequestException(
          `Cannot delete ${vehicle.vehicleNo}: a related record appeared while deleting. Set it to OUT_OF_SERVICE instead to keep history intact.`,
        );
      }
      throw e;
    }
    // the rows cascade with the vehicle — the files have to go explicitly
    await this.vehiclePhotos?.purge(id);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'VEHICLE_DELETED', module: 'FLEET', recordId: id,
      oldValue: { vehicleNo: vehicle.vehicleNo, droppedCancelledAssignments: deadAssignmentIds.length },
    });
    return { ok: true, droppedCancelledAssignments: deadAssignmentIds.length };
  }

  // ---------- drivers ----------
  /**
   * Drivers busy over a window (IN_PROGRESS assignments overlapping it and not
   * yet "Back at Office") — CarPanel and the Telegram picker both exclude them.
   */
  async busyDriverIds(start: Date, end: Date): Promise<string[]> {
    const [windows, held, returning, ferries] = await Promise.all([
      this.prisma.carRequest.findMany({
        where: {
          status: 'IN_PROGRESS',
          driverId: { not: null },
          startDate: { lt: end },
          endDate: { gt: start },
          assignment: { releasedAt: null, driverBackAtOfficeAt: null },
        },
        select: { driverId: true },
      }),
      // window logic cannot see a held ride — its window is already in the past,
      // yet the driver is provably still on the road
      this.prisma.carAssignment.findMany({ where: outOnRoadWhere, select: { driverId: true } }),
      openReturnLegDriverIds(this.prisma).then((ids) => ids.map((driverId) => ({ driverId }))),
      openFerryDriverIds(this.prisma).then((ids) => ids.map((driverId) => ({ driverId }))),
    ]);
    const rows = [...windows, ...held, ...returning, ...ferries];
    return [...new Set(rows.map((r) => r.driverId).filter(Boolean) as string[])];
  }

  /**
   * Driver list with EFFECTIVE status — same window rule as listVehicles:
   * ON_TRIP in the DB can mean "booked for a LATER trip" (assign() flips it at
   * assignment time). ON_LEAVE / INACTIVE are physical/administrative states and
   * stay; a driver whose booked window covers now shows ON_TRIP, otherwise
   * AVAILABLE even when the DB still says ON_TRIP for a future ride.
   */
  async listDrivers(status?: DriverStatus, now: Date = new Date()) {
    // telegramBindCode deliberately excluded — it is a linking secret (see listTelegramBindings)
    const rows = await this.prisma.driver.findMany({
      where: status ? { status } : undefined,
      orderBy: { name: 'asc' },
      select: {
        id: true, name: true, phone: true, licenseNo: true, licenseExpiry: true,
        status: true, notes: true, telegramChatId: true, telegramUsername: true, createdAt: true, updatedAt: true,
        departmentId: true,
        department: { select: { id: true, code: true, name: true } },
        vehicles: { select: { vehicleNo: true } },
        employee: { select: { id: true, employeeNo: true, fullName: true } },
        absences: { where: { status: 'ACTIVE', endsAt: { gt: now } }, select: { startsAt: true, endsAt: true, reason: true } },
      },
    });
    const live = await this.prisma.carRequest.findMany({
      where: {
        request: { status: { in: ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'] as never[] } },
        startDate: { lte: now },
        endDate: { gte: now },
        driverId: { not: null },
      },
      select: { driverId: true },
    });
    const onRoad = new Set(live.map((r) => r.driverId as string));
    // same rule as vehicles: a STARTED trip, or a ride that never came back,
    // keeps the driver ON_TRIP until the close-out — window or not
    const liveRides = await this.prisma.carAssignment.findMany({
      where: liveRideWhere,
      select: { driverId: true, estimatedReturnAt: true, trip: { select: { status: true } } },
    });
    const returningDrivers = await openReturnLegDriverIds(this.prisma);
    const onRide = new Set([...liveRides.map((t) => t.driverId).filter(Boolean) as string[], ...returningDrivers]);
    // driver → live ⏰ ETA (only when the ETA is still in the future — an expired
    // one means the driver is overdue, which the escalations already surface)
    const etaByDriver = new Map(
      liveRides
        .filter((t) => t.trip?.status === 'STARTED' && t.driverId && t.estimatedReturnAt && t.estimatedReturnAt > now)
        .map((t) => [t.driverId as string, t.estimatedReturnAt as Date]),
    );
    return rows.map((d) => ({
      ...d,
      status: onRoad.has(d.id) || onRide.has(d.id)
        ? 'ON_TRIP'
        : d.status === 'ON_TRIP'
          ? 'AVAILABLE'
          : d.status,
      // VMS spec §6.3 — driver licence expiry (spec puts licences on the driver record)
      licenseExpiryStatus: expiryStatus(d.licenseExpiry, now),
      ...(etaByDriver.has(d.id) ? { activeEta: etaByDriver.get(d.id) } : {}),
    }));
  }

  // ---------- document expiry alerts (VMS spec §6.3–6.4) ----------

  /** Currently non-VALID document expiries for the dashboard card and the
   *  daily sweep: document-register records (Phase B) + the legacy vehicle
   *  registration/insurance columns + driver licences. A legacy column is
   *  suppressed as soon as a current register record covers the same code —
   *  the register rows backfilled by migration 53 carry the same dates, and
   *  the two would otherwise alert twice (different dedup keys). Sorted
   *  EXPIRED → DUE_TODAY → UPCOMING, then by date. */
  async expiryAlerts(now: Date = new Date()): Promise<ExpiryAlert[]> {
    const [vehicles, drivers, docRows] = await Promise.all([
      this.prisma.vehicle.findMany({ select: { id: true, vehicleNo: true, registrationExpiry: true, insuranceExpiry: true } }),
      this.prisma.driver.findMany({ select: { id: true, name: true, licenseExpiry: true } }),
      // current (non-superseded) register records with a date — §6.2/§6.4:
      // a renewal supersedes the old row, which closes its reminders
      this.prisma.vehicleDocument.findMany({
        where: { supersededById: null, expiryDate: { not: null } },
        select: {
          id: true, vehicleId: true, expiryDate: true,
          documentType: { select: { code: true, name: true, warningDays: true } },
          vehicle: { select: { vehicleNo: true } },
        },
      }),
    ]);
    const rows: ExpiryAlert[] = [];
    const push = (kind: ExpiryAlert['kind'], id: string, label: string, doc: string, docLabel: string, expiry: Date | null, thresholds?: readonly number[]) => {
      const status = expiryStatus(expiry, now);
      if (expiry && status && status !== 'VALID') {
        rows.push({ kind, id, label, doc, docLabel, expiry, status, daysLeft: daysUntilExpiry(expiry, now), ...(thresholds?.length ? { thresholds } : {}) });
      }
    };
    // Phase B register records first — they mark their vehicle+code as "covered"
    const registerBacked = new Set<string>();
    for (const r of docRows) {
      registerBacked.add(`${r.vehicleId}:${r.documentType.code}`);
      push('DOCUMENT', r.id, r.vehicle.vehicleNo, r.documentType.code, r.documentType.name, r.expiryDate, r.documentType.warningDays);
    }
    for (const v of vehicles) {
      // legacy Phase A columns — only while no register record covers them
      if (!registerBacked.has(`${v.id}:REGISTRATION`)) push('VEHICLE', v.id, v.vehicleNo, 'registration', 'Vehicle registration', v.registrationExpiry);
      if (!registerBacked.has(`${v.id}:INSURANCE`)) push('VEHICLE', v.id, v.vehicleNo, 'insurance', 'Motor insurance', v.insuranceExpiry);
    }
    for (const d of drivers) {
      push('DRIVER', d.id, d.name, 'license', 'Driver license', d.licenseExpiry);
    }
    const rank: Record<ExpiryAlert['status'], number> = { EXPIRED: 0, DUE_TODAY: 1, UPCOMING: 2 };
    return rows.sort((a, b) => rank[a.status] - rank[b.status] || a.expiry.getTime() - b.expiry.getTime());
  }

  /** Daily document-expiry sweep — 08:30 business-local (spec §6.4 "daily
   *  scheduled job… configured timezone"). The backend container runs with
   *  TZ=Asia/Yangon (compose.yaml), so node-cron evaluates the schedule on
   *  Yangon wall-clock time — '30 8 * * *' = 08:30 Asia/Yangon. Alerts on
   *  EXPIRED / DUE_TODAY and on the 30/14/7/1-day thresholds exactly once each
   *  per recipient (Notification.dedupeKey), delivered in-app + Telegram via the
   *  shared notification service. Dashboard stays the source of truth if
   *  Telegram delivery fails (mirrors are best-effort by design). */
  @Cron('30 8 * * *')
  async dailyExpiryAlerts() {
    return this.runExpiryAlerts();
  }

  /** Sweep body — exported as a plain method so tests can drive `now`. */
  async runExpiryAlerts(now: Date = new Date()) {
    const alerts = (await this.expiryAlerts(now)).filter(
      // register records may carry per-type thresholds (§6.2/§6.3); the Phase A
      // columns and licences fall back to the global 30/14/7/1 defaults
      (a) => a.status !== 'UPCOMING' || (a.thresholds ?? (EXPIRY_WARNING_DAYS as readonly number[])).includes(a.daysLeft),
    );
    if (alerts.length === 0) return { alerts: 0, recipients: 0, sent: 0 };
    // spec §6.4 recipients: fleet coordinators/managers — resolved server-side
    // from the permission, never from a client-supplied list
    const recipients = await this.permissions.usersWithPermissions([PERMISSIONS.FLEET_MANAGE]);
    if (recipients.length === 0) return { alerts: alerts.length, recipients: 0, sent: 0 };
    const keys = alerts.flatMap((a) => recipients.map((u) => `${alertKey(a)}:${u}`));
    const existing = new Set(
      (await this.prisma.notification.findMany({ where: { dedupeKey: { in: keys } }, select: { dedupeKey: true } }))
        .map((n) => n.dedupeKey as string),
    );
    let sent = 0;
    for (const a of alerts) {
      const expTpl = await resolveDriverTemplates(this.notifications);
      const title = a.kind === 'DRIVER'
        ? fillTemplate(expTpl.fleetExpiryDriverTitle, { label: a.label })
        : fillTemplate(expTpl.fleetExpiryDocTitle, { docLabel: a.docLabel, label: a.label });
      const when = a.status === 'EXPIRED' ? expTpl.fleetExpiryWhenExpired
        : a.status === 'DUE_TODAY' ? expTpl.fleetExpiryWhenToday
        : fillTemplate(expTpl.fleetExpiryWhenInDays, { days: a.daysLeft });
      const body = fillTemplate(expTpl.fleetExpiryBody, { docLabel: a.docLabel, label: a.label, when, date: ymd(a.expiry) });
      for (const userId of recipients) {
        const dedupeKey = `${alertKey(a)}:${userId}`;
        if (existing.has(dedupeKey)) continue;
        try {
          await this.notifications.notify({ userId, type: 'VEHICLE_DOC_EXPIRY', title, body, link: '/fleet', dedupeKey });
          sent++;
        } catch (e) {
          // unique-index race (another instance sent it first) = already done
          this.logger.warn(`expiry alert skipped for ${userId}: ${(e as Error).message}`);
        }
      }
    }
    return { alerts: alerts.length, recipients: recipients.length, sent };
  }

  /** Telegram binding state per driver — bind codes are admin-only (fleet.manage). */
  listTelegramBindings() {
    return this.prisma.driver.findMany({
      select: { id: true, telegramChatId: true, telegramBindCode: true },
    });
  }

  /** Regenerate the Telegram bind code for a driver — the driver then sends
   *  "/start <code>" to the AMS bot to link their chat. Unlinks any previous chat. */
  async regenerateBindCode(id: string, actor: Actor) {
    const driver = await this.prisma.driver.findUnique({ where: { id } });
    if (!driver) throw new NotFoundException('Driver not found');
    const code = await this.telegram.regenerateBindCode(id);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'DRIVER_BIND_CODE_GENERATED', module: 'FLEET', recordId: id,
      newValue: { driver: driver.name },
    });
    return { code };
  }

  async createDriver(data: { name: string; phone?: string; licenseNo?: string; licenseExpiry?: string; notes?: string; employeeId?: string; departmentId?: string }, actor: Actor) {
    if (data.departmentId) await this.assertDepartment(data.departmentId);
    const driver = await this.prisma.driver.create({
      data: {
        name: data.name,
        phone: data.phone,
        licenseNo: data.licenseNo,
        licenseExpiry: data.licenseExpiry ? new Date(data.licenseExpiry) : undefined,
        notes: data.notes,
        employeeId: data.employeeId || undefined,
        departmentId: data.departmentId || undefined,
      },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'DRIVER_CREATED', module: 'FLEET', recordId: driver.id,
      newValue: { name: driver.name },
    });
    return driver;
  }

  async updateDriver(id: string, data: {
    name?: string; phone?: string | null; licenseNo?: string | null; licenseExpiry?: string | null;
    status?: string; notes?: string; departmentId?: string | null;
  }, actor: Actor) {
    return this.updateDriverCore(id, data, actor);
  }

  /** A driver's department must exist — the FK would only say so as a 500. */
  private async assertDepartment(id: string) {
    const dept = await this.prisma.department.findUnique({ where: { id }, select: { id: true } });
    if (!dept) throw new BadRequestException('Department not found');
  }

  /** Link this driver to an employee record (driver = a staff member). */
  async linkEmployee(id: string, employeeId: string, actor: Actor) {
    const employee = await this.prisma.employee.findUnique({ where: { id: employeeId } });
    if (!employee) throw new NotFoundException('Employee not found');
    const clash = await this.prisma.driver.findFirst({ where: { employeeId, id: { not: id } } });
    if (clash) throw new ConflictException(`Employee ${employee.fullName} is already linked to driver "${clash.name}" — unlink that one first`);
    const driver = await this.prisma.driver.update({
      where: { id },
      data: { employeeId },
      include: { employee: { select: { id: true, employeeNo: true, fullName: true } } },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'DRIVER_EMPLOYEE_LINKED', module: 'FLEET', recordId: id,
      newValue: { driver: driver.name, employee: employee.fullName, employeeNo: employee.employeeNo },
    });
    return driver;
  }

  /** Remove the driver ↔ employee link. */
  async unlinkEmployee(id: string, actor: Actor) {
    const driver = await this.prisma.driver.findUnique({ where: { id } });
    if (!driver) throw new NotFoundException('Driver not found');
    if (!driver.employeeId) throw new BadRequestException('This driver has no employee link');
    const updated = await this.prisma.driver.update({
      where: { id },
      data: { employeeId: null },
      include: { employee: { select: { id: true, employeeNo: true, fullName: true } } },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'DRIVER_EMPLOYEE_UNLINKED', module: 'FLEET', recordId: id,
      oldValue: { driver: driver.name, employeeId: driver.employeeId },
    });
    return updated;
  }

  /**
   * Correlated assignment history for a linked driver+employee pair —
   * assignments made under EITHER record appear once, merged by time.
   */
  /**
   * What the drivers forgot in the current Yangon week / month / year: the three
   * Telegram stamps, and the odometer (photo *and* kilo, at both ends).
   *
   * Only finished trips count — an assignment still on the road has no "Back at
   * office" to miss yet, and counting it would read as a driver fault.
   */
  async driverMisses(range: 'week' | 'month' | 'year', now: Date = new Date()) {
    // A trip assigned before the first Telegram stamp could not have one —
    // counting it would blame a driver for a button that did not exist yet.
    const stampSince = await this.telegramStampSince();
    const periodStart = this.yangonPeriodStart(range, now);
    const from = stampSince && stampSince > periodStart ? stampSince : periodStart;
    // Phase 7 (Q4/Q8/Q14): leg mode counts each ACTIVE-odometer leg with its
    // own driver stamps; flag off keeps the assignment projection path.
    const useLeg = await legModelEnabled(this.prisma);
    const missesSelect = {
      driverId: true,
      driver: { select: { id: true, name: true, department: { select: { name: true } } } },
      driverNotedAt: true,
      driverArrivedAt: true,
      driverBackAtOfficeAt: true,
      startOdoKm: true,
      startOdoPhoto: true,
      endOdoKm: true,
      endOdoPhoto: true,
    };
    const rows: any[] = await (useLeg
      ? this.prisma.carTripLeg.findMany({
          where: {
            assignedAt: { gte: from },
            odoStatus: 'ACTIVE',
            // A cancelled or rejected request never happened, whatever its leg
            // row says — excluded outright, not only by the positive test below.
            request: { is: { status: { notIn: ['CANCELLED', 'REJECTED'] } } },
            // A trip that actually ran: its request completed, or the leg itself
            // was started and closed.
            OR: [
              { request: { status: 'COMPLETED' } },
              { status: 'COMPLETED' },
            ],
          },
          select: missesSelect,
        })
      : this.prisma.carAssignment.findMany({
          where: {
            assignedAt: { gte: from },
            // A cancelled or rejected request never happened, whatever its trip row
            // says — 5 cancelled rides on this lot even carry a stray stamp. Excluded
            // outright, not only by the positive test below.
            request: { is: { status: { notIn: ['CANCELLED', 'REJECTED'] } } },
            // A trip that actually ran: its request completed, or the trip itself was
            // started and closed. releasedAt is NOT the test — cancelled and rejected
            // requests carry it too, and a ride that never happened has no stamps to
            // miss.
            OR: [
              { request: { status: 'COMPLETED' } },
              { trip: { status: 'COMPLETED' } },
              { trip: { completedAt: { not: null } } },
            ],
          },
          select: missesSelect,
        }));

    type Bucket = {
      id: string; name: string; department: string | null; trips: number;
      missedNoted: number; missedReady: number; missedBack: number;
      missedOdoStart: number; missedOdoEnd: number;
    };
    const byDriver = new Map<string, Bucket>();
    const totals = { trips: 0, missedNoted: 0, missedReady: 0, missedBack: 0, missedOdoStart: 0, missedOdoEnd: 0 };

    for (const a of rows) {
      if (!a.driver) continue; // nobody assigned — not a driver fault
      const bucket: Bucket = byDriver.get(a.driver.id) ?? {
        id: a.driver.id, name: a.driver.name, department: a.driver.department?.name ?? null,
        trips: 0, missedNoted: 0, missedReady: 0, missedBack: 0, missedOdoStart: 0, missedOdoEnd: 0,
      };
      bucket.trips += 1;
      totals.trips += 1;
      if (!a.driverNotedAt) { bucket.missedNoted += 1; totals.missedNoted += 1; }
      if (!a.driverArrivedAt) { bucket.missedReady += 1; totals.missedReady += 1; }
      if (!a.driverBackAtOfficeAt) { bucket.missedBack += 1; totals.missedBack += 1; }
      // a reading is evidence only with the photo *and* the number
      if (a.startOdoKm == null || !a.startOdoPhoto) { bucket.missedOdoStart += 1; totals.missedOdoStart += 1; }
      if (a.endOdoKm == null || !a.endOdoPhoto) { bucket.missedOdoEnd += 1; totals.missedOdoEnd += 1; }
      byDriver.set(a.driver.id, bucket);
    }

    const drivers = [...byDriver.values()]
      .map((d) => ({
        ...d,
        missed: d.missedNoted + d.missedReady + d.missedBack + d.missedOdoStart + d.missedOdoEnd,
      }))
      .sort((a, b) => b.missed - a.missed || a.name.localeCompare(b.name));

    return { range, from, stampSince, to: now, totals, drivers };
  }

  /** Timestamp of the very first Telegram driver stamp in this database. */
  private async telegramStampSince(): Promise<Date | null> {
    const [noted, ready, back] = await Promise.all([
      this.prisma.carAssignment.findFirst({
        where: { driverNotedAt: { not: null } },
        orderBy: { driverNotedAt: 'asc' },
        select: { driverNotedAt: true },
      }),
      this.prisma.carAssignment.findFirst({
        where: { driverArrivedAt: { not: null } },
        orderBy: { driverArrivedAt: 'asc' },
        select: { driverArrivedAt: true },
      }),
      this.prisma.carAssignment.findFirst({
        where: { driverBackAtOfficeAt: { not: null } },
        orderBy: { driverBackAtOfficeAt: 'asc' },
        select: { driverBackAtOfficeAt: true },
      }),
    ]);
    const times = [noted?.driverNotedAt, ready?.driverArrivedAt, back?.driverBackAtOfficeAt]
      .filter((d): d is Date => !!d)
      .map((d) => d.getTime());
    return times.length ? new Date(Math.min(...times)) : null;
  }

  /** Yangon has no DST, so +6:30 is exact and the calendar period is arithmetic. */
  private yangonPeriodStart(range: 'week' | 'month' | 'year', now: Date) {
    const OFFSET = 6.5 * 60 * 60 * 1000;
    const shifted = new Date(now.getTime() + OFFSET);
    const y = shifted.getUTCFullYear();
    let m = shifted.getUTCMonth();
    let d = shifted.getUTCDate();
    if (range === 'week') d -= (shifted.getUTCDay() + 6) % 7; // Monday-first week
    else if (range === 'month') d = 1;
    else { m = 0; d = 1; }
    return new Date(Date.UTC(y, m, d) - OFFSET);
  }

  async correlatedHistory(id: string) {
    const driver = await this.prisma.driver.findUnique({
      where: { id },
      include: { employee: { select: { id: true, employeeNo: true, fullName: true } } },
    });
    if (!driver) throw new NotFoundException('Driver not found');
    // correlate via the employee's system-user account (their submitted car requests)
    const empUserId = (await this.prisma.employee.findUnique({ where: { id: driver.employeeId ?? '00000000-0000-0000-0000-000000000000' }, select: { userId: true } }))?.userId;
    const carReqIds = empUserId
      ? (await this.prisma.carRequest.findMany({ where: { request: { requesterId: empUserId } }, select: { requestId: true } })).map((c) => c.requestId)
      : [];
    const where: Prisma.CarAssignmentWhereInput = carReqIds.length
      ? { OR: [{ driverId: id }, { requestId: { in: carReqIds } }] }
      : { driverId: id };
    const rows = await this.prisma.carAssignment.findMany({
      where,
      orderBy: { assignedAt: 'desc' },
      take: 50,
      include: {
        vehicle: { select: { vehicleNo: true, brandModel: true } },
        driver: { select: { id: true, name: true } },
        request: {
          select: { docNumber: true, status: true, requester: { select: { fullName: true } } },
        },
        tripLegs: {
          orderBy: { seq: 'asc' },
          include: {
            vehicle: { select: { vehicleNo: true, brandModel: true } },
            driver: { select: { id: true, name: true } },
          },
        },
      },
    });
    return {
      driver: { id: driver.id, name: driver.name },
      employee: driver.employee,
      assignments: rows.map((a) => ({
        id: a.id,
        assignedAt: a.assignedAt,
        docNumber: a.request.docNumber,
        requester: a.request.requester.fullName,
        vehicle: a.vehicle.vehicleNo,
        brandModel: a.vehicle.brandModel,
        status: a.request.status,
        driver: a.driver?.name ?? null,
        driverNotedAt: a.driverNotedAt,
        driverArrivedAt: a.driverArrivedAt,
        driverBackAtOfficeAt: a.driverBackAtOfficeAt,
        /** dashboard readings — the desk's trip distance is end − start */
        startKm: a.startOdoKm,
        endKm: a.endOdoKm,
        /** true when this row exists because of the employee link, not the driver */
        viaEmployee: a.driverId !== id,
        /** every leg of this request (vehicle/driver change, handover) in seq order */
        legs: (a.tripLegs ?? []).map((l: any) => ({
          id: l.id,
          seq: l.seq,
          status: l.status,
          odoStatus: l.odoStatus,
          vehicle: l.vehicle?.vehicleNo ?? null,
          brandModel: l.vehicle?.brandModel ?? null,
          driver: l.driver?.name ?? null,
          assignedAt: l.assignedAt,
          driverNotedAt: l.driverNotedAt,
          driverArrivedAt: l.driverArrivedAt,
          departedAt: l.departedAt,
          driverBackAtOfficeAt: l.driverBackAtOfficeAt,
          startKm: l.startOdoKm,
          endKm: l.endOdoKm,
        })),
      })),
    };
  }

  private async updateDriverCore(id: string, data: {
    name?: string; phone?: string | null; licenseNo?: string | null; licenseExpiry?: string | null;
    status?: string; notes?: string; departmentId?: string | null;
  }, actor: Actor) {
    const driver = await this.prisma.driver.findUnique({ where: { id } });
    if (!driver) throw new NotFoundException('Driver not found');
    if (data.departmentId) await this.assertDepartment(data.departmentId);

    const updated = await this.prisma.driver.update({
      where: { id },
      data: {
        name: data.name,
        // null clears ("blank"), undefined leaves unchanged
        phone: data.phone === null ? null : data.phone,
        licenseNo: data.licenseNo === null ? null : data.licenseNo,
        // null clears the date, undefined leaves it unchanged
        licenseExpiry: data.licenseExpiry === null ? null : data.licenseExpiry ? new Date(data.licenseExpiry) : undefined,
        status: data.status as DriverStatus | undefined,
        notes: data.notes,
        // null clears the department, undefined leaves it unchanged
        departmentId: data.departmentId === null ? null : data.departmentId,
      },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'DRIVER_UPDATED', module: 'FLEET', recordId: id,
      oldValue: { status: driver.status, departmentId: driver.departmentId },
      newValue: { status: updated.status, departmentId: updated.departmentId },
    });
    return updated;
  }

  /**
   * Delete a driver.
   * Real trip history (assignments, requests, leave, ferry trips) still BLOCKS
   * deletion — suggest INACTIVE instead. Vehicle links (vehicles.driverId) are
   * cleared automatically by ON DELETE SET NULL; ferry_trips.driverId is
   * RESTRICT, so it has to be counted here (see the try/catch below). Assignments whose request ended CANCELLED/REJECTED never became
   * a ride and are cleaned up in the same transaction (same rule as vehicles).
   */
  async deleteDriver(id: string, actor: Actor) {
    const driver = await this.prisma.driver.findUnique({
      where: { id },
      include: {
        _count: { select: { carRequests: true, carAssignments: true, absences: true, ferryTrips: true } },
        carAssignments: { select: { id: true, request: { select: { status: true } } } },
      },
    });
    if (!driver) throw new NotFoundException('Driver not found');

    const live = driver.carAssignments.filter((a) => !['CANCELLED', 'REJECTED'].includes(a.request.status));
    const deadAssignmentIds = driver.carAssignments.filter((a) => ['CANCELLED', 'REJECTED'].includes(a.request.status)).map((a) => a.id);
    if (live.length > 0 || driver._count.carRequests > 0 || driver._count.absences > 0 || driver._count.ferryTrips > 0) {
      const used = live.length + driver._count.carRequests + driver._count.absences + driver._count.ferryTrips;
      throw new BadRequestException(
        `Cannot delete ${driver.name}: ${used} related trip record(s) exist (incl. ferry trips). Set status to INACTIVE instead to keep history intact.`,
      );
    }

    try {
      await this.prisma.$transaction([
        ...(deadAssignmentIds.length
          ? [this.prisma.carAssignment.deleteMany({ where: { id: { in: deadAssignmentIds } } })]
          : []),
        this.prisma.driver.delete({ where: { id } }),
      ]);
    } catch (e) {
      // a ferry trip opened between the count above and the delete still holds the
      // RESTRICT key — answer with the same advice instead of a 500
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2003') {
        throw new BadRequestException(
          `Cannot delete ${driver.name}: a related record appeared while deleting. Set status to INACTIVE instead to keep history intact.`,
        );
      }
      throw e;
    }
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'DRIVER_DELETED', module: 'FLEET', recordId: id,
      oldValue: { name: driver.name, droppedCancelledAssignments: deadAssignmentIds.length },
    });
    return { ok: true, droppedCancelledAssignments: deadAssignmentIds.length };
  }

  // ---------- standalone fuel fills (no trip needed) ----------

  /**
   * Fuel fills for one vehicle, oldest first, each annotated with the
   * distance driven since the previous fill — computed from the odometer
   * readings on the fills themselves (previous fill's km → this fill's km),
   * so km/L for a fill needs no re-typing. The newest fill has no distance
   * yet (it fills in when the next fill is recorded). Rows are CarExpense
   * rows of type FUEL with no trip, so they count as fleet expenses
   * everywhere FUEL already counts (weekly digest, vehicle 360).
   */
  /** Global list of standalone fuel fills (no trip) across all vehicles. */
  /** Optional inclusive YYYY-MM-DD range for the Spend list tabs (UTC days). */
  private expenseDateRange(from?: string, to?: string) {
    const parse = (value: string | undefined, label: string) => {
      if (!value) return null;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new BadRequestException(`Invalid ${label}`);
      const d = new Date(`${value}T00:00:00.000Z`);
      if (Number.isNaN(d.getTime())) throw new BadRequestException(`Invalid ${label}`);
      return d;
    };
    const gte = parse(from, 'from date');
    const lt = parse(to, 'to date');
    if (!gte && !lt) return undefined;
    return {
      ...(gte ? { gte } : {}),
      ...(lt ? { lt: new Date(lt.getTime() + 24 * 60 * 60 * 1000) } : {}),
    };
  }

  /** Optional row cap for the Spend list tabs (1–500); absent = no cap. */
  private parseListTake(take?: string | number) {
    if (take == null || take === '') return undefined;
    const n = Number(take);
    if (!Number.isInteger(n) || n < 1 || n > 500) {
      throw new BadRequestException('take must be a whole number between 1 and 500');
    }
    return n;
  }

  async listAllFuelFills(from?: string, to?: string, take?: string | number) {
    const date = this.expenseDateRange(from, to);
    const limit = this.parseListTake(take);
    // newest-first query + take keeps the cap on the latest rows; each vehicle's
    // km/L is still worked out in chronological order below
    const fills = await this.prisma.carExpense.findMany({
      where: { type: 'FUEL', tripId: null, ...(date ? { expenseDate: date } : {}) },
      orderBy: [{ expenseDate: 'desc' }, { createdAt: 'desc' }],
      ...(limit ? { take: limit } : {}),
      include: {
        vehicle: { select: { id: true, vehicleNo: true, brandModel: true, currentMileage: true } },
        createdBy: { select: { id: true, username: true, fullName: true } },
        // P2-2: the linked petty-cash row for the delete dialog
        pettyCash: { select: { id: true, code: true, amount: true, date: true, invoice: { select: { id: true, invoiceNumber: true, supplierInvoiceNumber: true } } } },
      },
    });
    const byVehicle = new Map<string, any[]>();
    for (const f of fills) {
      const vid = f.vehicleId;
      if (!byVehicle.has(vid)) byVehicle.set(vid, []);
      byVehicle.get(vid)!.push(f);
    }
    const rows: any[] = [];
    for (const [vid, group] of byVehicle) {
      let prevKm: number | null = null;
      let prevLitres = 0;
      const vehicle = group[0] && group[0].vehicle;
      const chronological = [...group].sort((a, b) => {
        const byDay = new Date(a.expenseDate).getTime() - new Date(b.expenseDate).getTime();
        if (byDay !== 0) return byDay;
        return new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime();
      });
      for (const f of chronological) {
        const km = f.odometerKm ?? null;
        const distanceKm = km != null && prevKm != null ? km - prevKm : null;
        const entry: any = {
          id: f.id,
          vehicleId: vid,
          vehicleNo: vehicle ? vehicle.vehicleNo : null,
          brandModel: vehicle ? vehicle.brandModel : null,
          expenseDate: f.expenseDate,
          litres: f.litres != null ? Number(f.litres) : null,
          amount: Number(f.amount),
          pricePerLitre: f.litres != null && Number(f.litres) > 0 ? Number(f.amount) / Number(f.litres) : null,
          description: f.description ?? null,
          odometerKm: km,
          distanceSincePrevKm: distanceKm,
          prevKmPerLitre: null,
          recordedBy: f.createdBy ? (f.createdBy.fullName || f.createdBy.username) : null,
          recordedById: f.createdBy ? f.createdBy.id : null,
          pettyCash: f.pettyCash
            ? { id: f.pettyCash.id, code: f.pettyCash.code, amount: Number(f.pettyCash.amount), date: f.pettyCash.date, invoice: f.pettyCash.invoice ? { id: f.pettyCash.invoice.id, invoiceNumber: f.pettyCash.invoice.invoiceNumber, supplierInvoiceNumber: f.pettyCash.invoice.supplierInvoiceNumber } : null }
            : null,
        };
        if (distanceKm != null && prevLitres > 0) entry.prevKmPerLitre = distanceKm / prevLitres;
        prevKm = km;
        prevLitres = f.litres != null ? Number(f.litres) : 0;
        rows.push(entry);
      }
    }
    rows.sort((a, b) => new Date(b.expenseDate).getTime() - new Date(a.expenseDate).getTime());
    return rows;
  }

  /** Global list of standalone vehicle repairs (no trip) across all vehicles. */
  async listAllVehicleRepairs(from?: string, to?: string, take?: string | number) {
    const date = this.expenseDateRange(from, to);
    const limit = this.parseListTake(take);
    const rows = await this.prisma.carExpense.findMany({
      where: { type: "REPAIR", tripId: null, ...(date ? { expenseDate: date } : {}) },
      orderBy: [{ expenseDate: "desc" }, { createdAt: "desc" }],
      ...(limit ? { take: limit } : {}),
      include: {
        vehicle: { select: { vehicleNo: true } },
        createdBy: { select: { id: true, username: true, fullName: true } },
        // P2-2: the linked petty-cash row for the delete dialog
        pettyCash: { select: { id: true, code: true, amount: true, date: true, invoice: { select: { id: true, invoiceNumber: true, supplierInvoiceNumber: true } } } },
      },
    });
    return rows.map((r: any) => ({
      id: r.id,
      vehicleId: r.vehicleId,
      vehicleNo: r.vehicle?.vehicleNo ?? null,
      expenseDate: r.expenseDate,
      amount: Number(r.amount),
      odometerKm: r.odometerKm != null ? Number(r.odometerKm) : null,
      description: r.description ?? null,
      recordedBy: r.createdBy ? (r.createdBy.fullName || r.createdBy.username) : null,
      recordedById: r.createdBy ? r.createdBy.id : null,
      pettyCash: r.pettyCash
        ? { id: r.pettyCash.id, code: r.pettyCash.code, amount: Number(r.pettyCash.amount), date: r.pettyCash.date, invoice: r.pettyCash.invoice ? { id: r.pettyCash.invoice.id, invoiceNumber: r.pettyCash.invoice.invoiceNumber, supplierInvoiceNumber: r.pettyCash.invoice.supplierInvoiceNumber } : null }
        : null,
    }));
  }

  async listVehicleFuelFills(vehicleId: string) {
    const vehicle = await this.prisma.vehicle.findUnique({
      where: { id: vehicleId },
      select: { id: true, vehicleNo: true, currentMileage: true },
    });
    if (!vehicle) throw new NotFoundException('Vehicle not found');
    const fills = await this.prisma.carExpense.findMany({
      where: { vehicleId, type: 'FUEL', tripId: null },
      orderBy: [{ expenseDate: 'asc' }, { createdAt: 'asc' }],
      include: { pettyCash: { select: { id: true, code: true, amount: true, date: true } } },
    });
    let prevKm: number | null = null;
    let prevLitres = 0;
    const rows = fills.map((f) => {
      const km = f.odometerKm ?? null;
      const distanceKm = km != null && prevKm != null ? km - prevKm : null;
      const entry = {
        id: f.id,
        expenseDate: f.expenseDate,
        litres: f.litres != null ? Number(f.litres) : null,
        amount: Number(f.amount),
        pricePerLitre: f.litres != null && Number(f.litres) > 0 ? Number(f.amount) / Number(f.litres) : null,
        description: f.description ?? null,
        odometerKm: km,
        distanceSincePrevKm: distanceKm,
        /** km per litre of the PREVIOUS fill — the fuel it burned to get here */
        prevKmPerLitre: null as number | null,
        /** P2-2: the linked petty-cash row shown in the remove dialog */
        pettyCash: (f as any).pettyCash
          ? {
              id: (f as any).pettyCash.id,
              code: (f as any).pettyCash.code,
              amount: Number((f as any).pettyCash.amount),
              date: (f as any).pettyCash.date,
            }
          : null,
      };
      if (distanceKm != null && prevLitres > 0) entry.prevKmPerLitre = distanceKm / prevLitres;
      prevKm = km;
      prevLitres = f.litres != null ? Number(f.litres) : 0;
      return entry;
    });
    return { vehicle, fills: rows };
  }

  /**
   * Standalone repairs for one vehicle (no trip) — used by the per-vehicle
   * repairs view. Each row carries its linked petty-cash row (P2-2) so the
   * delete dialog can show it.
   */
  async listVehicleRepairs(vehicleId: string) {
    const vehicle = await this.prisma.vehicle.findUnique({
      where: { id: vehicleId },
      select: { id: true, vehicleNo: true, currentMileage: true },
    });
    if (!vehicle) throw new NotFoundException('Vehicle not found');
    const rows = await this.prisma.carExpense.findMany({
      where: { vehicleId, type: 'REPAIR', tripId: null },
      orderBy: [{ expenseDate: 'desc' }, { createdAt: 'desc' }],
      include: {
        createdBy: { select: { id: true, username: true, fullName: true } },
        // Q1 parity with the global repairs list: the linked supplier invoice
        // travels with the petty-cash row (mapped below)
        pettyCash: { select: { id: true, code: true, amount: true, date: true, invoice: { select: { id: true, invoiceNumber: true, supplierInvoiceNumber: true } } } },
      },
    });
    const repairs = rows.map((r: any) => ({
      id: r.id,
      expenseDate: r.expenseDate,
      amount: Number(r.amount),
      odometerKm: r.odometerKm != null ? Number(r.odometerKm) : null,
      description: r.description ?? null,
      recordedBy: r.createdBy ? (r.createdBy.fullName || r.createdBy.username) : null,
      recordedById: r.createdBy ? r.createdBy.id : null,
      pettyCash: r.pettyCash
        ? { id: r.pettyCash.id, code: r.pettyCash.code, amount: Number(r.pettyCash.amount), date: r.pettyCash.date, invoice: r.pettyCash.invoice ? { id: r.pettyCash.invoice.id, invoiceNumber: r.pettyCash.invoice.invoiceNumber, supplierInvoiceNumber: r.pettyCash.invoice.supplierInvoiceNumber } : null }
        : null,
    }));
    return { vehicle, repairs };
  }

  /**
   * Record one standalone fuel fill for a vehicle — no trip required.
   * Date + litres + amount (price) are required; the odometer reading is
   * optional but recommended: the distance to the next fill (and its km/L)
   * is derived from it. Stores a FUEL CarExpense with no trip so the fill
   * counts in fleet expense totals automatically. Raises the vehicle's
   * currentMileage to the reading when it is ahead (never lowers it).
   */
  async addVehicleFuelFill(
    vehicleId: string,
    data: { litres: number; amount: number; expenseDate?: string; odometerKm?: number; description?: string; allowDuplicate?: boolean },
    actor: Actor,
    opts?: { withPettyCash?: boolean; paidFrom?: string; payee?: string; accountId?: string; supplierId?: string },
  ) {
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: vehicleId }, select: { id: true, vehicleNo: true, currentMileage: true } });
    if (!vehicle) throw new NotFoundException('Vehicle not found');
    if (!Number.isFinite(data.litres) || data.litres <= 0) throw new BadRequestException('Litres must be a positive number');
    if (!Number.isFinite(data.amount) || data.amount <= 0) throw new BadRequestException('Amount (price) must be positive');
    const date = data.expenseDate ? new Date(data.expenseDate) : new Date();
    if (Number.isNaN(date.getTime())) throw new BadRequestException('Date must be a valid date');
    if (data.odometerKm != null && (!Number.isInteger(data.odometerKm) || data.odometerKm < 0)) {
      throw new BadRequestException('Odometer must be a whole number of kilometres');
    }
    // duplicate tripwire (mirrors the Spend Entry guard): the identical fill
    // already recorded for this vehicle — same day, litres and amount, and
    // the same odometer when both carry one — is refused before anything is
    // written. Only an exact repeat trips it; a genuinely separate fill is
    // sent again with allowDuplicate after the operator confirms.
    if (!data.allowDuplicate) {
      const sameDay = {
        expenseDate: {
          gte: new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())),
          lt: new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) + 24 * 60 * 60 * 1000),
        },
      };
      const fills = await this.prisma.carExpense.findMany({
        where: { vehicleId, type: 'FUEL', tripId: null, ...sameDay },
        select: { id: true, amount: true, litres: true, odometerKm: true },
      });
      const hit = fills.find((f) =>
        Number(f.amount) === Number(data.amount) &&
        f.litres != null && Number(f.litres) === Number(data.litres) &&
        (data.odometerKm == null || f.odometerKm == null || f.odometerKm === data.odometerKm));
      if (hit) {
        throw new ConflictException(
          `This fuel fill looks already recorded: ${Number(data.amount).toLocaleString()} on ${date.toISOString().slice(0, 10)}, ${data.litres} L, for this vehicle. ` +
          `If it is a genuinely separate fill, submit again with "allowDuplicate": true.`,
        );
      }
    }
    // guard the distance maths: a fill dated before the last one must not
    // carry a lower odometer, or km/L would go negative downstream
    if (data.odometerKm != null) {
      const last = await this.prisma.carExpense.findFirst({
        where: { vehicleId, type: 'FUEL', tripId: null, odometerKm: { not: null } },
        orderBy: [{ expenseDate: 'desc' }, { createdAt: 'desc' }],
        select: { odometerKm: true, expenseDate: true },
      });
      if (last?.odometerKm != null && date >= last.expenseDate && data.odometerKm < last.odometerKm) {
        throw new BadRequestException(
          `Odometer (${data.odometerKm.toLocaleString()} km) is less than the last fill (${last.odometerKm.toLocaleString()} km)`,
        );
      }
    }
    // Money out also leaves the petty-cash ledger (driver-chosen): the fill
    // and the EXPENSE row are written in ONE transaction so the money can
    // never be recorded without the fill, nor the fill without the money.
    // paidFrom OTHER = already paid, record the fill only.
    const paidFrom = String(opts?.paidFrom ?? 'PETTY_CASH').toUpperCase();
    const wantMoney = !!opts?.withPettyCash && paidFrom === 'PETTY_CASH';
    let pcCode: string | null = null;
    let pcSupplierName: string | null = null;
    if (opts?.withPettyCash && !['PETTY_CASH', 'OTHER'].includes(paidFrom)) {
      throw new BadRequestException('paidFrom must be PETTY_CASH or OTHER');
    }
    if (wantMoney) {
      const mine = await this.permissions.forUser(actor.userId);
      if (!mine.includes(PERMISSIONS.PETTYCASH_MANAGE)) {
        throw new ForbiddenException('Petty cash rights are needed to pay a fuel fill from petty cash');
      }
      if (!this.numbering) throw new BadRequestException('Petty cash numbering is not available');
      if (opts?.accountId) {
        const account = await this.prisma.account.findUnique({ where: { id: opts.accountId } });
        if (!account) throw new BadRequestException('Unknown account');
      }
      if (opts?.supplierId) {
        const supplier = await this.prisma.supplier.findUnique({ where: { id: opts.supplierId } });
        if (!supplier) throw new BadRequestException('Unknown supplier');
        pcSupplierName = supplier.name;
      }
      pcCode = await this.numbering.next('PC');
    }
    const writeFill = async (tx: any) => {
      // P2-1: write the money row first so the fill carries its id directly
      let pcRow: any = null;
      if (wantMoney && pcCode) {
        pcRow = await tx.pettyCashTransaction.create({
          data: {
            code: pcCode,
            date,
            type: 'EXPENSE',
            amount: new Prisma.Decimal(data.amount),
            payee: opts?.payee?.trim() || pcSupplierName || undefined,
            accountId: opts?.accountId || undefined,
            description: data.description?.trim() ? data.description.trim() : `Fuel — ${vehicle.vehicleNo} (${data.litres} L)`,
            createdById: actor.userId,
          },
        });
      }
      const f = await tx.carExpense.create({
        data: {
          vehicleId,
          tripId: null,
          type: 'FUEL',
          amount: new Prisma.Decimal(data.amount),
          litres: new Prisma.Decimal(data.litres),
          odometerKm: data.odometerKm ?? null,
          description: data.description?.trim()
            ? data.description.trim()
            : wantMoney
              ? `Fuel — ${vehicle.vehicleNo} · ${pcCode}`
              : null,
          expenseDate: date,
          createdById: actor.userId,
          pettyCashId: pcRow?.id ?? null,
        },
      });
      if (data.odometerKm != null && data.odometerKm > (vehicle.currentMileage ?? 0)) {
        await tx.vehicle.update({ where: { id: vehicleId }, data: { currentMileage: data.odometerKm } });
      }
      return { fill: f, pettyCash: pcRow };
    };
    const written = wantMoney
      ? await this.prisma.$transaction(writeFill)
      : await writeFill(this.prisma);
    const fill = written.fill;
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'VEHICLE_FUEL_ADDED', module: 'FLEET', recordId: fill.id,
      newValue: {
        vehicleId, vehicleNo: vehicle.vehicleNo,
        litres: data.litres, amount: data.amount,
        odometerKm: data.odometerKm ?? null,
        expenseDate: date.toISOString(),
        pettyCashCode: pcCode,
        pettyCashId: written.pettyCash?.id ?? null,
      },
    });
    return wantMoney ? { ...fill, pettyCash: written.pettyCash } : fill;
  }

  /**
   * Remove one standalone fuel fill (tripId null) - audited correction for a
   * fill recorded by mistake. A fill is never edited: it is deleted (with a
   * required reason, kept in the audit log) and re-entered if needed, the
   * same rule as petty-cash rows. Trip expenses are refused here - they
   * belong to the trip record. The petty-cash EXPENSE that paid for a fill
   * is NOT touched: deleting the money row is the petty-cash correction,
   * kept separate so a fill can be removed without silently rewriting the
   * float ledger (and vice versa).
   */
  async removeVehicleFuelFill(vehicleId: string, fillId: string, reason: string | undefined, actor: Actor) {
    // a non-UUID id can never name a fill - answer 404 here rather than
    // letting Prisma reject the query as an invalid uuid (500)
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(fillId)) {
      throw new NotFoundException('Fuel fill not found');
    }
    const fill = await this.prisma.carExpense.findUnique({ where: { id: fillId } });
    if (!fill || fill.vehicleId !== vehicleId || fill.type !== 'FUEL' || fill.tripId != null) {
      throw new NotFoundException('Fuel fill not found');
    }
    // one delete path for fuel and repair: same transaction, same audit shape
    return this.deleteStandaloneCarExpense(fillId, reason, actor, 'FUEL');
  }

  /**
   * Audited delete of a standalone CarExpense (fuel or repair, tripId null).
   * Used by the global Spend tabs and for orphan rows. Reason required.
   * `id` is the car_expense id. `typeFilter` (optional) restricts to FUEL/REPAIR.
   */
  private async deleteStandaloneCarExpense(id: string, reason: string | undefined, actor: Actor, typeFilter?: 'FUEL' | 'REPAIR') {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw new NotFoundException('Car expense not found');
    }
    const row = await this.prisma.carExpense.findUnique({
      where: { id },
      include: { vehicle: { select: { vehicleNo: true, currentMileage: true } } },
    });
    if (!row || row.tripId != null || (typeFilter && row.type !== typeFilter) || (row.type !== 'FUEL' && row.type !== 'REPAIR')) {
      throw new NotFoundException('Car expense not found');
    }
    const why = (reason ?? '').trim();
    if (!why) {
      throw new BadRequestException('A reason is required to delete this entry - it is kept in the audit log');
    }
    const action = row.type === 'REPAIR' ? 'VEHICLE_REPAIR_DELETED' : 'VEHICLE_FUEL_DELETED';
    // P1-1: row delete and its audit entry commit together or not at all
    await this.prisma.$transaction(async (tx: any) => {
      await tx.carExpense.delete({ where: { id } });
      // P1-10: if this reading was the one holding currentMileage up, drop it
      // back to the highest reading the car still owns (never zero it)
      if (
        row.odometerKm != null &&
        row.vehicle?.currentMileage != null &&
        row.odometerKm >= row.vehicle.currentMileage
      ) {
        const next = await this.maxRemainingOdometer(tx, row.vehicleId);
        if (next != null && next < row.vehicle.currentMileage) {
          await tx.vehicle.update({ where: { id: row.vehicleId }, data: { currentMileage: next } });
        }
      }
      await this.audit.log({
        userId: actor.userId, username: actor.username,
        action, module: 'FLEET', recordId: id,
        oldValue: {
          vehicleId: row.vehicleId,
          vehicleNo: row.vehicle?.vehicleNo ?? null,
          kind: row.type,
          pettyCashCode: pcCodeInDescription(row.description),
          pettyCashId: row.pettyCashId ?? null,
          expenseDate: row.expenseDate,
          amount: Number(row.amount),
          litres: row.litres != null ? Number(row.litres) : null,
          odometerKm: row.odometerKm ?? null,
          description: row.description ?? null,
          type: row.type,
        },
        newValue: { reason: why },
        severity: 'WARNING',
      }, tx, { rethrow: true });
    });
    return { success: true };
  }

  /**
   * Highest odometer reading the vehicle still owns after a delete: remaining
   * fuel/repair rows, trip return readings, ferry readings and trip start/end
   * mileage. Returns null when nothing remains (the caller keeps the last value).
   */
  private async maxRemainingOdometer(tx: any, vehicleId: string): Promise<number | null> {
    const maxOf = async (model: any, args: any, field: string): Promise<number | null> => {
      if (!model || typeof model.aggregate !== 'function') return null;
      const res = await model.aggregate(args);
      const value = res?._max?.[field];
      return value != null ? Number(value) : null;
    };
    const [expense, assignment, ferry, tripEnd, tripStart] = await Promise.all([
      maxOf(tx.carExpense, { where: { vehicleId, odometerKm: { not: null } }, _max: { odometerKm: true } }, 'odometerKm'),
      maxOf(tx.carAssignment, { where: { vehicleId, endOdoKm: { not: null } }, _max: { endOdoKm: true } }, 'endOdoKm'),
      maxOf(tx.ferryTrip, { where: { vehicleId, endOdoKm: { not: null } }, _max: { endOdoKm: true } }, 'endOdoKm'),
      maxOf(tx.carTrip, { where: { assignment: { vehicleId }, endMileage: { not: null } }, _max: { endMileage: true } }, 'endMileage'),
      maxOf(tx.carTrip, { where: { assignment: { vehicleId }, startMileage: { not: null } }, _max: { startMileage: true } }, 'startMileage'),
    ]);
    const readings = [expense, assignment, ferry, tripEnd, tripStart].filter((v): v is number => v != null);
    return readings.length ? Math.max(...readings) : null;
  }

  /** Audited delete of a standalone vehicle repair (per-vehicle, mirrors fuel). */
  async removeVehicleRepair(vehicleId: string, repairId: string, reason: string | undefined, actor: Actor) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(repairId)) {
      throw new NotFoundException('Vehicle repair not found');
    }
    const row = await this.prisma.carExpense.findUnique({ where: { id: repairId } });
    if (!row || row.vehicleId !== vehicleId || row.type !== 'REPAIR' || row.tripId != null) {
      throw new NotFoundException('Vehicle repair not found');
    }
    return this.deleteStandaloneCarExpense(repairId, reason, actor, 'REPAIR');
  }

  /** Audited delete of a standalone vehicle expense (fuel or repair) by id. */
  async removeVehicleExpense(id: string, reason: string | undefined, actor: Actor) {
    return this.deleteStandaloneCarExpense(id, reason, actor);
  }

  /** Vehicle 360: assignments + trips + expenses + upcoming bookings. */
  async vehicleDetail(id: string) {
    const vehicle = await this.prisma.vehicle.findUnique({
      where: { id },
      include: {
        driver: true,
        photos: { select: { id: true, kind: true, size: true, updatedAt: true }, orderBy: [{ kind: 'asc' }, { sortOrder: 'asc' }, { createdAt: 'asc' }] },
      },
    });
    if (!vehicle) throw new NotFoundException('Vehicle not found');

    const [assignments, trips, expenses, upcoming, legs] = await Promise.all([
      this.prisma.carAssignment.findMany({
        where: { vehicleId: id },
        orderBy: { assignedAt: 'desc' },
        take: 20,
        include: { request: { include: { requester: { select: { fullName: true } } } }, trip: true },
      }),
      // A convoy writes one mirror row per assignment with the same numbers and a
      // shared group id, so a 360 would list the same trip twice. Collapse each
      // group to its newest row (rows arrive newest-first); solo trips stay.
      this.prisma.carTrip.findMany({
        where: { assignment: { vehicleId: id } },
        orderBy: { createdAt: 'desc' },
        take: 40,
        include: { assignment: { select: { carRequest: { select: { sharedTripId: true } } } } },
      }).then((rows) => collapseConvoyTrips(rows)),
      this.prisma.carExpense.findMany({
        where: { vehicleId: id },
        orderBy: { expenseDate: 'desc' },
        take: 20,
        include: { pettyCash: { select: { id: true, code: true, amount: true, date: true } } },
      }),
      this.prisma.carRequest.findMany({
        where: {
          vehicleId: id,
          startDate: { gte: new Date() },
          status: { in: ['APPROVED', 'PENDING_APPROVAL'] },
        },
        orderBy: { startDate: 'asc' },
        take: 10,
        include: { request: { select: { docNumber: true } } },
      }),
      // every leg driven by this vehicle (incl. superseded/released legs) so the
      // vehicle 360 shows full leg history, not only the active-leg projection.
      this.prisma.carTripLeg.findMany({
        where: { vehicleId: id },
        orderBy: { assignedAt: 'desc' },
        take: 50,
        include: {
          request: { select: { docNumber: true } },
          driver: { select: { id: true, name: true } },
        },
      }).then((rows) => rows.map((l) => ({
        id: l.id,
        seq: l.seq,
        status: l.status,
        odoStatus: l.odoStatus,
        assignmentId: l.assignmentId,
        requestId: l.requestId,
        docNumber: l.request.docNumber,
        driverId: l.driverId,
        driver: l.driver?.name ?? null,
        assignedAt: l.assignedAt,
        releasedAt: l.releasedAt,
        driverNotedAt: l.driverNotedAt,
        driverArrivedAt: l.driverArrivedAt,
        departedAt: l.departedAt,
        driverBackAtOfficeAt: l.driverBackAtOfficeAt,
        startKm: l.startOdoKm,
        endKm: l.endOdoKm,
        startOdoAt: l.startOdoAt,
        endOdoAt: l.endOdoAt,
      }))),
    ]);

    return { vehicle, assignments, legs, trips, expenses, upcoming };
  }

  // ---------- driver absences (planned non-availability) ----------

  /** All absences — active/upcoming by default; pass all=true to include cancelled. */
  listAbsences(all = false) {
    return this.prisma.driverAbsence.findMany({
      where: all ? undefined : { status: 'ACTIVE' },
      orderBy: { startsAt: 'asc' },
      take: 200,
      include: { driver: { select: { id: true, name: true } } },
    });
  }

  /**
   * Derive the concrete leave window from the Company Time Table:
   *  FULL day        → Full Day start … Full Day end
   *  HALF / MORNING  → Morning start … Morning end
   *  HALF / EVENING  → Evening start … Evening end
   * The three ranges are independent (Settings → Company Time Table).
   * `date` is a calendar day (YYYY-MM-DD); the timetable times are local
   * office time (Asia/Yangon = server TZ, +06:30 without DST).
   */
  private async absenceWindow(date: string, dayType: AbsenceDayType, period: AbsencePeriod): Promise<{ startsAt: Date; endsAt: Date }> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new BadRequestException('date must be YYYY-MM-DD');
    const tt = await this.timetable.get();
    const at = (time: string) => new Date(`${date}T${time}:00+06:30`); // office local time
    if (dayType === 'FULL') return { startsAt: at(tt.fullStart), endsAt: at(tt.fullEnd) };
    if (period === 'MORNING') return { startsAt: at(tt.morningStart), endsAt: at(tt.morningEnd) };
    if (period === 'EVENING') return { startsAt: at(tt.eveningStart), endsAt: at(tt.eveningEnd) };
    throw new BadRequestException('Half-day leave needs a period: MORNING or EVENING');
  }

  /** Record a planned absence (leave) — window derived from the Company Time Table. */
  async createAbsence(
    data: { driverId: string; date: string; dayType: AbsenceDayType; period: AbsencePeriod; reason?: string },
    actor: { userId: string; username: string },
  ) {
    const driver = await this.prisma.driver.findUnique({ where: { id: data.driverId } });
    if (!driver) throw new NotFoundException('Driver not found');
    if (data.dayType === 'HALF' && data.period !== 'MORNING' && data.period !== 'EVENING') {
      throw new BadRequestException('Half-day leave needs a period: MORNING or EVENING');
    }
    if (data.dayType === 'FULL') data.period = 'FULL_DAY';
    const { startsAt, endsAt } = await this.absenceWindow(data.date, data.dayType, data.period);
    return this.writeAbsence({ driverId: data.driverId, startsAt, endsAt, dayType: data.dayType, period: data.period, reason: data.reason }, actor);
  }

  /** Update an absence (re-pick day/period or edit the reason). */
  async updateAbsence(
    id: string,
    data: { date: string; dayType: AbsenceDayType; period: AbsencePeriod; reason?: string },
    actor: { userId: string; username: string },
  ) {
    const absence = await this.prisma.driverAbsence.findUnique({ where: { id }, include: { driver: true } });
    if (!absence) throw new NotFoundException('Absence not found');
    if (absence.status !== 'ACTIVE') throw new BadRequestException('Absence already cancelled');
    if (data.dayType === 'HALF' && data.period !== 'MORNING' && data.period !== 'EVENING') {
      throw new BadRequestException('Half-day leave needs a period: MORNING or EVENING');
    }
    if (data.dayType === 'FULL') data.period = 'FULL_DAY';
    const { startsAt, endsAt } = await this.absenceWindow(data.date, data.dayType, data.period);
    const updated = await this.writeAbsence(
      { driverId: absence.driverId, startsAt, endsAt, dayType: data.dayType, period: data.period, reason: data.reason, existingId: id },
      actor,
    );
    return updated;
  }

  /** Shared create/update path: overlap + trip-clash checks, status flip, audit, notify. */
  private async writeAbsence(
    data: { driverId: string; startsAt: Date; endsAt: Date; dayType: AbsenceDayType; period: AbsencePeriod; reason?: string; existingId?: string },
    actor: { userId: string; username: string },
  ) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const { startsAt, endsAt, existingId } = data;
    const driver = await this.prisma.driver.findUnique({ where: { id: data.driverId } });
    if (!driver) throw new NotFoundException('Driver not found');
    if (!(endsAt > startsAt)) throw new BadRequestException('Absence end must be after start');
    // overlapping ACTIVE absence for the same driver is a mistake (double entry)
    const overlap = await this.prisma.driverAbsence.findFirst({
      where: {
        driverId: data.driverId,
        status: 'ACTIVE',
        startsAt: { lt: endsAt },
        endsAt: { gt: startsAt },
        ...(existingId ? { id: { not: existingId } } : {}),
      },
      select: { id: true, startsAt: true, endsAt: true },
    });
    if (overlap) throw new ConflictException(`Driver already has an absence ${overlap.startsAt.toISOString().slice(0, 10)} → ${overlap.endsAt.toISOString().slice(0, 10)}`);
    // future trips already assigned to this driver inside the window — warn loudly
    const trips = await this.prisma.carRequest.findMany({
      // base document status (single source of truth) — CarRequest.status is a mirror
      where: { driverId: data.driverId, startDate: { lt: endsAt }, endDate: { gt: startsAt }, request: { status: { in: ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'] as never } } },
      select: { requestId: true, request: { select: { docNumber: true } } },
    });
    // a returning old leg of a swap still has this driver on the road
    const returningLeg = (await openReturnLegs(this.prisma, { driverId: data.driverId }, {
      request: { select: { docNumber: true } },
    }))[0];
    if (returningLeg?.request?.docNumber) {
      trips.push({ requestId: 'RETURNING', request: { docNumber: `${returningLeg.request.docNumber} (old leg returning)` } } as any);
    }

    const absence = existingId
      ? await this.prisma.driverAbsence.update({
          where: { id: existingId },
          data: { startsAt, endsAt, dayType: data.dayType, period: data.period, reason: data.reason ?? null },
        })
      : await this.prisma.driverAbsence.create({
          data: {
            driverId: data.driverId,
            startsAt,
            endsAt,
            dayType: data.dayType,
            period: data.period,
            reason: data.reason,
            createdById: actor.userId,
          },
        });
    // already started (recording a same-day absence) → flip status now
    if (startsAt <= new Date() && driver.status === 'AVAILABLE') {
      await this.prisma.driver.update({ where: { id: driver.id }, data: { status: 'ON_LEAVE' } });
    }

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: existingId ? 'DRIVER_ABSENCE_UPDATED' : 'DRIVER_ABSENCE_RECORDED',
      module: 'FLEET', recordId: absence.id,
      newValue: { driver: driver.name, startsAt, endsAt, dayType: data.dayType, period: data.period, reason: data.reason ?? null },
    });

    // tell whoever manages the fleet — especially important when future trips clash
    // (RBAC-native: fleet.manage holders, SYSTEM_ADMIN included via superuser)
    const adminIds = await this.permissions.usersWithPermissions(['fleet.manage']);
    if (adminIds.length) {
      const clash = trips.length ? fillTemplate(ntpl.fleetAbsenceClashNote, { count: trips.length, docs: trips.map((t) => t.request.docNumber).join(', ') }) : '';
      const halfPart = data.period === 'MORNING' ? ntpl.fleetAbsenceMorning : ntpl.fleetAbsenceEvening;
      const span = data.dayType === 'FULL' ? ntpl.fleetAbsenceFullDay : fillTemplate(ntpl.fleetAbsenceHalfDay, { part: halfPart });
      await this.notifications.notifyMany(adminIds, {
        type: 'REMINDER' as never,
        title:  fillTemplate(ntpl.fleetAbsenceTitle, { p1: driver.name }) ,
        body:  fillTemplate(ntpl.fleetAbsenceBody, { p1: driver.name, p2: span, p3: startsAt.toISOString().slice(0, 10), p4: data.reason ? fillTemplate(ntpl.fleetAbsenceReasonNote, { reason: data.reason }) : '', p5: clash }) ,
        link: '/fleet',
      });
    }
    return { ...absence, clashes: trips.map((t) => t.request.docNumber) };
  }

  /** Delete an absence outright (admin cleanup) — restore status when the window is current. */
  async deleteAbsence(id: string, actor: { userId: string; username: string }) {
    const absence = await this.prisma.driverAbsence.findUnique({ where: { id }, include: { driver: true } });
    if (!absence) throw new NotFoundException('Absence not found');
    await this.prisma.$transaction([
      this.prisma.driverAbsence.delete({ where: { id } }),
      // restore status only when the window is current and the driver is not on a trip
      ...(absence.startsAt <= new Date() && absence.endsAt > new Date() && absence.driver.status === 'ON_LEAVE'
        ? [this.prisma.driver.update({ where: { id: absence.driverId }, data: { status: 'AVAILABLE' } })]
        : []),
    ]);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'DRIVER_ABSENCE_DELETED', module: 'FLEET', recordId: id,
      oldValue: { driver: absence.driver.name, startsAt: absence.startsAt, endsAt: absence.endsAt, dayType: absence.dayType, period: absence.period },
      severity: 'WARNING',
    });
    return { ok: true };
  }

  /** Cancel a planned absence — driver returns to AVAILABLE (if not on a trip). */
  async cancelAbsence(id: string, actor: { userId: string; username: string }) {
    const absence = await this.prisma.driverAbsence.findUnique({ where: { id }, include: { driver: true } });
    if (!absence) throw new NotFoundException('Absence not found');
    if (absence.status !== 'ACTIVE') throw new BadRequestException('Absence already cancelled');
    await this.prisma.$transaction([
      this.prisma.driverAbsence.update({ where: { id }, data: { status: 'CANCELLED' } }),
      // restore status only when the window is current and the driver is not on a trip
      ...(absence.startsAt <= new Date() && absence.endsAt > new Date() && absence.driver.status === 'ON_LEAVE'
        ? [this.prisma.driver.update({ where: { id: absence.driverId }, data: { status: 'AVAILABLE' } })]
        : []),
    ]);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'DRIVER_ABSENCE_CANCELLED', module: 'FLEET', recordId: id,
      oldValue: { driver: absence.driver.name, startsAt: absence.startsAt, endsAt: absence.endsAt },
    });
    return { ok: true };
  }

  /**
   * Cron: keep driver status in step with absences — flip to ON_LEAVE when a
   * window starts, back to AVAILABLE when it ends (never touching ON_TRIP or
   * INACTIVE drivers). Idempotent by construction (status checks in where).
   * Runs every 5 minutes so a Morning half-day ends at its configured End
   * Time, not up to an hour later.
   */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async syncAbsenceStatuses() {
    const now = new Date();
    // windows that just started → ON_LEAVE
    const starting = await this.prisma.driverAbsence.findMany({
      where: { status: 'ACTIVE', startsAt: { lte: now }, endsAt: { gt: now } },
      include: { driver: { select: { id: true, status: true } } },
    });
    let flipped = 0;
    for (const a of starting) {
      if (a.driver.status === 'AVAILABLE') {
        await this.prisma.driver.update({ where: { id: a.driverId }, data: { status: 'ON_LEAVE' } }).catch(() => undefined);
        flipped++;
      }
    }
    // windows that ended → AVAILABLE (skip drivers now on a trip / inactive)
    const ended = await this.prisma.driverAbsence.findMany({
      where: { status: 'ACTIVE', endsAt: { lte: now } },
      include: { driver: { select: { id: true, status: true } } },
    });
    for (const a of ended) {
      if (a.driver.status === 'ON_LEAVE') {
        await this.prisma.driver.update({ where: { id: a.driverId }, data: { status: 'AVAILABLE' } }).catch(() => undefined);
        flipped++;
      }
    }
    // live push — Fleet absences tab + Car Panels refetch right away (best-effort)
    if (flipped > 0) {
      try {
        this.events.publish('driver.updated');
      } catch {
        /* SSE push is best-effort */
      }
    }
  }

  // ---------- vehicle unavailability windows (service / inspection / repair) ----------

  /** All vehicle unavailability windows — ACTIVE by default; ?all=true includes cancelled. */
  listVehicleUnavailabilities(all = false) {
    return this.prisma.vehicleUnavailability.findMany({
      where: all ? undefined : { status: 'ACTIVE' },
      orderBy: { startsAt: 'asc' },
      take: 200,
      include: { vehicle: { select: { id: true, vehicleNo: true, brandModel: true } } },
    });
  }

  /**
   * Block a vehicle for a known period (service, inspection, repair). Mirrors
   * createAbsence for drivers — Administration-only, overlapping windows for the
   * same vehicle are rejected as a double entry. Existing bookings inside the
   * window are NOT silently cancelled: the response lists them so the admin can
   * reshuffle (they stay visible in the conflict pre-warning and the assign
   * guards now block any re-assignment into this window).
   */
  async createVehicleUnavailability(
    data: { vehicleId: string; startsAt: string; endsAt: string; reason?: string },
    actor: Actor,
  ) {
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: data.vehicleId }, select: { id: true, vehicleNo: true } });
    if (!vehicle) throw new NotFoundException('Vehicle not found');
    return this.writeVehicleUnavailability({ vehicleId: data.vehicleId, startsAt: data.startsAt, endsAt: data.endsAt, reason: data.reason }, actor);
  }

  /** Update a window (reschedule or edit the reason). */
  async updateVehicleUnavailability(
    id: string,
    data: { startsAt: string; endsAt: string; reason?: string },
    actor: Actor,
  ) {
    const row = await this.prisma.vehicleUnavailability.findUnique({ where: { id }, include: { vehicle: { select: { id: true, vehicleNo: true } } } });
    if (!row) throw new NotFoundException('Unavailability window not found');
    if (row.status !== 'ACTIVE') throw new BadRequestException('Unavailability window already cancelled');
    return this.writeVehicleUnavailability(
      { vehicleId: row.vehicleId, startsAt: data.startsAt, endsAt: data.endsAt, reason: data.reason, existingId: id },
      actor,
    );
  }

  private async writeVehicleUnavailability(
    data: { vehicleId: string; startsAt: string; endsAt: string; reason?: string; existingId?: string },
    actor: Actor,
  ) {
    const startsAt = new Date(data.startsAt);
    const endsAt = new Date(data.endsAt);
    if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime())) {
      throw new BadRequestException('Invalid start/end time');
    }
    if (!(endsAt > startsAt)) throw new BadRequestException('End must be after start');
    // overlapping ACTIVE window for the same vehicle is a mistake (double entry)
    const overlap = await this.prisma.vehicleUnavailability.findFirst({
      where: {
        vehicleId: data.vehicleId,
        status: 'ACTIVE',
        ...(data.existingId ? { id: { not: data.existingId } } : {}),
        startsAt: { lt: endsAt },
        endsAt: { gt: startsAt },
      },
      select: { startsAt: true, endsAt: true },
    });
    if (overlap) {
      throw new ConflictException(
        `Vehicle already has an unavailability window ${overlap.startsAt.toISOString()} → ${overlap.endsAt.toISOString()}`,
      );
    }
    const row = data.existingId
      ? await this.prisma.vehicleUnavailability.update({
          where: { id: data.existingId },
          data: { startsAt, endsAt, reason: data.reason },
        })
      : await this.prisma.vehicleUnavailability.create({
          data: { vehicleId: data.vehicleId, startsAt, endsAt, reason: data.reason, createdById: actor.userId },
        });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: data.existingId ? 'VEHICLE_UNAVAILABILITY_UPDATED' : 'VEHICLE_UNAVAILABILITY_CREATED',
      module: 'FLEET', recordId: row.id,
      newValue: { vehicleId: data.vehicleId, startsAt: row.startsAt, endsAt: row.endsAt, reason: row.reason },
    });
    try {
      this.events.publish('vehicle.updated');
    } catch {
      /* SSE push is best-effort */
    }
    // transparency: surface the live bookings the window collides with so the
    // admin can reshuffle them — the windows themselves stay untouched
    const clashes = await this.prisma.carRequest.findMany({
      where: {
        vehicleId: data.vehicleId,
        request: { status: { in: ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'] as never[] } },
        startDate: { lt: endsAt },
        endDate: { gt: startsAt },
      },
      select: { request: { select: { docNumber: true } } },
      orderBy: { startDate: 'asc' },
      take: 10,
    });
    const returningLeg = (await openReturnLegs(this.prisma, { vehicleId: data.vehicleId }, {
      request: { select: { docNumber: true } },
    }))[0];
    return {
      ...row,
      clashes: [
        ...clashes.map((c) => c.request?.docNumber).filter(Boolean),
        ...(returningLeg?.request?.docNumber ? [`${returningLeg.request.docNumber} (old vehicle returning)`] : []),
      ],
    };
  }

  /** Cancel a window — the vehicle becomes bookable for that period again. */
  async cancelVehicleUnavailability(id: string, actor: Actor) {
    const row = await this.prisma.vehicleUnavailability.findUnique({ where: { id }, include: { vehicle: { select: { vehicleNo: true } } } });
    if (!row) throw new NotFoundException('Unavailability window not found');
    if (row.status !== 'ACTIVE') throw new BadRequestException('Unavailability window already cancelled');
    const updated = await this.prisma.vehicleUnavailability.update({ where: { id }, data: { status: 'CANCELLED' } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'VEHICLE_UNAVAILABILITY_CANCELLED', module: 'FLEET', recordId: id,
      oldValue: { vehicle: row.vehicle?.vehicleNo, startsAt: row.startsAt, endsAt: row.endsAt },
      newValue: { status: updated.status },
    });
    try {
      this.events.publish('vehicle.updated');
    } catch {
      /* SSE push is best-effort */
    }
    return updated;
  }

  /** Delete a window outright (admin cleanup). */
  async deleteVehicleUnavailability(id: string, actor: Actor) {
    const row = await this.prisma.vehicleUnavailability.findUnique({ where: { id }, include: { vehicle: { select: { vehicleNo: true } } } });
    if (!row) throw new NotFoundException('Unavailability window not found');
    await this.prisma.vehicleUnavailability.delete({ where: { id } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'VEHICLE_UNAVAILABILITY_DELETED', module: 'FLEET', recordId: id,
      oldValue: { vehicle: row.vehicle?.vehicleNo, startsAt: row.startsAt, endsAt: row.endsAt, reason: row.reason },
    });
    try {
      this.events.publish('vehicle.updated');
    } catch {
      /* SSE push is best-effort */
    }
    return { ok: true };
  }
}
