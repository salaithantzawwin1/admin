import { ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import * as net from 'net';

/**
 * Upload security checks that run before bytes reach disk, Telegram or a
 * download:
 *  - OpenXML files (.docx/.xlsx) are ZIP archives; inspect their central
 *    directory without extracting to refuse path traversal, excessive entry
 *    counts, oversized expansion and extreme compression ratios (zip bombs).
 *    Unsafe archives are refused with 422 and an audit entry.
 *  - When ClamAV is enabled, scan the buffer with clamd's INSTREAM protocol.
 *    A virus finding is refused with 422 and an audit entry; a scanner outage
 *    is refused with 503 (fail closed) instead of letting the file through.
 *
 * ClamAV is enabled by default in the production and testing stacks. Set
 * CLAMAV_ENABLED=false to disable scanning in a local/dev environment.
 */
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MAX_ARCHIVE_ENTRIES = 1000;
const MAX_ARCHIVE_UNCOMPRESSED = 50 * 1024 * 1024;
const MAX_ARCHIVE_RATIO = 100;
const MAX_RATIO_CHECK_BYTES = 1024 * 1024;
const DEFAULT_CLAMAV_TIMEOUT_MS = 15_000;
const CLAMAV_CHUNK_BYTES = 64 * 1024;

interface UploadAuditMeta {
  audit?: { log(entry: any): Promise<unknown> | unknown };
  userId?: string;
  username?: string;
  module?: string;
  filename?: string;
}

function needsArchiveCheck(mimeType: string): boolean {
  const mime = mimeType.toLowerCase();
  return mime === DOCX_MIME || mime === XLSX_MIME;
}

/** Refuse an OpenXML archive whose central directory is malformed or unsafe. */
export function assertSafeArchive(buffer: Buffer, mimeType: string): void {
  if (!needsArchiveCheck(mimeType)) return;
  const fail = (reason: string): never => {
    throw new UnprocessableEntityException(`The archive failed a safety check: ${reason}`);
  };
  if (!buffer || buffer.length < 22) fail('not a valid ZIP archive');

  // End of central directory: signature 0x06054b50 followed by a comment of up to 65535 bytes.
  let eocd = -1;
  const minEocd = Math.max(0, buffer.length - 22 - 0xffff);
  for (let i = buffer.length - 22; i >= minEocd; i--) {
    if (buffer.readUInt32LE(i) !== 0x06054b50) continue;
    const commentLen = buffer.readUInt16LE(i + 20);
    if (i + 22 + commentLen === buffer.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) fail('not a valid ZIP archive');

  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    fail('ZIP64 archives are not supported');
  }
  if (totalEntries === 0) fail('the archive is empty');
  if (totalEntries > MAX_ARCHIVE_ENTRIES) fail(`too many entries (max ${MAX_ARCHIVE_ENTRIES})`);
  const cdEnd = cdOffset + cdSize;
  if (cdEnd > eocd) fail('the central directory is truncated');

  let pos = cdOffset;
  let totalUncompressed = 0;
  for (let n = 0; n < totalEntries; n++) {
    if (pos + 46 > cdEnd || buffer.readUInt32LE(pos) !== 0x02014b50) {
      fail('the central directory is truncated');
    }
    const flags = buffer.readUInt16LE(pos + 8);
    if (flags & 0x1) fail('encrypted entries are not allowed');
    const compressed = buffer.readUInt32LE(pos + 20);
    const uncompressed = buffer.readUInt32LE(pos + 24);
    if (compressed === 0xffffffff || uncompressed === 0xffffffff) fail('ZIP64 entries are not supported');
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const nameStart = pos + 46;
    const nameEnd = nameStart + nameLen;
    const next = nameEnd + extraLen + commentLen;
    if (nameLen === 0 || next > cdEnd) fail('a central directory entry is truncated');

    const name = buffer.subarray(nameStart, nameEnd).toString('utf8').replace(/\\/g, '/');
    if (
      name.includes('\0') ||
      name.startsWith('/') ||
      /^[a-z]:/i.test(name) ||
      name.split('/').some((part) => part === '..')
    ) {
      fail('unsafe file path');
    }

    totalUncompressed += uncompressed;
    if (totalUncompressed > MAX_ARCHIVE_UNCOMPRESSED) {
      fail(`expanded size is too large (max ${Math.round(MAX_ARCHIVE_UNCOMPRESSED / (1024 * 1024))} MB)`);
    }
    if (
      uncompressed > MAX_RATIO_CHECK_BYTES &&
      (compressed === 0 || uncompressed / compressed > MAX_ARCHIVE_RATIO)
    ) {
      fail('compression ratio is unsafe');
    }
    pos = next;
  }
}

export function clamavEnabled(): boolean {
  const raw = process.env.CLAMAV_ENABLED?.toLowerCase();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  const appEnv = (process.env.APP_ENV || process.env.NODE_ENV || '').toLowerCase();
  return appEnv === 'production' || appEnv === 'testing';
}

interface ClamavVerdict {
  verdict: 'OK' | 'FOUND';
  signature?: string;
}

/** Stream one buffer to clamd using the INSTREAM protocol and return its verdict. */
export function instreamScan(
  buffer: Buffer,
  opts: { host?: string; port?: number; timeoutMs?: number } = {},
): Promise<ClamavVerdict> {
  const host = opts.host ?? process.env.CLAMAV_HOST ?? 'clamav';
  const portRaw = opts.port ?? Number(process.env.CLAMAV_PORT ?? 3310);
  const port = Number.isFinite(portRaw) && portRaw > 0 ? portRaw : 3310;
  const timeoutMs =
    opts.timeoutMs ??
    (Number.parseInt(process.env.CLAMAV_TIMEOUT_MS ?? '', 10) || DEFAULT_CLAMAV_TIMEOUT_MS);

  return new Promise<ClamavVerdict>((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let response = '';
    let settled = false;
    const finish = (err: Error | null, result?: ClamavVerdict) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(result as ClamavVerdict);
    };

    socket.setTimeout(timeoutMs, () => finish(new Error('ClamAV scan timed out')));
    socket.on('error', (err) => finish(new Error(`ClamAV connection failed: ${err.message}`)));
    socket.on('close', () => {
      if (!settled) finish(new Error('ClamAV closed the connection without a verdict'));
    });
    socket.on('connect', () => {
      socket.write('zINSTREAM\0');
      for (let offset = 0; offset < buffer.length; offset += CLAMAV_CHUNK_BYTES) {
        const end = Math.min(buffer.length, offset + CLAMAV_CHUNK_BYTES);
        const len = end - offset;
        const header = Buffer.allocUnsafe(4);
        header.writeUInt32BE(len, 0);
        socket.write(header);
        socket.write(buffer.subarray(offset, end));
      }
      socket.write(Buffer.alloc(4));
    });
    socket.on('data', (chunk) => {
      response += chunk.toString('utf8');
      if (!response.includes('\0')) return;
      const text = response.split('\0')[0].trim();
      if (/^stream:\s*OK$/i.test(text)) return finish(null, { verdict: 'OK' });
      const found = /^stream:\s*(.+?)\s+FOUND$/i.exec(text);
      if (found) return finish(null, { verdict: 'FOUND', signature: found[1] });
      finish(new Error(`ClamAV returned: ${text.slice(0, 200) || 'empty response'}`));
    });
  });
}

