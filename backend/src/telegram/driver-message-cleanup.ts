/**
 * Driver-chat cleanup helper — Plan §16.8 fallback for messages Telegram will
 * not delete (>48h: "Bad Request: message can't be deleted for everyone").
 *
 * Rules:
 *  - Within 48h: deleteMessage removes bot prompts and the driver's own
 *    odometer photo / number bubbles.
 *  - Older BOT message: delete fails → edit it in place to a compact marker
 *    ("—") and strip its inline keyboard. The card is then inert noise at most,
 *    never an active Ask/Confirm button.
 *  - Older USER message: Telegram gives a bot no way to edit or delete it.
 *    Mark SKIPPED_AGE, never retry and never fail the capture / final card.
 *  - Already-gone message: NOT_FOUND (nothing left to clean).
 *  - Network / rate-limit failures: FAILED + retryable; the batch runner does a
 *    bounded number of attempts only.
 *
 * The helper never throws: cleanup must not break odometer recording.
 */

export type DriverMessageKind = 'BOT' | 'USER';

export type DriverMessageCleanupStatus =
  | 'DELETED'
  | 'ARCHIVED'
  | 'SKIPPED_AGE'
  | 'NOT_FOUND'
  | 'FAILED';

export interface TelegramApiResult {
  ok: boolean;
  result?: unknown;
  description?: string;
  networkError?: boolean;
}

export type TelegramApiCall = (
  method: string,
  payload: Record<string, unknown>,
) => Promise<TelegramApiResult>;

export interface DriverMessageCleanupOutcome {
  chatId: string;
  messageId: number;
  kind: DriverMessageKind;
  status: DriverMessageCleanupStatus;
  /** True only when a later run may succeed (network/rate-limit failure). */
  retryable: boolean;
  /** Which edit method archived an old bot message. */
  archivedVia?: 'editMessageText' | 'editMessageCaption';
  /** Last Telegram error, kept for logs / car_driver_messages.lastError. */
  error?: string;
}

export interface CleanupBatchItem {
  messageId: number;
  kind: DriverMessageKind;
}

export interface CleanupBatchOptions {
  /** Total attempts for retryable failures only. Default 2. */
  maxAttempts?: number;
  /** Delay between retryable attempts in ms. Default 250. */
  retryDelayMs?: number;
}

/** Minimal marker that replaces an undeletable old bot message. */
export const ARCHIVED_DRIVER_MESSAGE_TEXT = '—';

const isAgeLimit = (d: string) => /can['’]?t be deleted|can not be deleted/i.test(d);
const isNotFound = (d: string) => /message to delete not found|message not found|message to edit not found/i.test(d);
const isNotModified = (d: string) => /message is not modified/i.test(d);
const isRetryable = (d: string) => /too many requests|retry after|timed out|timeout|temporarily/i.test(d);

function fail(
  chatId: string,
  messageId: number,
  kind: DriverMessageKind,
  status: DriverMessageCleanupStatus,
  description: string | undefined,
  retryable: boolean,
): DriverMessageCleanupOutcome {
  return {
    chatId,
    messageId,
    kind,
    status,
    retryable,
    ...(description ? { error: description } : {}),
  };
}

async function archiveOldBotMessage(
  api: TelegramApiCall,
  chatId: string,
  messageId: number,
): Promise<{ via: 'editMessageText' | 'editMessageCaption' } | { error: string }> {
  const tryEdit = async (method: 'editMessageText' | 'editMessageCaption', field: 'text' | 'caption') => {
    const r = await api(method, {
      chat_id: chatId,
      message_id: messageId,
      [field]: ARCHIVED_DRIVER_MESSAGE_TEXT,
      reply_markup: { inline_keyboard: [] },
    });
    if (r.ok || isNotModified(r.description ?? '')) return { ok: true as const };
    return { ok: false as const, description: r.description ?? 'Telegram edit failed' };
  };
  const text = await tryEdit('editMessageText', 'text');
  if (text.ok) return { via: 'editMessageText' };
  // Photo / document cards carry a caption, not text — archive the caption.
  const caption = await tryEdit('editMessageCaption', 'caption');
  if (caption.ok) return { via: 'editMessageCaption' };
  return { error: `${text.description}; ${caption.description}` };
}

/** Clean one driver-chat message using delete + §16.8 fallback. Never throws. */
export async function cleanupDriverMessage(
  api: TelegramApiCall,
  chatId: string,
  messageId: number,
  kind: DriverMessageKind,
): Promise<DriverMessageCleanupOutcome> {
  try {
    if (!Number.isFinite(messageId) || messageId <= 0) {
      return fail(chatId, messageId, kind, 'NOT_FOUND', 'invalid message id', false);
    }
    const del = await api('deleteMessage', { chat_id: chatId, message_id: messageId });
    if (del.ok && del.result !== false) {
      return { chatId, messageId, kind, status: 'DELETED', retryable: false };
    }
    const description = del.description ?? 'Telegram deleteMessage failed';
    if (del.ok) {
      // ok:true with result:false is unusual; treat it as a retryable refusal
      return fail(chatId, messageId, kind, 'FAILED', description, true);
    }
    if (isNotFound(description)) {
      return { chatId, messageId, kind, status: 'NOT_FOUND', retryable: false };
    }
    if (isAgeLimit(description)) {
      if (kind === 'USER') {
        // Telegram does not let a bot edit or delete another user's message
        // after 48h. Leave it as history; never block capture or retry forever.
        return fail(chatId, messageId, kind, 'SKIPPED_AGE', description, false);
      }
      const archived = await archiveOldBotMessage(api, chatId, messageId);
      if ('via' in archived) {
        return {
          chatId,
          messageId,
          kind,
          status: 'ARCHIVED',
          retryable: false,
          archivedVia: archived.via,
        };
      }
      return fail(chatId, messageId, kind, 'SKIPPED_AGE', `${description}; ${archived.error}`, false);
    }
    if (del.networkError || isRetryable(description)) {
      return fail(chatId, messageId, kind, 'FAILED', description, true);
    }
    return fail(chatId, messageId, kind, 'FAILED', description, false);
  } catch (e) {
    return fail(chatId, messageId, kind, 'FAILED', (e as Error)?.message || 'cleanup failed', true);
  }
}

/** Clean many messages sequentially, retrying only retryable failures. */
export async function cleanupDriverMessages(
  api: TelegramApiCall,
  chatId: string,
  items: CleanupBatchItem[],
  opts: CleanupBatchOptions = {},
): Promise<DriverMessageCleanupOutcome[]> {
  const maxAttempts = Math.max(1, Math.floor(opts.maxAttempts ?? 2));
  const retryDelayMs = Math.max(0, opts.retryDelayMs ?? 250);
  const outcomes: DriverMessageCleanupOutcome[] = [];
  for (const item of items) {
    let outcome = await cleanupDriverMessage(api, chatId, item.messageId, item.kind);
    let attempt = 1;
    while (outcome.retryable && attempt < maxAttempts) {
      if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
      attempt++;
      outcome = await cleanupDriverMessage(api, chatId, item.messageId, item.kind);
    }
    outcomes.push(outcome);
  }
  return outcomes;
}
