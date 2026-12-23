import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { WorkflowService } from '../workflow/workflow.module';
import { TelegramService } from '../telegram/telegram.service';
import { MeetingRoomsService } from './meeting-rooms.service';
import { fillTemplate } from '../settings/odo-reject-templates';
import { DEFAULT_DRIVER_TEMPLATES, DriverTemplates, resolveDriverTemplates } from '../settings/driver-templates';

/**
 * Telegram `/meeting` — a bound AMS user files a meeting-room request from
 * the chat, the same shape as the `/car` form in CarsModule: one live card
 * that re-renders after every answer, `Field: value` lines in any order,
 * quick-time buttons, and a Submit that creates + submits through the very
 * same MeetingRoomsService / WorkflowService the web UI uses (numbering,
 * audit, approval mirror — nothing bypassed, nobody else's account).
 *
 * Callback data is `mtgf:*` (short — the 64-byte Telegram limit) and ONLY
 * the newest card per chat may drive the draft, exactly like `/car`.
 */

const MEETING_TTL_MS = 15 * 60 * 1000;

type Draft = Record<string, string | number | undefined>;

@Injectable()
export class TelegramMeetingActionsService {
  private readonly logger = new Logger(TelegramMeetingActionsService.name);

  constructor(
    private prisma: PrismaService,
    private rooms: MeetingRoomsService,
    private workflow: WorkflowService,
    private telegram: TelegramService,
  ) {}

  /** Editable wording (Settings → Driver Messages); refreshed on every entry. */
  private tplCache: DriverTemplates = DEFAULT_DRIVER_TEMPLATES;
  private async tpl(): Promise<DriverTemplates> {
    this.tplCache = await resolveDriverTemplates(this.telegram);
    return this.tplCache;
  }

  /** Called by MeetingRoomsModule bootstrap: hook the poll loop. */
  wire() {
    this.telegram.meetingRequests = {
      handleCommand: async (text, chatId) => {
        await this.handleMeetingCommand(text, chatId);
        return true;
      },
      handleText: (text, chatId) => this.handleMeetingText(text, chatId),
      hasPending: (chatId) => this.hasPending(chatId),
      handleCallback: (data, chatId, callbackId, messageId) => this.handleCallback(data, chatId, callbackId, messageId),
    };
  }

  /** Public view used by the poll loop and tests: is a /meeting form open in this chat? */
  hasPending(chatId: string): boolean {
    return this.pendingMeetings.has(chatId);
  }

  /** Public snapshot of the live /meeting draft (undefined when none). */
  getDraft(chatId: string): Draft | undefined {
    return this.pendingMeetings.get(chatId)?.draft;
  }

  /** Public id of the live /meeting card message (undefined when none is tracked). */
  getMeetingCardMessageId(chatId: string): number | undefined {
    return this.meetingCardMessages.get(chatId);
  }

  // ============================================================ /meeting form

  /** Pending /meeting drafts per chat (never persisted — 15 min TTL, like /car). */
  private pendingMeetings = new Map<string, { draft: Draft; at: number }>();
  /** Live card message id per chat — only the newest card may be tapped. */
  private meetingCardMessages = new Map<string, number>();

  private static readonly MEETING_FIELDS: { key: string; aliases: string[] }[] = [
    { key: 'title', aliases: ['title', 'subject', 'meeting', 'ခေါင်းစဉ်', 'အစည်းအဝေးခေါင်းစဉ်'] },
    { key: 'start', aliases: ['start', 'start time', 'စတင်ချိန်', 'စချိန်'] },
    { key: 'end', aliases: ['end', 'end time', 'ပြီးဆုံးချိန်', 'ပြီးချိန်'] },
    { key: 'attendees', aliases: ['attendees', 'pax', 'တက်ရောက်သူ', 'လိုက်ပါသူ', 'လူဦးရေ'] },
    { key: 'type', aliases: ['type', 'meeting type', 'အမျိုးအစား'] },
    { key: 'external', aliases: ['external', 'external companies', 'company', 'ပြင်ပကုမ္ပဏီ'] },
    { key: 'names', aliases: ['names', 'attendee names', 'တက်ရောက်သူများ'] },
    { key: 'it', aliases: ['it', 'it assist', 'it လိုအပ်'] },
    { key: 'driver', aliases: ['driver', 'reserved driver', 'driver လိုအပ်'] },
    { key: 'services', aliases: ['services', 'service', 'ဧည့်ခံရန်'] },
    { key: 'notes', aliases: ['notes', 'agenda', 'description', 'မှတ်ချက်'] },
  ];

