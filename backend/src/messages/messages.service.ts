import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InboundMessageHandledBy, InboundMessageKind, InboundMessageState, Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.module';
import { TelegramService } from '../telegram/telegram.service';
import { declaredTypeMatchesBytes, imageSize, sniffDocumentType, sniffImageType } from '../util/image-sniff';
import { assertSafeUpload } from '../util/upload-security';

/** The Messages tab filters (plan §8). Unknown values are a 400, not an empty page. */
export interface MessageQuery {
  announcementId?: string;
  handledBy?: string;
  kind?: string;
  state?: string;
  /** `pending` = messages in an ack-requiring thread whose sender never acked */
  ack?: string;
  /** `trips` = consumed by a vehicle-trip flow; `direct` = written to the bot */
  source?: string;
  /**
   * One search box: message text (a trip number such as CAR-202611-0050 lives
   * here), sender name and document name. Case-insensitive, clipped to 100
   * characters.
   */
  q?: string;
  /** one Telegram chat (one employee or driver) — the per-person transcript */
  chatId?: string;
  page?: string;
  pageSize?: string;
}

const HANDLED_BY = ['ANNOUNCEMENT_REPLY', 'GENERAL', 'CAR_FORM', 'REJECT_REASON', 'ODOMETER', 'ETA', 'COMMAND'] as const;
const KINDS = ['TEXT', 'PHOTO', 'DOCUMENT'] as const;
const STATES = ['NEW', 'READ'] as const;

/** `announcementId=none` selects the General bucket (rows with no announcement). */
const GENERAL = 'none';
const PAGE_SIZE_DEFAULT = 50;
const PAGE_SIZE_MAX = 100;

/**
 * The login template is the only message that carries a credential. Telegram
 * gets the full text, but the transcript is readable by everyone holding
 * `messages.read` — including the stored row — so the password line is masked
 * before the row is written, and again when a row written before this rule is
 * listed.
 */
const LOGIN_TEXT_START = '🔐 AMS — login details';
const PASSWORD_MASK = '••••••••';

function maskLoginPassword(text: string): string {
  if (!text.startsWith(LOGIN_TEXT_START)) return text;
  return text.replace(/^(Password:\s*).*$/m, `$1${PASSWORD_MASK}`);
}

/** Messages uploads keep a small, sniffable allowlist — no archives or legacy Office files. */
const MESSAGE_FILE_ALLOWED = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain',
  'text/csv',
]);
const MESSAGE_FILE_MAX_SIZE = 5 * 1024 * 1024;

/** Plain text must not hide HTML/XML markup that a browser could treat as a page. */
function looksLikeMarkup(buf: Buffer): boolean {
  const sample = buf.subarray(0, 4096).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (/^<(?:!doctype\s+html|html|head|body|script|iframe|object|embed|svg|style|link|meta|\?xml)\b/i.test(sample)) {
    return true;
  }
  return /<\s*(?:script|iframe|object|embed|svg)\b/i.test(sample);
}

/**
 * Check the actual bytes of a Messages upload against a tight allowlist and
 * return the canonical MIME type. The browser's Content-Type is never trusted.
 */
export function validateMessageFile(file: { buffer: Buffer; filename: string; mimeType?: string }): {
  buffer: Buffer;
  filename: string;
  mimeType: string;
} {
  if (!file?.buffer?.length) throw new BadRequestException('Attach a file first');
  if (file.buffer.length > MESSAGE_FILE_MAX_SIZE) {
    throw new BadRequestException('File too large (max 5 MB)');
  }
  const declared = (file.mimeType ?? '').split(';')[0].trim().toLowerCase();
  if (!MESSAGE_FILE_ALLOWED.has(declared)) {
    throw new BadRequestException(
      'File type not allowed. Allowed: JPEG, PNG, WebP, PDF, DOCX, XLSX, TXT, CSV',
    );
  }
  if (!declaredTypeMatchesBytes(declared, file.buffer)) {
    throw new BadRequestException(`The file content does not match ${declared}`);
  }
  const sniffed = sniffDocumentType(file.buffer);
  if (sniffed?.startsWith('image/')) {
    if (!sniffImageType(file.buffer) || !imageSize(file.buffer)) {
      throw new BadRequestException('The image header could not be read');
    }
  }
  if (sniffed === 'text/plain' && looksLikeMarkup(file.buffer)) {
    throw new BadRequestException('HTML/XML content is not allowed as a text file');
  }
  return {
    buffer: file.buffer,
    filename: file.filename,
    mimeType: declared,
  };
}

/**
 * Read side of the subscriber inbox (plan §8 / P5).
 *
 * `telegram_inbound_messages` is written by the capture path (P4) and is
 * append-only from the bot's point of view: this service only lists it and marks
 * rows read, so a message can be re-read but never silently vanish.
 */
/**
 * How long a subscriber message is kept. Photos are never downloaded (only the
 * Telegram file_id is stored), so retention is the row itself; two years is
 * long enough to answer "who said this, and when" for an audit, short enough
 * that the table does not grow forever. `TELEGRAM_INBOUND_RETENTION_DAYS=0`
 * turns the purge off.
 */
const RETENTION_DEFAULT_DAYS = 730;

@Injectable()
export class MessagesService {
  private readonly logger = new Logger(MessagesService.name);

  constructor(
    private prisma: PrismaService,
    private telegram: TelegramService,
    private audit: AuditService,
  ) {}

