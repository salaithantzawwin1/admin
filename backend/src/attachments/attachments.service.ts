import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { PermissionsService } from '../auth/permissions.service';
import { declaredTypeMatchesBytes, imageSize, sniffAnyImage } from '../util/image-sniff';
import { assertSafeUpload } from '../util/upload-security';
import { stripPhotoMetadata } from '../assets/photo-metadata';

const ALLOWED_MIME = [
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain', 'text/csv',
];

const MAX_SIZE = 5 * 1024 * 1024; // 5 MB per file (plan §31). nginx allows 6m total body (frontend/nginx.conf) for multipart overhead; this cap is the file limit.

/** Stored extension is chosen from the declared type — never from the uploaded
 *  file name, which is attacker-controlled. */
const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp',
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'text/plain': '.txt', 'text/csv': '.csv',
};

/** Announcements may carry at most this many files (UI promises "up to 10"). */
const MAX_ANNOUNCEMENT_FILES = 10;
/** User Manual screenshots per page (the editor inserts them as images). */
const MAX_MANUAL_FILES = 20;

@Injectable()
export class AttachmentsService {
  private uploadRoot = process.env.UPLOAD_PATH || '/app/uploads';

  constructor(private prisma: PrismaService, private audit: AuditService, private permissions: PermissionsService) {}

  private ensureDir() {
    if (!fs.existsSync(this.uploadRoot)) fs.mkdirSync(this.uploadRoot, { recursive: true });
  }