  /** Resolve the AMS user bound to this Telegram chat (null = not authorized). */
  private async boundUser(chatId: string) {
    return this.prisma.user.findFirst({
      where: { telegramChatId: chatId, status: 'ACTIVE' },
      select: { id: true, username: true, fullName: true },
    });
  }

  /** /meeting — open (or re-show) the form card. `/meeting <title>` prefills the title. */
  async handleMeetingCommand(text: string, chatId: string): Promise<void> {
    const tpl = await this.tpl();
    const user = await this.boundUser(chatId);
    if (!user) {
      await this.telegram.sendRaw(chatId, tpl.notLinkedAccount);
      return;
    }
    const draft: Draft = { attendees: 1, type: 'INTERNAL' };
    const rest = text.split(/\s+/).slice(1).join(' ').trim();
    if (rest) draft.title = rest;
    const hadConversation = this.pendingMeetings.has(chatId);
    this.pendingMeetings.set(chatId, { draft, at: Date.now() });
    this.sweepMeetingDrafts();
    // a brand-new /meeting must post FRESH at the bottom (same rule as /car)
    if (!hadConversation) this.meetingCardMessages.delete(chatId);
    await this.sendMeetingCard(chatId, this.renderMeetingCard(chatId));
  }

  /** Text arriving while a /meeting conversation is open — field answers or /cancel. */
  async handleMeetingText(text: string, chatId: string): Promise<void> {
    const entry = this.pendingMeetings.get(chatId);
    if (!entry) return;
    const tpl = await this.tpl();
    if (Date.now() - entry.at > MEETING_TTL_MS) {
      this.pendingMeetings.delete(chatId);
      await this.sendMeetingCard(chatId, tpl.meetFormExpired, { keyboard: 'none' });
      this.meetingCardMessages.delete(chatId);
      return;
    }
    if (text === '/cancel') {
      this.pendingMeetings.delete(chatId);
      await this.sendMeetingCard(chatId, tpl.meetCancelledText, { keyboard: 'none' });
      this.meetingCardMessages.delete(chatId);
      return;
    }
    // re-issuing /meeting while open starts a FRESH form (the poll loop routes it here)
    if (/^\/meeting(@\w+)?(\s|$)/i.test(text)) {
      await this.handleMeetingCommand(text, chatId);
      return;
    }

    entry.at = Date.now();
    const normalized = TelegramMeetingActionsService.toAsciiDigits(text.replace(/：/g, ':').replace(/ /g, ' '));
    const unknownKeys: string[] = [];
    const warnings: string[] = [];
    for (const rawLine of normalized.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const bare = line.toLowerCase().replace(/[\s!.,]/g, '');

      // toggle words on their own — "it" / "driver"
      if (bare === 'it' || bare === 'itassist') {
        entry.draft.it = entry.draft.it ? undefined : 1;
        continue;
      }
      if (bare === 'driver') {
        entry.draft.driver = entry.draft.driver ? undefined : 1;
        continue;
      }
      // a bare date/time fills Start first, then End
      if (TelegramMeetingActionsService.parseMeetingDateStatic(line)) {
        await this.setMeetingField(entry.draft, entry.draft.start ? 'end' : 'start', line);
        continue;
      }
      // "4:00 PM" — rewrites the TIME, keeps the day already on Start (today if none)
      const tShort = TelegramMeetingActionsService.parseTimeShorthandStatic(line);
      if (tShort) {
        const datePart = String(entry.draft.start ?? '').split(' ')[0] || TelegramMeetingActionsService.todayYangonStatic();
        await this.setMeetingField(entry.draft, 'start', `${datePart} ${tShort.time}`);
        continue;
      }
      // a lone number is the attendee count once a title exists
      if (/^\d{1,4}$/.test(line) && entry.draft.title) {
        await this.setMeetingField(entry.draft, 'attendees', line);
        continue;
      }
      // a KNOWN label ("Title: ...", "ခေါင်းစဉ်: ...") wins over the bare-title
      // reading — otherwise the whole "Title: Budget review" line becomes the title
      const sepPre = line.indexOf(':');
      if (sepPre > 0) {
        const keyPre = line.slice(0, sepPre).trim().toLowerCase();
        const fieldPre = TelegramMeetingActionsService.MEETING_FIELDS.find((f) => f.aliases.includes(keyPre));
        if (fieldPre) {
          const warning = await this.setMeetingField(entry.draft, fieldPre.key, line.slice(sepPre + 1).trim());
          if (warning) warnings.push(warning);
          continue;
        }
      }
      // plain typing: first bare line is the meeting title
      if (!entry.draft.title) {
        await this.setMeetingField(entry.draft, 'title', line);
        continue;
      }

      const sep = line.indexOf(':');
      if (sep <= 0) {
        unknownKeys.push(line.slice(0, 40));
        continue;
      }
      const key = line.slice(0, sep).trim().toLowerCase();
      const value = line.slice(sep + 1).trim();
      const field = TelegramMeetingActionsService.MEETING_FIELDS.find((f) => f.aliases.includes(key));
      if (!field) {
        // the "colon" may be a bare time ("09:00") — try the date reading first
        if (TelegramMeetingActionsService.parseMeetingDateStatic(line)) {
          await this.setMeetingField(entry.draft, entry.draft.start ? 'end' : 'start', line);
          continue;
        }
        unknownKeys.push(key);
        continue;
      }
      const warning = await this.setMeetingField(entry.draft, field.key, value);
      if (warning) warnings.push(warning);
    }

    if (unknownKeys.length > 0) {
      await this.telegram.sendRaw(
        chatId,
        fillTemplate(tpl.meetUnknownFields, {
          keys: escapeHtml(unknownKeys.join(', ')),
          fields: escapeHtml(TelegramMeetingActionsService.MEETING_FIELDS.map((f) => f.aliases[0]).join(', ')),
        }),
      );
    }
    await this.sendMeetingCard(chatId, (warnings.length > 0 ? `${warnings.join('\n')}\n\n` : '') + this.renderMeetingCard(chatId));
  }