  /**
   * Daily retention purge (plan P9). Announcement replies are historical
   * evidence, so the window is generous; once a message is past it, its link to
   * a notice was already resolved and it can go.
   */
  @Cron('0 30 3 * * *')
  async retentionCron() {
    const raw = process.env.TELEGRAM_INBOUND_RETENTION_DAYS;
    const days = raw == null || raw === '' ? RETENTION_DEFAULT_DAYS : Number(raw);
    if (!Number.isFinite(days) || days <= 0) return 0;
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const res = await this.prisma.telegramInboundMessage.deleteMany({
      where: { receivedAt: { lt: cutoff } },
    });
    if (res.count > 0) {
      this.logger.log(`purged ${res.count} subscriber message(s) older than ${days} day(s)`);
    }
    return res.count;
  }

  // ---------- validation ----------

  private oneOf<T extends string>(value: string | undefined, allowed: readonly T[], field: string): T | undefined {
    if (value == null || value === '') return undefined;
    if (!(allowed as readonly string[]).includes(value)) {
      throw new BadRequestException(`${field} must be one of: ${allowed.join(', ')}`);
    }
    return value as T;
  }

  private paging(query: MessageQuery) {
    const page = Math.max(1, Number.parseInt(query.page ?? '1', 10) || 1);
    const raw = Number.parseInt(query.pageSize ?? String(PAGE_SIZE_DEFAULT), 10) || PAGE_SIZE_DEFAULT;
    const pageSize = Math.min(PAGE_SIZE_MAX, Math.max(1, raw));
    return { page, pageSize, skip: (page - 1) * pageSize };
  }

  /** Resolve the thread filter: an announcement id, `none` (General), or everything. */
  private threadFilter(announcementId?: string): Prisma.TelegramInboundMessageWhereInput {
    if (announcementId == null || announcementId === '' || announcementId === 'all') return {};
    if (announcementId === GENERAL) return { announcementId: null };
    return { announcementId };
  }

  /**
   * Rows whose sender owes an acknowledgement (the tab's "Not acked" list).
   *
   * Ack records point at (announcement, user), so this cannot be a plain column
   * filter: we read the ack-requiring announcements and their acked senders, then
   * ask for "this announcement AND not one of those senders" per announcement.
   * Bounded by the number of ack-requiring notices, which is small by design.
   */
  private async pendingAckFilter(): Promise<Prisma.TelegramInboundMessageWhereInput> {
    const announcements = await this.prisma.announcement.findMany({
      where: { requiresAck: true },
      select: { id: true },
    });
    if (announcements.length === 0) return { id: { in: [] } }; // matches nothing
    const reads = await this.prisma.announcementRead.findMany({
      where: { announcementId: { in: announcements.map((a) => a.id) }, ackAt: { not: null } },
      select: { announcementId: true, userId: true },
    });
    const ackedBy = new Map<string, string[]>();
    for (const r of reads) {
      const list = ackedBy.get(r.announcementId);
      if (list) list.push(r.userId);
      else ackedBy.set(r.announcementId, [r.userId]);
    }
    return {
      OR: announcements.map((a) => {
        const acked = ackedBy.get(a.id);
        // a null sender can never acknowledge, so they are not a chase target
        return acked
          ? { announcementId: a.id, userId: { notIn: acked } }
          : { announcementId: a.id, userId: { not: null } };
      }),
    };
  }

  // ---------- GET /messages/threads ----------

  /** Totals for a fixed slice of the inbox (used by the two non-announcement buckets). */
  private async bucket(where: Prisma.TelegramInboundMessageWhereInput) {
    const [total, unread, last] = await Promise.all([
      this.prisma.telegramInboundMessage.count({ where }),
      this.prisma.telegramInboundMessage.count({ where: { ...where, state: 'NEW' } }),
      this.prisma.telegramInboundMessage.aggregate({ where, _max: { receivedAt: true } }),
    ]);
    return { total, unread, lastAt: last._max.receivedAt ?? null };
  }