  /**
   * Generalized upload (Plan §18): an attachment belongs to a request, an
   * announcement, an invoice (vendor bill photo/PDF) or an RFQ/quotation
   * (P3-2, Req 9). Exactly one owner id should be provided.
   */
  async upload(
    file: Express.Multer.File,
    requestId: string | undefined,
    userId: string,
    username: string,
    announcementId?: string,
    invoiceId?: string,
    manualSectionId?: string,
    rfqId?: string,
    quotationId?: string,
    assetId?: string,
  ) {
    if (!file) throw new BadRequestException('No file provided');
    if (!ALLOWED_MIME.includes(file.mimetype)) throw new BadRequestException(`File type not allowed: ${file.mimetype}`);
    if (file.size > MAX_SIZE) throw new BadRequestException('File too large (max 5 MB)');
    // The declared type must be supported by the actual bytes: an "image/png"
    // that is really an HTML page (or an .exe) is refused here, not stored.
    if (!declaredTypeMatchesBytes(file.mimetype, file.buffer)) {
      throw new BadRequestException(`The file content does not match ${file.mimetype}`);
    }
    // A picture must also parse as the image it claims to be (E(24-25)): JPEG,
    // PNG and WebP headers are read for their size, so a truncated or fake
    // picture whose signature merely looks right is refused before it reaches
    // disk. GIF has no size read in imageSize, so its signature is the check
    // (the declared-type check above already matched the bytes).
    if (file.mimetype.startsWith('image/')) {
      if (!sniffAnyImage(file.buffer)) {
        throw new BadRequestException('The file content does not match an image type');
      }
      if (file.mimetype !== 'image/gif' && !imageSize(file.buffer)) {
        throw new BadRequestException('The image header could not be read');
      }
    }
    const owners = [requestId, announcementId, invoiceId, manualSectionId, rfqId, quotationId, assetId].filter(Boolean);
    if (owners.length > 1) {
      throw new BadRequestException('An attachment belongs to one owner only — a request, an announcement, an invoice or an RFQ/quotation');
    }

    if (requestId) {
      const request = await this.prisma.requestDocument.findUnique({ where: { id: requestId } });
      if (!request) throw new NotFoundException('Request not found');
      if (request.requesterId !== userId) {
        // only the owner (or a users.manage admin) can attach files to a request
        const admin = await this.permissions.userHas(userId, 'users.manage');
        if (!admin) throw new ForbiddenException('Not your request');
      }
    }

    if (announcementId) {
      const announcement = await this.prisma.announcement.findUnique({ where: { id: announcementId } });
      if (!announcement) throw new NotFoundException('Announcement not found');
      // only the creator (or a users.manage admin) may attach files to an announcement
      if (announcement.createdById !== userId) {
        const admin = await this.permissions.userHas(userId, 'users.manage');
        if (!admin) throw new ForbiddenException('Not your announcement');
      }
      const existing = await this.prisma.attachment.count({ where: { announcementId } });
      if (existing >= MAX_ANNOUNCEMENT_FILES) {
        throw new BadRequestException(`Announcement attachments are limited to ${MAX_ANNOUNCEMENT_FILES} files`);
      }
    }

    if (manualSectionId) {
      const section = await this.prisma.manualSection.findUnique({ where: { id: manualSectionId }, select: { id: true } });
      if (!section) throw new NotFoundException('Manual page not found');
      // screenshots are part of the page an editor is writing — same gate as the save
      if (!(await this.permissions.userHas(userId, 'manual.manage'))) {
        throw new ForbiddenException('Not allowed to attach screenshots to the manual');
      }
      const existing = await this.prisma.attachment.count({ where: { manualSectionId } });
      if (existing >= MAX_MANUAL_FILES) {
        throw new BadRequestException(`A manual page is limited to ${MAX_MANUAL_FILES} screenshots`);
      }
    }

    if (invoiceId) {
      const invoice = await this.prisma.invoice.findUnique({ where: { id: invoiceId }, select: { id: true } });
      if (!invoice) throw new NotFoundException('Invoice not found');
      // bill papers follow the attachment permission (the route requires
      // attachments.use): the finance user who pays the bill attaches it.
      // POSTED bills only freeze *removal* — see remove().
    }

    if (rfqId) {
      const rfq = await this.prisma.quotationRequest.findUnique({ where: { id: rfqId }, select: { id: true } });
      if (!rfq) throw new NotFoundException('RFQ not found');
      // RFQ papers follow the attachment route's attachments.use, exactly
      // like invoice bill papers: the procurement user working the RFQ
      // attaches the paper (the route guard enforces it once).
    }

    if (quotationId) {
      const quotation = await this.prisma.quotation.findUnique({ where: { id: quotationId }, select: { id: true } });
      if (!quotation) throw new NotFoundException('Quotation not found');
      // P3-2 review fix: the upload route's attachments.use guard is the one
      // check (see rfqId above); the quotation-paper freeze is below.
    }

    // Quotation papers freeze with the quotation (closed RFQ or a recorded
    // decision): refuse before any file is written (P3-2 review fix).
    if (quotationId) {
      await this.assertQuotationPapersMutable(quotationId);
    }

    if (assetId) {
      const asset = await this.prisma.asset.findUnique({ where: { id: assetId }, select: { id: true } });
      if (!asset) throw new NotFoundException('Asset not found');
    }

    await assertSafeUpload(file.buffer, file.mimetype, {
      audit: this.audit,
      userId,
      username,
      module: 'ATTACHMENTS',
      filename: file.originalname || undefined,
    });

    // Never keep EXIF/GPS/XMP/comments in stored pictures (JPEG, PNG, WebP, GIF).
    const storedBuffer = file.mimetype.startsWith('image/') ? stripPhotoMetadata(file.buffer, file.mimetype) : file.buffer;
    this.ensureDir();
    const ext = EXT_BY_MIME[file.mimetype] ?? '.bin';
    const storedName = `${crypto.randomUUID()}${ext}`;
    fs.writeFileSync(path.join(this.uploadRoot, storedName), storedBuffer, { mode: 0o600 });

    const attachment = await this.prisma.attachment.create({
      data: {
        requestId,
        announcementId,
        invoiceId,
        manualSectionId,
        rfqId,
        quotationId,
        assetId,
        filename: file.originalname || storedName,
        storedName,
        mimeType: file.mimetype,
        size: storedBuffer.length,
        uploadedById: userId,
      },
    });

    await this.audit.log({
      userId, username,
      action: 'ATTACHMENT_UPLOADED',
      module: 'ATTACHMENTS',
      recordId: attachment.id,
      newValue: { filename: attachment.filename, requestId, announcementId, invoiceId, manualSectionId, rfqId, quotationId, assetId },
    });

    return attachment;
  }