  /** Returns an optional warning line. '-' / '/skip' / empty clears the field. */
  private async setMeetingField(draft: Draft, key: string, value: string): Promise<string | undefined> {
    const tpl = await this.tpl();
    const v = value.trim();
    const empty = v === '' || v === '-' || v === '/skip';
    switch (key) {
      case 'title':
      case 'external':
      case 'names':
      case 'services':
      case 'notes':
        if (empty) delete draft[key];
        else draft[key] = v;
        break;
      case 'start':
      case 'end': {
        if (empty) {
          delete draft[key];
          break;
        }
        const parsed = TelegramMeetingActionsService.parseMeetingDateStatic(v);
        if (parsed) {
          draft[key] = v; // keep the human-readable value; ISO derived at submit
          if (key === 'start') this.keepEndAfterStart(draft);
        } else {
          const tShort = TelegramMeetingActionsService.parseTimeShorthandStatic(v);
          if (tShort) {
            const datePart = String(draft[key] ?? (key === 'end' ? draft.start ?? '' : '')).split(' ')[0] || TelegramMeetingActionsService.todayYangonStatic();
            draft[key] = `${datePart} ${tShort.time}`;
            this.keepEndAfterStart(draft);
            break;
          }
          return fillTemplate(tpl.meetWarnDateUnknown, { field: key === 'start' ? 'Start (စတင်ချိန်)' : 'End (ပြီးဆုံးချိန်)' });
        }
        break;
      }
      case 'attendees': {
        if (empty) {
          draft.attendees = 1;
          break;
        }
        const n = Number.parseInt(v, 10);
        if (Number.isFinite(n) && n >= 1 && n <= 9999) draft.attendees = n;
        else return tpl.meetWarnAttendees;
        break;
      }
      case 'type': {
        const t = v.toUpperCase();
        if (t.startsWith('EXT')) draft.type = 'EXTERNAL';
        else if (t.startsWith('INT')) draft.type = 'INTERNAL';
        else if (!empty) return tpl.meetWarnType;
        break;
      }
      case 'it':
        draft.it = empty || /^(no|off|false)$/i.test(v) ? undefined : 1;
        break;
      case 'driver':
        draft.driver = empty || /^(no|off|false)$/i.test(v) ? undefined : 1;
        break;
    }
    return undefined;
  }