  /**
   * One row per announcement that has at least one reply, plus the two buckets
   * that are not tied to a notice: **direct messages** the subscriber wrote to
   * the bot, and **vehicle trips** — the messages a trip flow consumed (car
   * form, reject reason, odometer, ETA, command). Keeping them apart means the
   * inbox no longer mixes driver chatter with things people actually wrote.
   * Threads are ordered by their newest message, so a fresh reply lifts its
   * notice to the top.
   */
  /**
   * One row per person the bot has ever talked to (any stored row, either
   * direction), newest conversation first: the mock chat list. Identity is
   * joined like `list()` does, and a row sent by an admin (OUT, userId = the
   * admin) must not rename the partner — for OUT rows the partner is the
   * chat's user/driver, resolved from the chat's own IN rows, else from the
   * linked account behind the chatId.
   *
   * `source=direct|trips` narrows which rows count, so the Direct list shows
   * only people with a direct conversation and Trips only drivers the trip
   * flow consumed a message from. Preview/time/unread follow the same rows.
   */
  async conversations(query: MessageQuery = {}) {
    const source = this.oneOf(query.source, ['direct', 'trips'] as const, 'source');
    const where: Prisma.TelegramInboundMessageWhereInput =
      source === 'trips'
        ? { handledBy: { notIn: ['GENERAL', 'ANNOUNCEMENT_REPLY'] } }
        : source === 'direct'
          ? { announcementId: null, handledBy: { in: ['GENERAL', 'ANNOUNCEMENT_REPLY'] } }
          : {};

    // Bounded work, however long the table lives:
    //  1. groupBy gives each chat's total + unread + last time in one pass;
    //  2. only the newest chats (CONV_LIST_MAX) reach the next step;
    //  3. per chat we fetch only its newest row (preview/identity) plus its
    //     newest IN row (the partner — an OUT row names the admin, not them).
    // Chats are therefore read in at most CONV_LIST_MAX small queries, never
    // by loading every stored message.
    const CONV_LIST_MAX = 100;
    const groups = await this.prisma.telegramInboundMessage.groupBy({
      by: ['chatId', 'state'],
      where,
      _count: { _all: true },
      _max: { receivedAt: true },
    });
    const perChat = new Map<string, { total: number; unread: number; lastAt: Date | null }>();
    for (const g of groups) {
      const agg = perChat.get(g.chatId) ?? { total: 0, unread: 0, lastAt: null };
      agg.total += g._count._all;
      if (g.state === 'NEW') agg.unread += g._count._all;
      const last = g._max.receivedAt;
      if (last && (!agg.lastAt || last > agg.lastAt)) agg.lastAt = last;
      perChat.set(g.chatId, agg);
    }
    const chatIds = [...perChat.entries()]
      .sort((a, b) => (b[1].lastAt?.getTime() ?? 0) - (a[1].lastAt?.getTime() ?? 0))
      .slice(0, CONV_LIST_MAX)
      .map(([chatId]) => chatId);

    const rowSelect = {
      chatId: true,
      userId: true,
      driverId: true,
      senderName: true,
      text: true,
      documentName: true,
      kind: true,
      direction: true,
      receivedAt: true,
    } as const;
    const [latestRows, inboundRows] = await Promise.all([
      Promise.all(
        chatIds.map((chatId) =>
          this.prisma.telegramInboundMessage.findFirst({
            where: { ...where, chatId },
            orderBy: [{ receivedAt: 'desc' }],
            select: rowSelect,
          }),
        ),
      ),
      Promise.all(
        chatIds.map((chatId) =>
          this.prisma.telegramInboundMessage.findFirst({
            where: { ...where, chatId, direction: 'IN' },
            orderBy: [{ receivedAt: 'desc' }],
            select: rowSelect,
          }),
        ),
      ),
    ]);
    const latestByChat = new Map<string, (typeof latestRows)[number]>();
    const inboundByChat = new Map<string, (typeof inboundRows)[number]>();
    chatIds.forEach((chatId, i) => {
      const latest = latestRows[i];
      if (latest) latestByChat.set(chatId, latest);
      const inbound = inboundRows[i];
      if (inbound) inboundByChat.set(chatId, inbound);
    });

    const userIds = new Set<string>();
    const driverIds = new Set<string>();
    for (const r of inboundByChat.values()) {
      if (!r) continue;
      if (r.userId) userIds.add(r.userId);
      if (r.driverId) driverIds.add(r.driverId);
    }
    type ConvUser = {
      id: string;
      fullName: string;
      telegramChatId: string | null;
      employee: { department: { name: string } | null } | null;
      userRoles: { role: { name: string } }[];
    };
    type ConvDriver = { id: string; name: string; telegramChatId: string | null };
    const [users, drivers]: [ConvUser[], ConvDriver[]] = await Promise.all([
      userIds.size
        ? (this.prisma.user.findMany({
            where: { id: { in: [...userIds] } },
            select: {
              id: true,
              fullName: true,
              telegramChatId: true,
              employee: { select: { department: { select: { name: true } } } },
              userRoles: { select: { role: { select: { name: true } } } },
            },
          }) as unknown as Promise<ConvUser[]>)
        : Promise.resolve([] as ConvUser[]),
      driverIds.size
        ? (this.prisma.driver.findMany({
            where: { id: { in: [...driverIds] } },
            select: { id: true, name: true, telegramChatId: true },
          }) as Promise<ConvDriver[]>)
        : Promise.resolve([] as ConvDriver[]),
    ]);
    const userById = new Map(users.map((u) => [u.id, u]));
    const driverById = new Map(drivers.map((d) => [d.id, d]));
    // Chats whose newest IN row names nobody linked (or that only ever got an
    // OUT row): resolve the partner by the account behind the chatId. Resolve
    // the chatIds we do not know yet in one bounded lookup each.
    const knownUserChats = new Set(users.filter((u) => u.telegramChatId).map((u) => u.telegramChatId as string));
    const unknownChats = chatIds.filter((id) => {
      const r = inboundByChat.get(id);
      return !(r?.userId || r?.driverId) && !knownUserChats.has(id);
    });
    const fallbackUsers = unknownChats.length
      ? ((await this.prisma.user.findMany({
          where: { telegramChatId: { in: unknownChats } },
          select: {
            id: true,
            fullName: true,
            telegramChatId: true,
            employee: { select: { department: { select: { name: true } } } },
            userRoles: { select: { role: { select: { name: true } } } },
          },
        })) as unknown as ConvUser[])
      : [];
    const fallbackDrivers = unknownChats.length
      ? await this.prisma.driver.findMany({
          where: { telegramChatId: { in: unknownChats } },
          select: { id: true, name: true, telegramChatId: true },
        })
      : [];
    const userByChat = new Map<string, ConvUser>();
    for (const u of [...users, ...fallbackUsers]) if (u.telegramChatId) userByChat.set(u.telegramChatId, u);
    const driverByChat = new Map<string, ConvDriver>();
    for (const d of [...drivers, ...fallbackDrivers]) if (d.telegramChatId) driverByChat.set(d.telegramChatId, d);

    const previewOf = (r: NonNullable<(typeof latestRows)[number]>) =>
      (r.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) ||
      (r.kind === 'DOCUMENT' ? r.documentName ?? 'Document' : 'Photo');

    return chatIds
      .map((chatId) => {
        const agg = perChat.get(chatId)!;
        const latest = latestByChat.get(chatId);
        const inbound = inboundByChat.get(chatId);
        const userRow = inbound?.userId ? userById.get(inbound.userId) : undefined;
        const driverRow = inbound?.driverId ? driverById.get(inbound.driverId) : undefined;
        const fallbackUser = userRow ?? userByChat.get(chatId);
        const fallbackDriver = driverRow ?? driverByChat.get(chatId);
        const partnerId = userRow?.id ?? driverRow?.id ?? fallbackUser?.id ?? fallbackDriver?.id ?? chatId;
        const name =
          userRow?.fullName ?? driverRow?.name ?? fallbackUser?.fullName ?? fallbackDriver?.name ?? inbound?.senderName ?? latest?.senderName ?? 'Unknown sender';
        const subtitle =
          userRow?.employee?.department?.name ??
          (userRow?.userRoles?.map((r) => r.role.name.replace(/_/g, ' ')).join(', ') || null) ??
          fallbackUser?.employee?.department?.name ??
          (fallbackUser?.userRoles?.map((r) => r.role.name.replace(/_/g, ' ')).join(', ') || null) ??
          (driverRow || fallbackDriver ? 'Driver' : null);
        return {
          chatId,
          kind: (driverRow || fallbackDriver ? 'driver' : 'user') as 'user' | 'driver',
          partnerId,
          name,
          subtitle,
          linked: !!(userRow || driverRow || fallbackUser || fallbackDriver),
          preview: latest ? previewOf(latest) : '',
          lastAt: agg.lastAt,
          total: agg.total,
          unread: agg.unread,
        };
      })
      .sort((x, y) => (y.lastAt?.getTime() ?? 0) - (x.lastAt?.getTime() ?? 0));
  }