  async download(id: string, userId: string) {
    const attachment = await this.prisma.attachment.findUnique({
      where: { id },
      // VMS §6.2 — document-register files are owned by their document row
      include: { vehicleDocuments: { select: { id: true }, take: 1 } },
    });
    if (!attachment) throw new NotFoundException('Attachment not found');

    if (attachment.announcementId) {
      // announcement files follow the announcement itself: managers see any
      // notice; readers may download only from a notice targeted at them.
      if (!(await this.canReadAnnouncement(attachment.announcementId, userId))) {
        throw new ForbiddenException('No access to this attachment');
      }
    } else if (attachment.requestId) {
      const request = await this.prisma.requestDocument.findUnique({ where: { id: attachment.requestId } });
      if (!request) throw new NotFoundException('Request not found');
      if (request.requesterId !== userId) {
        // RBAC-native: requester-adjacent access = requests.read.all (was hard-coded role list)
        const privileged = await this.permissions.userHas(userId, 'requests.read.all');
        if (!privileged) throw new ForbiddenException('No access to this attachment');
      }
    } else if (attachment.invoiceId) {
      // vendor bill papers are read with the invoice (procurement or read-only AP)
      const canRead =
        (await this.permissions.userHas(userId, 'procurement.read')) ||
        (await this.permissions.userHas(userId, 'procurement.manage')) ||
        (await this.permissions.userHas(userId, 'invoices.read'));
      if (!canRead) throw new ForbiddenException('No access to this attachment');
    } else if (attachment.rfqId || attachment.quotationId) {
      // RFQ/quotation papers are read with the RFQ (procurement readers)
      const canRead =
        (await this.permissions.userHas(userId, 'procurement.read')) ||
        (await this.permissions.userHas(userId, 'procurement.manage'));
      if (!canRead) throw new ForbiddenException('No access to this attachment');
    } else if (attachment.assetId) {
      const canRead = await this.permissions.userHas(userId, 'assets.read');
      if (!canRead) throw new ForbiddenException('No access to this attachment');
    } else if (attachment.manualSectionId) {
      // User Manual screenshots: reading the manual needs no permission
      // beyond a signed-in session (see manual.controller.ts), so the
      // pictures embedded in a page stay readable the same way.
    } else if (attachment.vehicleDocuments.length > 0) {
      // document-register file: readable by anyone who may read the fleet module
      const canRead = await this.permissions.userHas(userId, 'fleet.read');
      if (!canRead) throw new ForbiddenException('No access to this attachment');
    } else {
      // Default-deny: a file with no owner set is not downloadable by
      // anyone. Production held 0 such rows when this rule was added
      // (counted 2026-12-14), so no existing file is affected.
      throw new ForbiddenException('No access to this attachment');
    }

    const filePath = path.join(this.uploadRoot, attachment.storedName);
    if (!fs.existsSync(filePath)) throw new NotFoundException('File missing on disk');
    return { attachment, filePath };
  }

  /**
   * The one announcement read rule for attachment files, mirroring
   * AnnouncementsService.visibleToMeWhere (keep the two in step): a
   * manager (announcements.manage) may read any notice, draft included;
   * a reader (announcements.read) may read only a published notice that
   * is inside its window and targeted at them (ALL, EMPLOYEE, ROLE,
   * DEPARTMENT or BRANCH).
   */
  private async canReadAnnouncement(announcementId: string, userId: string): Promise<boolean> {
    if (await this.permissions.userHas(userId, 'announcements.manage')) return true;
    if (!(await this.permissions.userHas(userId, 'announcements.read'))) return false;
    const announcement = await this.prisma.announcement.findUnique({
      where: { id: announcementId },
      include: { targets: { select: { targetType: true, targetId: true } } },
    });
    if (!announcement || announcement.status !== 'PUBLISHED') return false;
    const now = new Date();
    if (!announcement.publishAt || announcement.publishAt > now) return false;
    if (announcement.endAt && announcement.endAt <= now) return false;
    const targets: any[] = announcement.targets ?? [];
    if (targets.some((t) => t.targetType === 'ALL')) return true;
    if (targets.some((t) => t.targetType === 'EMPLOYEE' && t.targetId === userId)) return true;
    if (targets.some((t) => t.targetType === 'ROLE')) {
      const roles = await this.prisma.userRole.findMany({ where: { userId }, include: { role: true } });
      const roleNames = roles.map((r: any) => r.role.name as string);
      if (targets.some((t) => t.targetType === 'ROLE' && roleNames.includes(t.targetId))) return true;
    }
    if (targets.some((t) => t.targetType === 'DEPARTMENT') || targets.some((t) => t.targetType === 'BRANCH')) {
      const mine = await this.prisma.employee.findFirst({
        where: { userId },
        select: { departmentId: true, branchId: true },
      });
      if (mine?.departmentId && targets.some((t) => t.targetType === 'DEPARTMENT' && t.targetId === mine.departmentId)) return true;
      if (mine?.branchId && targets.some((t) => t.targetType === 'BRANCH' && t.targetId === mine.branchId)) return true;
    }
    return false;
  }

