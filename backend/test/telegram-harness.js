/**
 * Shared test harness for Telegram-facing services.
 *
 * Stubs only the outbound HTTP boundary and drives TelegramService through its
 * public polling lifecycle (onModuleInit / onModuleDestroy), so tests never call
 * private handler methods or replace private fields such as `call`.
 */
const apiByService = new WeakMap();

const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const texts = (calls, method = 'sendMessage') =>
  calls.filter((c) => c.method === method).map((c) => String(c.text ?? c.payload?.text ?? ''));
const mirroredMessage = (calls, needle) =>
  texts(calls).find((t) => t.includes(needle));
/** Every card text sent or edited in the call log, joined in order. */
const allText = (calls) =>
  calls
    .filter((c) => c.method === 'sendMessage' || c.method === 'editMessageText')
    .map((c) => String(c.payload?.text ?? c.text ?? ''))
    .join('\n');
/** The newest card text sent or edited in the call log. */
const lastText = (calls) => {
  const cards = calls.filter((c) => c.method === 'sendMessage' || c.method === 'editMessageText');
  const last = cards[cards.length - 1];
  return last ? String(last.payload?.text ?? last.text ?? '') : '';
};

function telegramSettingsRows(extra = []) {
  return [
    { key: 'telegram.bot_token', value: 'TESTTOKEN' },
    { key: 'telegram.enabled', value: 'true' },
    ...extra,
  ];
}

/** Add bot config rows to a fake Prisma systemSetting without replacing its template rows. */
function withTelegramConfig(prisma, extra = []) {
  const rows = telegramSettingsRows(extra);
  const setting = prisma.systemSetting ?? (prisma.systemSetting = {});
  const originalFindMany = setting.findMany;
  const originalFindUnique = setting.findUnique;
  setting.findMany = async (args) => {
    const keys = args?.where?.key?.in ?? [];
    const base = originalFindMany ? await originalFindMany(args) : [];
    const merged = Array.isArray(base) ? [...base] : [];
    for (const row of rows) {
      if (!merged.some((r) => r.key === row.key)) merged.push(row);
    }
    return keys.length ? merged.filter((r) => keys.includes(r.key)) : merged;
  };
  setting.findUnique = async (args) => {
    const key = args?.where?.key;
    if (key && rows.some((r) => r.key === key)) return rows.find((r) => r.key === key);
    return originalFindUnique ? originalFindUnique(args) : null;
  };
  return prisma;
}

/** Install a fake Telegram Bot API at global fetch. Returns the update queue + restore(). */
function installTelegramApi(calls, opts = {}) {
  const updates = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    // File downloads from api.telegram.org/file/bot<token>/<path>
    if (href.includes('/file/bot')) {
      if (opts.fileOk === false) {
        return { ok: false, status: 500, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      const bytes = opts.fileBytes ?? Buffer.from('jpeg-bytes');
      return { ok: true, status: 200, arrayBuffer: async () => bytes };
    }
    const method = href.split('/').pop() || 'unknown';
    // Multipart (sendPhoto / editMessageMedia) — read string fields into a plain
    // payload so tests can assert chat_id/message_id/caption/media as usual.
    let payload = {};
    const body = init?.body;
    if (body && typeof body === 'object' && typeof body.entries === 'function') {
      for (const [key, value] of body.entries()) {
        payload[key] = typeof value === 'string' ? value : `[file:${value?.name ?? 'blob'}]`;
      }
      if (payload.message_id != null) payload.message_id = Number(payload.message_id);
    } else if (body) {
      payload = JSON.parse(String(body));
    }
    if (method !== 'getUpdates' && method !== 'deleteWebhook') {
      calls.push({ method, ...payload, payload });
    }
    // Optional failure injection for tests: opts.fail(method, payload) -> description string
    if (opts.fail) {
      const description = await opts.fail(method, payload);
      if (description) {
        return { ok: true, status: 200, json: async () => ({ ok: false, description: String(description) }) };
      }
    }
    if (method === 'deleteWebhook') {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) };
    }
    let result;
    if (method === 'getUpdates') {
      result = defaultResult(method, payload);
    } else if (opts.respond) {
      const custom = await opts.respond(method, payload);
      result = custom !== undefined ? custom : defaultResult(method, payload);
    } else {
      result = defaultResult(method, payload);
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
  };
  function defaultResult(method, payload) {
    if (method === 'getUpdates') return updates.splice(0);
    if (method === 'sendMessage') {
      return { message_id: opts.messageId ?? 900 + calls.length, chat: { id: payload.chat_id } };
    }
    if (method === 'editMessageText' || method === 'editMessageMedia' || method === 'editMessageCaption') {
      return { message_id: payload?.message_id ?? 1, chat: { id: payload.chat_id } };
    }
    if (method === 'sendPhoto') {
      return { message_id: opts.messageId ?? 900 + calls.length, chat: { id: payload.chat_id } };
    }
    if (method === 'deleteMessage') return true;
    if (method === 'getFile') return { file_path: opts.filePath ?? 'photos/file.jpg' };
    return true;
  }
  return {
    enqueue: (update) => { updates.push(update); },
    restore: () => { globalThis.fetch = previousFetch; },
  };
}