  async threads() {
    const groups = await this.prisma.telegramInboundMessage.groupBy({
      by: ['announcementId', 'state'],
      where: { announcementId: { not: null } },
      _count: { _all: true },
      _max: { receivedAt: true },
    });

    const perThread = new Map<string, { total: number; unread: number; lastAt: Date | null }>();
    for (const g of groups) {
      if (!g.announcementId) continue;
      const agg = perThread.get(g.announcementId) ?? { total: 0, unread: 0, lastAt: null };
      agg.total += g._count._all;
      if (g.state === 'NEW') agg.unread += g._count._all;
      const last = g._max.receivedAt;
      if (last && (!agg.lastAt || last > agg.lastAt)) agg.lastAt = last;
      perThread.set(g.announcementId, agg);
    }

    const ids = [...perThread.keys()];
    const announcements = ids.length
      ? await this.prisma.announcement.findMany({
          where: { id: { in: ids } },
          select: { id: true, code: true, title: true, publishAt: true, requiresAck: true, status: true },
        })
      : [];
    const byId = new Map(announcements.map((a) => [a.id, a]));

    const threads = ids
      .map((id) => {
        const a = byId.get(id);
        const agg = perThread.get(id)!;
        return {
          announcementId: id,
          code: a?.code ?? null,
          title: a?.title ?? 'Deleted announcement',
          status: a?.status ?? null,
          publishAt: a?.publishAt ?? null,
          requiresAck: a?.requiresAck ?? false,
          total: agg.total,
          unread: agg.unread,
          lastAt: agg.lastAt,
        };
      })
      // newest reply first; a thread with no timestamp can only be empty/lost
      .sort((x, y) => (y.lastAt?.getTime() ?? 0) - (x.lastAt?.getTime() ?? 0));

    // `GENERAL` is the alias for the direct bucket; `trips` is its own count.
    const directWhere: Prisma.TelegramInboundMessageWhereInput = {
      announcementId: null,
      handledBy: { in: ['GENERAL', 'ANNOUNCEMENT_REPLY'] },
    };
    const [general, trips] = await Promise.all([
      this.bucket(directWhere),
      this.bucket({ handledBy: { notIn: ['GENERAL', 'ANNOUNCEMENT_REPLY'] } }),
    ]);
    const conversations = await this.conversations();
    return { general, trips, threads, conversations };
  }

  // ---------- GET /messages ----------

  /**
   * The one place an inbox query becomes SQL. `list()` adds `state` on top (a
   * view-only filter); bucket, thread, chips, search and ack all live here, so
   * "Mark these N read" clears exactly the rows on screen instead of a second
   * copy of the same rules drifting away from this one.
   */
  private async messageWhere(query: MessageQuery): Promise<Prisma.TelegramInboundMessageWhereInput> {
    const kind = this.oneOf<InboundMessageKind>(query.kind, KINDS, 'kind');
    const ack = this.oneOf(query.ack, ['pending'] as const, 'ack');
    // An inbox filter, not a query language: trim and clip the search instead of
    // failing a request the admin typed into a box.
    const q = (query.q ?? '').trim().slice(0, 100);

    // `IN_PROGRESS` is the tab's word for "a bot flow already took this one"
    // (odometer, reject reason, ETA, car form, command) — one alias instead of
    // five handledBy values in the URL.
    const handledWhere: Prisma.TelegramInboundMessageWhereInput =
      query.handledBy === 'IN_PROGRESS'
        ? { handledBy: { notIn: ['GENERAL', 'ANNOUNCEMENT_REPLY'] } }
        : (() => {
            const h = this.oneOf<InboundMessageHandledBy>(query.handledBy, HANDLED_BY, 'handledBy');
            return h ? { handledBy: h } : {};
          })();

    // One person's whole conversation with the bot (direct + their trip-flow
    // answers + their notice replies): the line is the chat itself, so every
    // stored row with this chatId qualifies whatever handled it.
    const partnerWhere: Prisma.TelegramInboundMessageWhereInput = query.chatId ? { chatId: query.chatId } : {};

    // Two buckets with the same rule as `threads()`: a message the trip flow
    // consumed lives under Vehicle trips, everything else the subscriber wrote
    // to the bot is a direct message.
    const source = this.oneOf(query.source, ['trips', 'direct'] as const, 'source');
    const sourceWhere: Prisma.TelegramInboundMessageWhereInput =
      source === 'trips'
        ? { handledBy: { notIn: ['GENERAL', 'ANNOUNCEMENT_REPLY'] } }
        : source === 'direct'
          ? { announcementId: null, handledBy: { in: ['GENERAL', 'ANNOUNCEMENT_REPLY'] } }
          : {};

    // handledBy and source describe the same column, so they cannot be spread
    // into one object: whichever came last silently won, and a filtered inbox
    // returned everything ("Announcement replies" under Direct showed all of
    // it). They compose as AND instead, like the ack filter already does.
    const and: Prisma.TelegramInboundMessageWhereInput[] = [handledWhere, sourceWhere, partnerWhere].filter(
      (w) => Object.keys(w).length > 0,
    );
    if (ack === 'pending') and.push(await this.pendingAckFilter());
    if (q) {
      and.push({
        OR: [
          { text: { contains: q, mode: 'insensitive' } },
          { senderName: { contains: q, mode: 'insensitive' } },
          { documentName: { contains: q, mode: 'insensitive' } },
        ],
      });
    }
    return {
      ...(query.chatId
        ? {}
        : source === 'direct'
          ? {}
          : this.threadFilter(query.announcementId)),
      ...(kind ? { kind } : {}),
      ...(and.length ? { AND: and } : {}),
    };
  }