  /** If the typed End is no longer after Start, move End to Start + 1h (the web default). */
  private keepEndAfterStart(draft: Draft): void {
    const startIso = draft.start ? TelegramMeetingActionsService.parseMeetingDateStatic(String(draft.start)) : null;
    const endIso = draft.end ? TelegramMeetingActionsService.parseMeetingDateStatic(String(draft.end)) : null;
    if (startIso && endIso && new Date(endIso).getTime() <= new Date(startIso).getTime()) {
      draft.end = TelegramMeetingActionsService.shortYangonStatic(new Date(new Date(startIso).getTime() + 3600 * 1000 + 6.5 * 3600 * 1000));
    }
  }

  // ============================================================ callbacks (mtgf:*)

  async handleCallback(data: string, chatId: string, callbackId: string, messageId?: number): Promise<boolean> {
    if (!data.startsWith('mtgf:')) return false;
    const tpl = await this.tpl();
    const action = data.split(':')[1] ?? '';
    // stale-card guard: only the newest /meeting card may drive the draft
    const liveCard = this.meetingCardMessages.get(chatId);
    if (messageId && liveCard && messageId !== liveCard) {
      await this.telegram.answer(callbackId, tpl.meetStaleCard);
      return true;
    }
    const entry = this.pendingMeetings.get(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, tpl.meetToastExpired);
      return true;
    }
    entry.at = Date.now();
    const draft = entry.draft as Draft;