  /** Metadata list for an announcement — only for users who may read the announcement itself. */
  async listByAnnouncement(announcementId: string, userId: string) {
    const announcement = await this.prisma.announcement.findUnique({ where: { id: announcementId } });
    if (!announcement) throw new NotFoundException('Announcement not found');
    if (!(await this.canReadAnnouncement(announcementId, userId))) {
      throw new ForbiddenException('No access to this announcement');
    }
    return this.prisma.attachment.findMany({ where: { announcementId }, orderBy: { createdAt: 'asc' } });
  }

  /** Metadata list for a request — access is checked like download (owner or privileged role). */
  async listByRequest(requestId: string, userId: string) {
    const request = await this.prisma.requestDocument.findUnique({ where: { id: requestId } });
    if (!request) throw new NotFoundException('Request not found');
    if (request.requesterId !== userId) {
      // RBAC-native: requests.read.all (was hard-coded role list)
      const privileged = await this.permissions.userHas(userId, 'requests.read.all');
      if (!privileged) throw new ForbiddenException('No access to this request');
    }
    return this.prisma.attachment.findMany({ where: { requestId }, orderBy: { createdAt: 'desc' } });
  }

  async remove(id: string, userId: string, username: string) {
    const attachment = await this.prisma.attachment.findUnique({ where: { id } });
    if (!attachment) throw new NotFoundException('Attachment not found');

    // invoice papers: POSTED bills are frozen — the file is part of the audit
    // trail and can never be removed. A draft bill's files may be corrected by
    // any user with attachments.use (not only the uploader), because the bill
    // paper is a shared AP record rather than a private upload.
    let invoiceEditor = false;
    let sharedEditor = false;
    if (attachment.invoiceId) {
      const invoice = await this.prisma.invoice.findUnique({
        where: { id: attachment.invoiceId },
        select: { invoiceNumber: true, status: true },
      });
      if (invoice?.status === 'POSTED') {
        throw new ConflictException(
          `Invoice ${invoice.invoiceNumber} is POSTED — its attachment is part of the audit trail and cannot be removed`,
        );
      }
      sharedEditor = await this.permissions.userHas(userId, 'attachments.use');
      invoiceEditor = sharedEditor;
      if (!invoiceEditor) throw new ForbiddenException('Not allowed to remove this invoice attachment');
    }

    if (attachment.assetId) {
      sharedEditor = await this.permissions.userHas(userId, 'attachments.use');
      if (!sharedEditor) throw new ForbiddenException('Not allowed to remove this asset attachment');
    }

    if (attachment.manualSectionId) {
      // Manual screenshots follow the page's own permission (manual.manage),
      // not attachments.use; the manual service refuses screenshots still used
      // in the page body before calling remove().
      const manualEditor = await this.permissions.userHas(userId, 'manual.manage');
      if (!manualEditor) throw new ForbiddenException('Not allowed to remove this manual screenshot');
      sharedEditor = manualEditor;
    }

    if (attachment.rfqId || attachment.quotationId) {
      // RFQ papers are a shared procurement record, like bill papers: any
      // attachments.use holder may correct this file (audited below).
      // Quotation papers additionally freeze with the quotation: once the
      // RFQ is closed or a decision is recorded they cannot be removed.
      if (attachment.quotationId) await this.assertQuotationPapersMutable(attachment.quotationId);
      sharedEditor = await this.permissions.userHas(userId, 'attachments.use');
      if (!sharedEditor) throw new ForbiddenException('Not allowed to remove this RFQ attachment');
    }

    // owner, users.manage holder (admin override), or SYSTEM_ADMIN superuser
    const admin = await this.permissions.userHas(userId, 'users.manage');
    if (!sharedEditor && attachment.uploadedById !== userId && !admin) throw new ForbiddenException('Not your attachment');

    const filePath = path.join(this.uploadRoot, attachment.storedName);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    await this.prisma.attachment.delete({ where: { id } });

    await this.audit.log({
      userId, username,
      action: 'ATTACHMENT_DELETED',
      module: 'ATTACHMENTS',
      recordId: id,
      oldValue: { filename: attachment.filename, invoiceId: attachment.invoiceId, manualSectionId: attachment.manualSectionId, rfqId: attachment.rfqId, quotationId: attachment.quotationId },
      severity: 'WARNING',
    });
    return { success: true };
  }