async function writeAudit(meta: UploadAuditMeta, action: string, newValue: Record<string, unknown>) {
  if (!meta.audit) return;
  try {
    await meta.audit.log({
      ...(meta.userId ? { userId: meta.userId } : {}),
      ...(meta.username ? { username: meta.username } : {}),
      action,
      module: meta.module ?? 'UPLOADS',
      severity: 'WARNING',
      newValue,
    });
  } catch {
    /* audit must never turn a refusal into a different failure */
  }
}

/**
 * Run every upload security check before a buffer is stored or sent:
 * archive safety always; ClamAV scan when enabled.
 */
export async function assertSafeUpload(
  buffer: Buffer,
  mimeType: string,
  meta: UploadAuditMeta = {},
): Promise<void> {
  try {
    assertSafeArchive(buffer, mimeType);
  } catch (e) {
    await writeAudit(meta, 'UPLOAD_ARCHIVE_REJECTED', {
      filename: meta.filename ?? null,
      mimeType,
      size: buffer?.length ?? 0,
      reason: e instanceof Error ? e.message : String(e),
    });
    throw e;
  }

  if (!clamavEnabled()) return;
  let verdict: ClamavVerdict;
  try {
    verdict = await instreamScan(buffer);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    await writeAudit(meta, 'UPLOAD_SCAN_UNAVAILABLE', {
      filename: meta.filename ?? null,
      mimeType,
      size: buffer?.length ?? 0,
      reason,
    });
    throw new ServiceUnavailableException('Virus scanner is unavailable — try again shortly');
  }
  if (verdict.verdict === 'FOUND') {
    await writeAudit(meta, 'UPLOAD_VIRUS_BLOCKED', {
      filename: meta.filename ?? null,
      mimeType,
      size: buffer?.length ?? 0,
      signature: verdict.signature ?? 'unknown',
    });
    throw new UnprocessableEntityException('File rejected: virus detected');
  }
}