/** Attach a fake API to a TelegramService (or any service holding its poll lifecycle). */
function bindTelegramApi(service, calls, opts = {}) {
  const api = installTelegramApi(calls, opts);
  apiByService.set(service, api);
  return api;
}

/** Drive one update through the public polling lifecycle. */
async function dispatchUpdate(service, update) {
  const api = apiByService.get(service);
  if (!api) throw new Error('Telegram API mock is not installed');
  api.enqueue(update);
  await service.onModuleInit();
  await service.onModuleDestroy();
}

/** Drive a batch of updates in one poll cycle through the public lifecycle. */
async function dispatchUpdates(service, updates) {
  const api = apiByService.get(service);
  if (!api) throw new Error('Telegram API mock is not installed');
  for (const update of updates) api.enqueue(update);
  await service.onModuleInit();
  await service.onModuleDestroy();
}


const chatIdOf = (chatId) => {
  const n = Number(chatId);
  return Number.isFinite(n) && String(chatId).trim() !== '' ? n : chatId;
};

const messageUpdate = (chatId, text, extra = {}) => ({
  update_id: 1,
  message: {
    message_id: extra.message_id ?? 1,
    chat: { id: chatIdOf(chatId) },
    from: { id: chatIdOf(chatId), username: 'tester', first_name: 'Tester' },
    ...(text != null ? { text } : {}),
    ...extra,
  },
});

const photoUpdate = (chatId, fileId = 'file-9', caption, extra = {}) => ({
  update_id: 1,
  message: {
    message_id: extra.message_id ?? 2,
    chat: { id: chatIdOf(chatId) },
    from: { id: chatIdOf(chatId) },
    photo: [{ file_id: fileId, file_size: 900, width: 800, height: 600 }],
    ...(caption != null ? { caption } : {}),
    ...extra,
  },
});

const documentUpdate = (chatId, fileName = 'odometer.jpg', extra = {}) => ({
  update_id: 1,
  message: {
    message_id: extra.message_id ?? 3,
    chat: { id: chatIdOf(chatId) },
    from: { id: chatIdOf(chatId), username: 'tester', first_name: 'Tester' },
    document: { file_id: 'doc-9', file_name: fileName, mime_type: 'image/jpeg' },
    ...extra,
  },
});

const callbackUpdate = (chatId, data, callbackId = 'cb-1', messageId, extra = {}) => ({
  update_id: 1,
  callback_query: {
    id: callbackId,
    data,
    from: { id: chatIdOf(chatId), username: 'tester', first_name: 'Tester' },
    message: {
      chat: { id: chatIdOf(chatId) },
      ...(messageId != null ? { message_id: messageId } : {}),
    },
    ...extra,
  },
});

module.exports = {
  flush,
  texts,
  mirroredMessage,
  allText,
  lastText,
  withTelegramConfig,
  bindTelegramApi,
  dispatchUpdate,
  dispatchUpdates,
  messageUpdate,
  photoUpdate,
  documentUpdate,
  callbackUpdate,
};