  /**
   * Paged messages, newest first. Sender identity is joined here (the table only
   * stores ids) and `ackAt` comes from the announcement read/ack record of that
   * same sender, so the tab can show "answered + acknowledged" on one row.
   */
  async list(query: MessageQuery) {
    const state = this.oneOf<InboundMessageState>(query.state, STATES, 'state');
    const { page, pageSize, skip } = this.paging(query);
    const where: Prisma.TelegramInboundMessageWhereInput = {
      ...(await this.messageWhere(query)),
      ...(state ? { state } : {}),
    };

    const [total, unread, rows] = await Promise.all([
      this.prisma.telegramInboundMessage.count({ where }),
      this.prisma.telegramInboundMessage.count({ where: { ...where, state: 'NEW' } }),
      this.prisma.telegramInboundMessage.findMany({
        where,
        orderBy: [{ receivedAt: 'desc' }, { telegramMessageId: 'desc' }],
        skip,
        take: pageSize,
        select: {
          id: true,
          chatId: true,
          telegramMessageId: true,
          replyToMessageId: true,
          mediaGroupId: true,
          userId: true,
          driverId: true,
          senderName: true,
          kind: true,
          text: true,
          photoFileId: true,
          photoWidth: true,
          photoHeight: true,
          documentName: true,
          announcementId: true,
          handledBy: true,
          state: true,
          direction: true,
          readAt: true,
          receivedAt: true,
        },
      }),
    ]);

    const userIds = [...new Set(rows.map((r) => r.userId).filter((v): v is string => !!v))];
    const users = userIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, fullName: true, employee: { select: { department: { select: { name: true } } } } },
        })
      : [];
    const userById = new Map(users.map((u) => [u.id, u]));

    // one query for the ack state of every (announcement, sender) pair on the page
    const acks = new Map<string, Date | null>();
    const pairs = rows.filter((r) => r.announcementId && r.userId);
    if (pairs.length) {
      const reads = await this.prisma.announcementRead.findMany({
        where: {
          OR: pairs.map((r) => ({ announcementId: r.announcementId!, userId: r.userId! })),
        },
        select: { announcementId: true, userId: true, ackAt: true },
      });
      for (const r of reads) acks.set(`${r.announcementId}:${r.userId}`, r.ackAt);
    }

    // 🛣️ A trip-flow message says nothing about which trip it belongs to — an
    // odometer reading is often just "167396". The row knows who wrote it, so
    // the trip is the assignment that driver held when it arrived; attach it so
    // the bubble can show a car/doc chip that links to the trip.
    const tripByRow = await this.assignmentsForRows(rows);

    const items = rows.map((r) => {
      const u = r.userId ? userById.get(r.userId) : undefined;
      return {
        id: r.id,
        chatId: r.chatId,
        messageId: r.telegramMessageId != null ? r.telegramMessageId.toString() : null,
        replyToMessageId: r.replyToMessageId != null ? r.replyToMessageId.toString() : null,
        mediaGroupId: r.mediaGroupId,
        sender: {
          userId: r.userId,
          driverId: r.driverId,
          name: u?.fullName ?? r.senderName ?? null,
          department: u?.employee?.department?.name ?? null,
          linked: !!(r.userId || r.driverId),
        },
        kind: r.kind,
        text: r.text === null ? null : maskLoginPassword(r.text),
        photo: r.photoFileId
          ? { fileId: r.photoFileId, width: r.photoWidth, height: r.photoHeight }
          : null,
        documentName: r.documentName,
        announcementId: r.announcementId,
        handledBy: r.handledBy,
        state: r.state,
        direction: r.direction,
        readAt: r.readAt,
        receivedAt: r.receivedAt,
        ackAt: r.announcementId && r.userId ? (acks.get(`${r.announcementId}:${r.userId}`) ?? null) : null,
        trip: tripByRow.get(r.id) ?? null,
      };
    });

    return { items, total, unread, page, pageSize };
  }

  /**
   * The car assignment behind each trip-flow message, keyed by message id.
   *
   * Only the flows that answer inside one live trip ask for context: an odometer
   * reading or a delay (ETA). A car form, a rejection reason or a slash command
   * happens outside the trip, so those rows never get a chip — linking them to
   * whatever trip the driver happened to be on was the wrong answer.
   *
   * The row stores the driver, not the request, so the trip is the assignment
   * that driver held when the message arrived: open from `assignedAt` until the
   * driver was actually back (release or back-at-office, an ETA if that slipped),
   * and only when the trip never closed, the booking's planned end. The grace on
   * both sides (a photo sent late, a number typed just before the tap) is six
   * hours, not a day: a longer window reaches into the driver's NEXT trip and
   * hangs its message on the wrong car. No match means no chip, never a guess.
   */
  private async assignmentsForRows(
    rows: Array<{ id: string; driverId: string | null; handledBy: string; receivedAt: Date }>,
  ): Promise<Map<string, { requestId: string; docNumber: string; vehicleNo: string | null }>> {
    const out = new Map<string, { requestId: string; docNumber: string; vehicleNo: string | null }>();
    const mine = rows.filter((r) => r.driverId && (r.handledBy === 'ODOMETER' || r.handledBy === 'ETA'));
    if (!mine.length) return out;
    const GRACE_MS = 6 * 60 * 60 * 1000;
    const times = mine.map((r) => r.receivedAt.getTime());
    const from = new Date(Math.min(...times) - GRACE_MS);
    const to = new Date(Math.max(...times) + GRACE_MS);
    const assignments = await this.prisma.carAssignment.findMany({
      where: {
        driverId: { in: [...new Set(mine.map((r) => r.driverId!))] },
        assignedAt: { lte: to },
        // a trip released before the page's oldest message cannot be behind it
        OR: [{ releasedAt: null }, { releasedAt: { gte: from } }],
      },
      orderBy: { assignedAt: 'asc' },
      select: {
        driverId: true,
        assignedAt: true,
        releasedAt: true,
        driverBackAtOfficeAt: true,
        estimatedReturnAt: true,
        requestId: true,
        request: { select: { docNumber: true } },
        vehicle: { select: { vehicleNo: true } },
        carRequest: { select: { endDate: true } },
      },
    });
    const byDriver = new Map<string, typeof assignments>();
    for (const a of assignments) {
      if (!a.driverId) continue;
      const list = byDriver.get(a.driverId) ?? [];
      list.push(a);
      byDriver.set(a.driverId, list);
    }
    const maxTime = (dates: Array<Date | null | undefined>) => {
      const times = dates.filter((d): d is Date => !!d).map((d) => d.getTime());
      return times.length ? Math.max(...times) : null;
    };
    for (const row of mine) {
      const t = row.receivedAt.getTime();
      let best: (typeof assignments)[number] | null = null;
      for (const a of byDriver.get(row.driverId!) ?? []) {
        // a trip that really closed ends there — its planned end must not keep
        // collecting messages after the car was released
        const closed = maxTime([a.releasedAt, a.driverBackAtOfficeAt]);
        const planned = maxTime([a.estimatedReturnAt, a.carRequest?.endDate]);
        const end = closed ?? planned ?? a.assignedAt.getTime();
        if (t < a.assignedAt.getTime() - GRACE_MS || t > end + GRACE_MS) continue;
        // the latest assignment that was still open at that moment wins
        if (!best || a.assignedAt > best.assignedAt) best = a;
      }
      if (best) {
        out.set(row.id, {
          requestId: best.requestId,
          docNumber: best.request.docNumber,
          vehicleNo: best.vehicle.vehicleNo,
        });
      }
    }
    return out;
  }


  // ---------- POST /messages/:id/reply ----------

  /**
   * Send an admin reply into the conversation a stored message belongs to.
   *
   * Only two kinds of row are answerable: a direct message (no notice) and an
   * announcement reply. A vehicle-trip row is an answer a flow consumed — the bot
   * has an armed capture waiting in that chat, so an admin message would either be
   * swallowed as the driver's next answer or read as an instruction from the
   * system. The guard lives here, not only in the UI.
   */
  async reply(id: string, text: string, actor: { userId: string; username: string }) {
    const body = (text ?? '').trim();
    if (!body) throw new BadRequestException('Message text is required');
    if (body.length > 4000) throw new BadRequestException('A reply is limited to 4000 characters');

    const parent = await this.prisma.telegramInboundMessage.findUnique({
      where: { id },
      select: { id: true, chatId: true, telegramMessageId: true, announcementId: true, handledBy: true },
    });
    if (!parent) throw new NotFoundException('Message not found');
    const answerable =
      parent.announcementId !== null || ['GENERAL', 'ANNOUNCEMENT_REPLY'].includes(parent.handledBy);
    if (!answerable) {
      throw new BadRequestException('Vehicle-trip messages cannot be answered from the inbox');
    }

    // Quote the message the admin picked, so the employee sees which message the
    // answer belongs to instead of a bare message in the chat.
    const quotedId = parent.telegramMessageId != null ? Number(parent.telegramMessageId) : null;
    // Telegram refuses a chat the bot has never spoken in; the send comes back null
    const sent = await this.telegram.sendText(parent.chatId, body, quotedId);
    if (!sent) throw new ServiceUnavailableException('Telegram did not accept the message');

    const row = await this.prisma.telegramInboundMessage.create({
      data: {
        chatId: parent.chatId,
        telegramMessageId: sent.messageId != null ? BigInt(sent.messageId) : null,
        // which stored message this row answers, so the inbox can show the link
        replyToMessageId: parent.telegramMessageId,
        userId: actor.userId,
        senderName: actor.username,
        kind: 'TEXT',
        text: body,
        announcementId: parent.announcementId,
        handledBy: parent.announcementId ? 'ANNOUNCEMENT_REPLY' : 'GENERAL',
        direction: 'OUT',
        state: 'READ', // our own message is never unread
        readAt: new Date(),
        readById: actor.userId,
      },
      select: { id: true },
    });
    await this.audit.log({
      userId: actor.userId,
      username: actor.username,
      action: 'MESSAGE_REPLIED',
      module: 'MESSAGES',
      recordId: row.id,
      newValue: {
        inReplyTo: parent.id,
        quotedMessageId: quotedId,
        chatId: parent.chatId,
        announcementId: parent.announcementId,
        length: body.length,
      },
    });
    return { id: row.id };
  }

  // ---------- POST /messages/:id/file and /messages/send-file ----------

  /**
   * Send one attached photo/document into a conversation the admin is looking
   * at, store the outbound row, and audit it — the file counterpart of `reply()`
   * and `sendDirect()`. Targeting is checked with the same rules as text: a
   * reply needs an answerable parent row, a new chat needs a linked recipient.
   * Telegram rejects a chat the bot has never spoken in; the send then fails
   * loudly instead of storing a row for a message nobody received.
   */
  async sendFile(
    file: { buffer: Buffer; filename: string; mimeType?: string },
    body: { replyToId?: string; userId?: string; driverId?: string; caption?: string },
    actor: { userId: string; username: string },
  ) {
    const caption = (body.caption ?? '').trim();
    if (caption.length > 1024) throw new BadRequestException('A caption is limited to 1024 characters');
    if (!file?.buffer?.length) throw new BadRequestException('Attach a file first');
    const safeFile = validateMessageFile(file);
    await assertSafeUpload(safeFile.buffer, safeFile.mimeType, {
      audit: this.audit,
      userId: actor.userId,
      username: actor.username,
      module: 'MESSAGES',
      filename: safeFile.filename,
    });

    let chatId: string;
    let announcementId: string | null = null;
    let handledBy: InboundMessageHandledBy = 'GENERAL';
    let replyToMessageId: bigint | null = null;
    let quotedId: number | null = null;
    if (body.replyToId) {
      const parent = await this.prisma.telegramInboundMessage.findUnique({
        where: { id: body.replyToId },
        select: { id: true, chatId: true, telegramMessageId: true, announcementId: true, handledBy: true },
      });
      if (!parent) throw new NotFoundException('Message not found');
      const answerable =
        parent.announcementId !== null || ['GENERAL', 'ANNOUNCEMENT_REPLY'].includes(parent.handledBy);
      if (!answerable) {
        throw new BadRequestException('Vehicle-trip messages cannot be answered from the inbox');
      }
      chatId = parent.chatId;
      announcementId = parent.announcementId;
      handledBy = parent.announcementId ? 'ANNOUNCEMENT_REPLY' : 'GENERAL';
      replyToMessageId = parent.telegramMessageId;
      quotedId = parent.telegramMessageId != null ? Number(parent.telegramMessageId) : null;
    } else {
      if (!!body.userId === !!body.driverId) {
        throw new BadRequestException('Pick exactly one recipient (a system user or a driver)');
      }
      const recipient = body.userId
        ? await this.prisma.user.findUnique({ where: { id: body.userId }, select: { telegramChatId: true } })
        : await this.prisma.driver.findUnique({ where: { id: body.driverId }, select: { telegramChatId: true } });
      if (!recipient) throw new NotFoundException('Recipient not found');
      if (!recipient.telegramChatId) throw new BadRequestException('That account has not linked Telegram yet');
      chatId = recipient.telegramChatId;
    }

    const sent = await this.telegram.sendFile(chatId, safeFile, { caption, replyToMessageId: quotedId });
    if (!sent) throw new ServiceUnavailableException('Telegram did not accept the file');

    const row = await this.prisma.telegramInboundMessage.create({
      data: {
        chatId,
        telegramMessageId: sent.messageId != null ? BigInt(sent.messageId) : null,
        replyToMessageId,
        userId: actor.userId,
        senderName: actor.username,
        kind: sent.kind,
        text: caption || null,
        photoFileId: sent.kind === 'PHOTO' ? sent.fileId : null,
        documentName: sent.kind === 'DOCUMENT' ? safeFile.filename : null,
        announcementId,
        handledBy,
        direction: 'OUT',
        state: 'READ',
        readAt: new Date(),
        readById: actor.userId,
      },
      select: { id: true },
    });
    await this.audit.log({
      userId: actor.userId,
      username: actor.username,
      action: 'MESSAGE_FILE_SENT',
      module: 'MESSAGES',
      recordId: row.id,
      newValue: { chatId, kind: sent.kind, fileName: safeFile.filename, inReplyTo: body.replyToId ?? null, hasCaption: !!caption },
    });
    return { id: row.id };
  }

  // ---------- GET /messages/recipients ----------

  /**
   * Everyone a direct message can reach: an ACTIVE system user with a linked
   * chat, or a driver with one. This is the list behind “To — a joined
   * employee”, so the admin picks a real person instead of pasting a chat id.
   */
  async recipients() {
    const [users, drivers] = await Promise.all([
      this.prisma.user.findMany({
        where: { telegramChatId: { not: null }, status: 'ACTIVE' },
        orderBy: { fullName: 'asc' },
        select: {
          id: true,
          username: true,
          fullName: true,
          telegramChatId: true,
          telegramUsername: true,
          employee: { select: { department: { select: { name: true } } } },
          userRoles: { select: { role: { select: { name: true } } } },
        },
      }),
      this.prisma.driver.findMany({
        where: { telegramChatId: { not: null } },
        orderBy: { name: 'asc' },
        select: {
          id: true,
          name: true,
          telegramChatId: true,
          telegramUsername: true,
          vehicles: { select: { vehicleNo: true } },
        },
      }),
    ]);
    return [
      ...users.map((u) => ({
        kind: 'user' as const,
        id: u.id,
        name: u.fullName,
        username: u.username,
        chatId: u.telegramChatId as string,
        telegramUsername: u.telegramUsername,
        subtitle:
          u.employee?.department?.name ??
          (u.userRoles.map((r) => r.role.name.replace(/_/g, ' ')).join(', ') || null),
      })),
      ...drivers.map((d) => ({
        kind: 'driver' as const,
        id: d.id,
        name: d.name,
        username: null,
        chatId: d.telegramChatId as string,
        telegramUsername: d.telegramUsername,
        subtitle: d.vehicles.length
          ? `Driver · ${d.vehicles.map((v) => v.vehicleNo).join(', ')}`
          : 'Driver',
      })),
    ];
  }

  // ---------- POST /messages/send ----------

  /**
   * Open a direct chat with a linked subscriber. `reply()` quotes a stored
   * message; a chat that was never used has none, so this sends the first
   * message and stores it as an OUT row in the same transcript.
   *
   * The login template is the only message that carries a credential: the text
   * is composed here, the password never reaches the audit log, and only a
   * SYSTEM_ADMIN may ask for it — a messages.reply holder cannot mint it by
   * posting the template from the browser.
   */
  async sendDirect(
    body: {
      userId?: string;
      driverId?: string;
      text?: string;
      template?: string;
      password?: string;
      url?: string;
    },
    actor: { userId: string; username: string; roles?: { name: string }[] },
  ) {
    if (!!body.userId === !!body.driverId) {
      throw new BadRequestException('Pick exactly one recipient (a system user or a driver)');
    }
    const recipient = body.userId
      ? await this.prisma.user.findUnique({
          where: { id: body.userId },
          select: { id: true, username: true, fullName: true, telegramChatId: true },
        })
      : await this.prisma.driver.findUnique({
          where: { id: body.driverId },
          select: { id: true, name: true, telegramChatId: true },
        });
    if (!recipient) throw new NotFoundException('Recipient not found');
    if (!recipient.telegramChatId) {
      throw new BadRequestException('That account has not linked Telegram yet');
    }

    const login = body.template === 'LOGIN';
    let text = (body.text ?? '').trim();
    if (login) {
      if (!actor.roles?.some((r) => r.name === 'SYSTEM_ADMIN')) {
        throw new ForbiddenException('Only a System Admin can send login details');
      }
      if (!body.userId) {
        throw new BadRequestException('Login details can only go to a system user account');
      }
      const password = body.password ?? '';
      if (!password.trim()) throw new BadRequestException('Type the password to send');
      if (password.length > 128) {
        throw new BadRequestException('Password must be at most 128 characters');
      }
      const url = (body.url ?? '').trim();
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new BadRequestException('Login URL must be a full http(s) address');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new BadRequestException('Login URL must be a full http(s) address');
      }
      const username = 'username' in recipient ? recipient.username : '';
      if (!username) throw new BadRequestException('That account has no username to send');
      text = [
        '🔐 AMS — login details',
        `URL: ${url}`,
        `Username: ${username}`,
        `Password: ${password}`,
        '',
        'Sign in with these details. Please change the password after the first sign-in.',
      ].join('\n');
    }
    if (!text) throw new BadRequestException('Message text is required');
    if (text.length > 4000) throw new BadRequestException('A message is limited to 4000 characters');

    const chatId = recipient.telegramChatId;
    const sent = await this.telegram.sendText(chatId, text);
    if (!sent) throw new ServiceUnavailableException('Telegram did not accept the message');

    const row = await this.prisma.telegramInboundMessage.create({
      data: {
        chatId,
        telegramMessageId: sent.messageId != null ? BigInt(sent.messageId) : null,
        userId: actor.userId,
        senderName: actor.username,
        kind: 'TEXT',
        // Telegram already got the full text; the transcript keeps the mask
        text: maskLoginPassword(text),
        announcementId: null,
        handledBy: 'GENERAL',
        direction: 'OUT',
        state: 'READ',
        readAt: new Date(),
        readById: actor.userId,
      },
      select: { id: true },
    });
    await this.audit.log({
      userId: actor.userId,
      username: actor.username,
      action: 'MESSAGE_SENT',
      module: 'MESSAGES',
      recordId: row.id,
      // what went out and to whom — never the password itself
      newValue: {
        chatId,
        recipient: 'fullName' in recipient ? recipient.fullName : recipient.name,
        template: login ? 'LOGIN' : 'TEXT',
        length: text.length,
      },
    });
    return { id: row.id };
  }

  // ---------- GET /messages/:id/photo ----------

  /** Telegram file id behind a stored photo message (null = text/doc). */
  async photoFileFor(id: string): Promise<string | null> {
    const row = await this.prisma.telegramInboundMessage.findUnique({
      where: { id },
      select: { photoFileId: true },
    });
    return row?.photoFileId ?? null;
  }

  // ---------- GET /messages/unread-count ----------

  /** Badge count for the tab (one number, no page payload). */
  async unreadCount() {
    const count = await this.prisma.telegramInboundMessage.count({ where: { state: 'NEW' } });
    return { count };
  }

  // ---------- POST /messages/:id/read ----------

  async markRead(id: string, userId: string) {
    const row = await this.prisma.telegramInboundMessage.findUnique({ where: { id }, select: { id: true } });
    if (!row) throw new NotFoundException('Message not found');
    await this.prisma.telegramInboundMessage.update({
      where: { id },
      data: { state: 'READ', readAt: new Date(), readById: userId },
    });
    return { ok: true, id };
  }

  // ---------- POST /messages/read-all ----------

  /**
   * Clear a thread (`announcementId=<id>`), just General (`none`), or everything
   * (no param / `all`). Only NEW rows are touched, so the who/when of an earlier
   * read is never overwritten.
   */
  async readAll(query: MessageQuery, userId: string) {
    // the SAME where the list built: a chip or a search clears exactly what it
    // counts, and a stale `state`/paging parameter cannot widen it
    const where: Prisma.TelegramInboundMessageWhereInput = {
      ...(await this.messageWhere(query)),
      state: 'NEW',
    };
    const { count } = await this.prisma.telegramInboundMessage.updateMany({
      where,
      data: { state: 'READ', readAt: new Date(), readById: userId },
    });
    return { updated: count };
  }
}