  /** Metadata list for an invoice's bill/supporting papers. */
  /** Quotation papers freeze with the quotation itself: a closed RFQ, or
   *  one with a recorded vendor decision, takes no new paper and loses none
   *  — the same rule ProcurementService applies to quotation edits. */
  private async assertQuotationPapersMutable(quotationId: string) {
    const quotation = await this.prisma.quotation.findUnique({
      where: { id: quotationId },
      select: {
        id: true,
        rfq: {
          select: {
            docNumber: true, status: true,
            comparison: { select: { id: true } },
          },
        },
      },
    });
    if (!quotation) throw new NotFoundException('Quotation not found');
    if (quotation.rfq.status !== 'OPEN') {
      throw new BadRequestException(`RFQ ${quotation.rfq.docNumber} is ${String(quotation.rfq.status).toLowerCase()} — its quotations can no longer change`);
    }
    if (quotation.rfq.comparison) {
      throw new ConflictException(
        `RFQ ${quotation.rfq.docNumber} has a recorded vendor decision — its quotations can no longer change`,
      );
    }
  }

  async listByInvoice(invoiceId: string, userId: string) {
    const invoice = await this.prisma.invoice.findUnique({ where: { id: invoiceId }, select: { id: true } });
    if (!invoice) throw new NotFoundException('Invoice not found');
    const canRead =
      (await this.permissions.userHas(userId, 'procurement.read')) ||
      (await this.permissions.userHas(userId, 'procurement.manage')) ||
      (await this.permissions.userHas(userId, 'invoices.read'));
    if (!canRead) throw new ForbiddenException('No access to this invoice');
    return this.prisma.attachment.findMany({ where: { invoiceId }, orderBy: { createdAt: 'desc' } });
  }

  async listByAsset(assetId: string, userId: string) {
    const asset = await this.prisma.asset.findUnique({ where: { id: assetId }, select: { id: true } });
    if (!asset) throw new NotFoundException('Asset not found');
    const canRead = await this.permissions.userHas(userId, 'assets.read');
    if (!canRead) throw new ForbiddenException('No access to this asset');
    return this.prisma.attachment.findMany({ where: { assetId }, orderBy: { createdAt: 'desc' } });
  }

  /** Metadata list for an RFQ's papers (P3-2, Req 9). */
  async listByRfq(rfqId: string, userId: string) {
    const rfq = await this.prisma.quotationRequest.findUnique({ where: { id: rfqId }, select: { id: true } });
    if (!rfq) throw new NotFoundException('RFQ not found');
    const canRead =
      (await this.permissions.userHas(userId, 'procurement.read')) ||
      (await this.permissions.userHas(userId, 'procurement.manage'));
    if (!canRead) throw new ForbiddenException('No access to this RFQ');
    return this.prisma.attachment.findMany({ where: { rfqId }, orderBy: { createdAt: 'desc' } });
  }

  /** Metadata list for one quotation's papers (P3-2, Req 9). */
  async listByQuotation(quotationId: string, userId: string) {
    const quotation = await this.prisma.quotation.findUnique({ where: { id: quotationId }, select: { id: true } });
    if (!quotation) throw new NotFoundException('Quotation not found');
    const canRead =
      (await this.permissions.userHas(userId, 'procurement.read')) ||
      (await this.permissions.userHas(userId, 'procurement.manage'));
    if (!canRead) throw new ForbiddenException('No access to this quotation');
    return this.prisma.attachment.findMany({ where: { quotationId }, orderBy: { createdAt: 'desc' } });
  }
}