    if (action === 'quick') {
      const raw = data.slice('mtgf:quick:'.length);
      const [when, hhmm] = raw.split('|');
      const d = new Date(Date.now() + 6.5 * 3600 * 1000 + (when === 'tomorrow' ? 24 * 3600 * 1000 : 0));
      const hh = Math.min(23, Math.max(0, Number(hhmm?.slice(0, 2)) || 0));
      const mm = Math.min(59, Math.max(0, Number(hhmm?.slice(3, 5)) || 0));
      d.setUTCHours(hh, mm, 0, 0);
      const label = TelegramMeetingActionsService.shortYangonStatic(d);
      draft.start = label;
      this.keepEndAfterStart(draft);
      await this.telegram.answer(callbackId, fillTemplate(tpl.meetToastStart, { label }));
      await this.sendMeetingCard(chatId, this.renderMeetingCard(chatId));
      return true;
    }
    if (action === 'dur') {
      const mins = Number(data.split(':')[2] ?? '');
      const startIso = draft.start ? TelegramMeetingActionsService.parseMeetingDateStatic(String(draft.start)) : null;
      if (!startIso || ![60, 120, 180].includes(mins)) {
        await this.telegram.answer(callbackId, tpl.meetToastStartFirst);
        return true;
      }
      draft.end = TelegramMeetingActionsService.shortYangonStatic(new Date(new Date(startIso).getTime() + mins * 60 * 1000 + 6.5 * 3600 * 1000));
      await this.telegram.answer(callbackId, fillTemplate(tpl.meetToastEnd, { label: draft.end }));
      await this.sendMeetingCard(chatId, this.renderMeetingCard(chatId));
      return true;
    }
    if (action === 'type') {
      draft.type = draft.type === 'EXTERNAL' ? 'INTERNAL' : 'EXTERNAL';
      await this.telegram.answer(callbackId, fillTemplate(tpl.meetToastType, { type: draft.type }));
      await this.sendMeetingCard(chatId, this.renderMeetingCard(chatId));
      return true;
    }
    if (action === 'it') {
      draft.it = draft.it ? undefined : 1;
      await this.telegram.answer(callbackId, draft.it ? tpl.meetToastItOn : tpl.meetToastItOff);
      await this.sendMeetingCard(chatId, this.renderMeetingCard(chatId));
      return true;
    }
    if (action === 'driver') {
      draft.driver = draft.driver ? undefined : 1;
      await this.telegram.answer(callbackId, draft.driver ? tpl.meetToastDriverOn : tpl.meetToastDriverOff);
      await this.sendMeetingCard(chatId, this.renderMeetingCard(chatId));
      return true;
    }
    if (action === 'extra') {
      draft.showExtra = draft.showExtra ? undefined : 1;
      await this.telegram.answer(callbackId, draft.showExtra ? tpl.toastExtraShown : tpl.toastExtraHidden);
      await this.sendMeetingCard(chatId, this.renderMeetingCard(chatId));
      return true;
    }
    if (action === 'cancel') {
      this.pendingMeetings.delete(chatId);
      await this.telegram.answer(callbackId, tpl.meetToastCancelDone);
      await this.sendMeetingCard(chatId, tpl.meetCancelledText, { keyboard: 'none' });
      this.meetingCardMessages.delete(chatId);
      return true;
    }
    if (action === 'submit') {
      await this.actMeetingSubmit(chatId, callbackId);
      return true;
    }
    await this.telegram.answer(callbackId, tpl.meetToastUnknownButton);
    return true;
  }

  /** ✅ Submit — validate, create + submit as the bound user, confirm. */
  private async actMeetingSubmit(chatId: string, callbackId: string): Promise<void> {
    const tpl = await this.tpl();
    const entry = this.pendingMeetings.get(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, tpl.meetToastExpired);
      return;
    }
    const user = await this.boundUser(chatId);
    if (!user) {
      this.pendingMeetings.delete(chatId);
      await this.telegram.answer(callbackId, (await this.tpl()).toastNotAuthorized);
      return;
    }
    const draft = entry.draft as Draft;
    const str = (k: string): string | undefined => (typeof draft[k] === 'string' ? (draft[k] as string) : undefined);
    const problems: string[] = [];
    const title = (str('title') ?? '').trim();
    if (title.length < 3) problems.push(tpl.meetReqTitle);
    const startIso = str('start') ? TelegramMeetingActionsService.parseMeetingDateStatic(str('start')!) : null;
    if (!startIso) problems.push(tpl.meetReqStart);
    let endIso: string | null = null;
    if (startIso) {
      const endRaw = str('end');
      endIso = endRaw ? TelegramMeetingActionsService.parseMeetingDateStatic(endRaw) : null;
      if (endRaw && !endIso) problems.push(tpl.meetReqEndUnknown);
      else if (!endIso) endIso = new Date(new Date(startIso).getTime() + 3600 * 1000).toISOString(); // web default +1h
      else if (new Date(endIso).getTime() <= new Date(startIso).getTime()) problems.push(tpl.meetReqEndAfterStart);
    }
    if (problems.length > 0) {
      await this.telegram.answer(callbackId, tpl.meetToastNeedMore);
      await this.sendMeetingCard(chatId, `${problems.map((p) => `• ${p}`).join('\n')}\n\n${this.renderMeetingCard(chatId)}`);
      return;
    }
    // one submit at a time per chat (a double-tap must not file twice)
    if (draft.submitting) {
      await this.telegram.answer(callbackId, tpl.meetToastSubmitting);
      return;
    }
    draft.submitting = 1;

    const actor = { userId: user.id, username: user.username };
    try {
      // pre-flight the workflow BEFORE creating the DRAFT (same rule as /car)
      const wf =
        (await this.prisma.approvalWorkflow.findFirst({
          where: { module: 'MEETING_ROOM_REQUEST', active: true },
          select: { id: true, steps: { select: { id: true } } },
        })) ??
        (await this.prisma.approvalWorkflow.findFirst({
          where: { module: 'GENERIC_REQUEST', active: true },
          select: { id: true, steps: { select: { id: true } } },
        }));
      if (!wf || wf.steps.length === 0) {
        throw new Error('Workflow for meeting requests is not configured — ask Administration to enable it (Settings → Workflows).');
      }
      const data = {
        title,
        description: str('notes'),
        attendees: typeof draft.attendees === 'number' ? draft.attendees : 1,
        startTime: startIso!,
        endTime: endIso ?? undefined,
        meetingType: str('type') ?? 'INTERNAL',
        externalCompanies: str('external'),
        attendeeNames: str('names'),
        itAssist: draft.it === 1,
        reservedDriver: draft.driver === 1,
        services: str('services'),
      };
      // create → submit is two calls; keep the created id so a retry never duplicates
      let draftId = typeof draft.createdId === 'string' ? draft.createdId : '';
      let docNumber = typeof draft.docNumber === 'string' ? draft.docNumber : undefined;
      if (!draftId) {
        const created = (await this.rooms.create(data, actor as never)) as { id: string; docNumber?: string };
        draftId = created.id;
        draft.createdId = created.id;
        docNumber = created.docNumber;
        draft.docNumber = created.docNumber;
      }
      try {
        const submitted = (await this.workflow.submit(draftId, actor as never)) as { docNumber?: string } | undefined;
        docNumber = submitted?.docNumber ?? docNumber;
      } catch (e) {
        const doc = await this.prisma.requestDocument
          .findUnique({ where: { id: draftId }, select: { status: true, docNumber: true } })
          .catch(() => null);
        if (!doc || doc.status === 'DRAFT') throw e;
        docNumber = doc.docNumber;
      }
      this.pendingMeetings.delete(chatId);
      await this.telegram.answer(callbackId, tpl.meetToastSubmitted);
      const opened = await this.openInAmsRow(`/requests/${draftId}`);
      const openMarkup = opened?.reply_markup as { inline_keyboard: Array<Array<{ text: string; url?: string }>> } | undefined;
      await this.sendMeetingCard(
        chatId,
        fillTemplate(tpl.meetSubmittedText, { doc: escapeHtml(docNumber ?? draftId) }),
        { keyboard: openMarkup ?? 'none' },
      );
      this.meetingCardMessages.delete(chatId);
    } catch (e) {
      delete draft.submitting;
      await this.telegram.answer(callbackId, tpl.meetToastSubmitFailed);
      await this.sendMeetingCard(chatId, `${fillTemplate(tpl.meetSubmitError, { error: escapeHtml((e as Error).message || 'Submit failed') })}\n\n${this.renderMeetingCard(chatId)}`);
    }
  }

  // ============================================================ rendering

  private renderMeetingCard(chatId: string): string {
    const entry = this.pendingMeetings.get(chatId);
    const draft = (entry?.draft ?? {}) as Draft;
    const tpl = this.tplCache;
    const sval = (k: string): string => (typeof draft[k] === 'string' ? (draft[k] as string) : '');
    const title = sval('title');
    const startRaw = sval('start');
    const endRaw = sval('end');
    const startIso = startRaw ? TelegramMeetingActionsService.parseMeetingDateStatic(startRaw) : null;
    const endIso = endRaw ? TelegramMeetingActionsService.parseMeetingDateStatic(endRaw) : null;
    const effectiveEnd = endIso ?? (startIso ? new Date(new Date(startIso).getTime() + 3600 * 1000).toISOString() : null);
    const optional = [
      title || draft.names ? fillTemplate(tpl.meetOptNamesOn, { value: escapeHtml(sval('names') || '—') }) : tpl.meetOptNamesOff,
      draft.it === 1 ? tpl.meetOptItOn : tpl.meetOptItOff,
      draft.driver === 1 ? tpl.meetOptDriverOn : tpl.meetOptDriverOff,
      sval('services') ? fillTemplate(tpl.meetOptServicesOn, { value: escapeHtml(sval('services')) }) : tpl.meetOptServicesOff,
      sval('external') ? fillTemplate(tpl.meetOptExternalOn, { value: escapeHtml(sval('external')) }) : tpl.meetOptExternalOff,
      sval('notes') ? fillTemplate(tpl.meetOptNotesOn, { value: escapeHtml(sval('notes')) }) : tpl.meetOptNotesOff,
    ];
    const showExtra = !!draft.showExtra || ['names', 'external', 'services', 'notes'].some((k) => draft[k] != null) || draft.it === 1 || draft.driver === 1;
    const lines = [
      tpl.meetCardTitle,
      '────────────────',
      title ? fillTemplate(tpl.meetCardTitleSet, { title: escapeHtml(title) }) : tpl.meetCardTitleAsk,
      startRaw
        ? (startIso ? fillTemplate(tpl.meetCardStartSet, { start: escapeHtml(startRaw) }) : tpl.meetCardStartInvalid)
        : tpl.meetCardStartAsk,
      endRaw
        ? (endIso ? fillTemplate(tpl.meetCardEndSet, { end: escapeHtml(endRaw) }) : tpl.meetCardEndInvalid)
        : effectiveEnd
          ? fillTemplate(tpl.meetCardEndDefault, { end: escapeHtml(TelegramMeetingActionsService.shortYangonStatic(new Date(new Date(effectiveEnd).getTime() + 6.5 * 3600 * 1000))) })
          : tpl.meetCardEndAsk,
      fillTemplate(tpl.meetCardTypeLine, { type: draft.type === 'EXTERNAL' ? tpl.meetTypeExternal : tpl.meetTypeInternal, attendees: draft.attendees ?? 1 }),
      '────────────────',
      ...(showExtra ? optional : [tpl.meetExtraHint]),
      '────────────────',
      tpl.meetCardHint,
      tpl.meetCardQuickHint,
    ];
    return lines.join('\n');
  }

  private meetingKeyboard(draft: Draft): { inline_keyboard: { text: string; callback_data: string }[][] } {
    const tpl = this.tplCache;
    const b = (text: string, data: string) => ({ text, callback_data: data });
    const quick = TelegramMeetingActionsService.quickTimeButtonsStatic(Date.now(), tpl).map((q) => b(q.text, `mtgf:quick:${q.data}`));
    return {
      inline_keyboard: [
        quick,
        [
          b(draft.type === 'EXTERNAL' ? tpl.meetBtnTypeExternal : tpl.meetBtnTypeInternal, 'mtgf:type'),
          b(draft.it === 1 ? tpl.meetBtnItOn : tpl.meetBtnItOff, 'mtgf:it'),
          b(draft.driver === 1 ? tpl.meetBtnDriverOn : tpl.meetBtnDriverOff, 'mtgf:driver'),
        ],
        [b(tpl.meetBtnDur60, 'mtgf:dur:60'), b(tpl.meetBtnDur120, 'mtgf:dur:120'), b(tpl.meetBtnDur180, 'mtgf:dur:180')],
        [b(draft.showExtra ? tpl.meetBtnExtraHide : tpl.meetBtnExtraShow, 'mtgf:extra')],
        [b(tpl.btnSubmit, 'mtgf:submit'), b(tpl.btnCancel, 'mtgf:cancel')],
      ],
    };
  }

  /** The live form card — EDIT the tracked message; send fresh only as a fallback. */
  private async sendMeetingCard(
    chatId: string,
    text: string,
    opts: { keyboard?: 'none' | { inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>> } } = {},
  ): Promise<void> {
    const clearKeyboard = opts.keyboard === 'none';
    const custom = typeof opts.keyboard === 'object' ? opts.keyboard : null;
    const keyboard = clearKeyboard
      ? { inline_keyboard: [] as Array<Array<{ text: string; callback_data: string }>> }
      : custom ?? this.meetingKeyboard(this.pendingMeetings.get(chatId)?.draft ?? {});
    const tracked = this.meetingCardMessages.get(chatId);
    if (tracked) {
      const landed = await this.telegram.editMessage(chatId, tracked, text, keyboard).catch(() => false);
      if (landed) return;
      this.meetingCardMessages.delete(chatId);
    }
    await this.telegram.sendRaw(chatId, text, clearKeyboard ? {} : { reply_markup: keyboard });
    const last = (this.telegram as unknown as { lastSentMessageId?: number }).lastSentMessageId;
    if (last) this.meetingCardMessages.set(chatId, last);
    if (this.meetingCardMessages.size > 500) this.meetingCardMessages.clear();
  }

  /** "Open in AMS" button row when a web URL is configured. */
  private async openInAmsRow(link: string): Promise<Record<string, unknown>> {
    const row = await this.prisma.systemSetting.findUnique({ where: { key: 'telegram.web_url' } }).catch(() => null);
    const webUrl = ((row?.value ?? '').trim().replace(/^"|"$/g, '') || null) as string | null;
    if (!webUrl) return {};
    return { reply_markup: { inline_keyboard: [[{ text: '👁 Open in AMS', url: `${webUrl.replace(/\/$/, '')}${link}` }]] } };
  }

  private sweepMeetingDrafts() {
    const now = Date.now();
    for (const [k, v] of this.pendingMeetings) {
      if (now - v.at > MEETING_TTL_MS) this.pendingMeetings.delete(k);
    }
  }

  // ============================================================ static helpers (same rules as /car)

  /** Dynamic quick Start times — now+1h / now+2h, never past 17:30 (office close). */
  private static quickTimeButtonsStatic(nowMs: number, tpl: DriverTemplates = DEFAULT_DRIVER_TEMPLATES): { text: string; data: string }[] {
    const p2 = (n: number) => String(n).padStart(2, '0');
    const out: { text: string; data: string }[] = [];
    const seen = new Set<string>();
    for (const addH of [1, 2]) {
      const cand = new Date(nowMs + 6.5 * 3600 * 1000 + addH * 3600 * 1000);
      const closeMs = Date.UTC(cand.getUTCFullYear(), cand.getUTCMonth(), cand.getUTCDate(), 17, 30);
      let d: Date;
      let data: string;
      let dayLabel: string;
      if (cand.getTime() > closeMs) {
        d = new Date(nowMs + 6.5 * 3600 * 1000 + 24 * 3600 * 1000);
        d.setUTCHours(9, 0, 0, 0);
        data = 'tomorrow|09:00';
        dayLabel = tpl.dayTomorrow;
      } else {
        d = cand;
        data = `today|${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
        dayLabel = tpl.dayToday;
      }
      if (seen.has(data)) continue;
      seen.add(data);
      const h24 = d.getUTCHours();
      const ampm = h24 >= 12 ? 'PM' : 'AM';
      const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
      out.push({ text: `${dayLabel} ${h12}:${p2(d.getUTCMinutes())} ${ampm}`, data });
    }
    return out;
  }

  /** Yangon short date "29/9 15:30" from a PRE-SHIFTED timestamp (+6.5h already applied). */
  private static shortYangonStatic(d: Date): string {
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getUTCDate()}/${d.getUTCMonth() + 1} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
  }

  private static todayYangonStatic(): string {
    const now = new Date(Date.now() + 6.5 * 3600 * 1000);
    return TelegramMeetingActionsService.shortYangonStatic(now).split(' ')[0];
  }

  /** "1:30 PM" → { time '13:30' } — needs minutes or am/pm; a lone number is never a time. */
  private static parseTimeShorthandStatic(line: string): { time: string } | null {
    const m = line.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
    if (!m) return null;
    const [, hRaw, mRaw, half] = m;
    if (!mRaw && !half) return null;
    let h = Number(hRaw);
    const mi = mRaw ? Number(mRaw) : 0;
    if (half?.toLowerCase() === 'pm' && h < 12) h += 12;
    if (half?.toLowerCase() === 'am' && h === 12) h = 0;
    if (h > 23 || mi > 59) return null;
    const p2 = (n: number) => String(n).padStart(2, '0');
    return { time: `${p2(h)}:${p2(mi)}` };
  }

  /** "YYYY-MM-DD HH:MM" / "DD/MM HH:MM" → ISO (Yangon = +06:30). Same parser rule as /car. */
  private static parseMeetingDateStatic(raw: string): string | null {
    const t = raw.trim();
    const m = t.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):?(\d{2})?$/);
    if (m) {
      const [, y, mo, d, h, mi] = m;
      const hour = Number(h);
      const minute = Number(mi ?? '0');
      if (Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > 31) return null;
      if (hour > 23) return null;
      const dt = new Date(`${y}-${mo}-${d}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+06:30`);
      return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
    }
    const s = t.match(/^(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2,4}))?(?:\s+(\d{1,2})[:.]?(\d{2})?)?$/);
    if (s) {
      const [, dRaw, moRaw, yRaw, hRaw, miRaw] = s;
      let day = Number(dRaw);
      let month = Number(moRaw);
      if (month > 12 && day <= 12) {
        [day, month] = [month, day];
      }
      if (month < 1 || month > 12 || day < 1 || day > 31) return null;
      let year = yRaw ? Number(yRaw) : new Date().getFullYear();
      if (year < 100) year += 2000;
      const hour = hRaw != null ? Number(hRaw) : 9;
      const minute = miRaw != null ? Number(miRaw) : 0;
      if (hour > 23) return null;
      const dt = new Date(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+06:30`);
      return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
    }
    return null;
  }

  private static toAsciiDigits(text: string): string {
    return text.replace(/[၀-၉]/g, (ch) => String(ch.charCodeAt(0) - 0x1040));
  }
}

function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
