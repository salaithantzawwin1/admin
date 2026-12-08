/**
 * File-signature detection.
 *
 * A browser-supplied Content-Type is just a claim: renaming `payload.html` to
 * `photo.png` makes it arrive as `image/png`. Everything the app stores is
 * therefore identified by its first bytes and, where the type matters for how
 * the file is later served, the claim must agree with the bytes.
 */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface SniffedImage {
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
  ext: 'jpg' | 'png' | 'webp';
}

/** JPEG / PNG / WebP only — the formats the asset photo pipeline accepts. */
export function sniffImageType(buf: Buffer): SniffedImage | null {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.subarray(0, 8).equals(PNG_SIGNATURE)) return { mime: 'image/png', ext: 'png' };
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

export interface ImageSize {
  width: number;
  height: number;
}

/**
 * Pixel dimensions read from the file header — no decode, no dependency.
 * null when the header is not a JPEG / PNG / WebP we can read.
 */
export function imageSize(buf: Buffer): ImageSize | null {
  if (!buf || buf.length < 24) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8) return jpegSize(buf);
  if (buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    if (buf.length < 24 || buf.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return webpSize(buf);
  }
  return null;
}

function jpegSize(buf: Buffer): ImageSize | null {
  let i = 2;
  while (i + 9 <= buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    // standalone markers: SOI, TEM, RSTn — no length field
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    // EOI / start of scan before any frame header: dimensions unknown
    if (marker === 0xd9 || marker === 0xda) return null;
    const len = buf.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > buf.length) return null;
    // SOF0..SOF15 carry the frame size, except DHT (C4), JPG (C8) and DAC (CC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

function webpSize(buf: Buffer): ImageSize | null {
  if (buf.length < 30) return null;
  const chunk = buf.subarray(12, 16).toString('ascii');
  if (chunk === 'VP8X') {
    return {
      width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)),
      height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)),
    };
  }
  if (chunk === 'VP8 ') {
    // key-frame start code, then two 14-bit little-endian dimensions
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    // 0x2f signature, then 14-bit (width-1) and (height-1) bit-packed
    if (buf[20] !== 0x2f) return null;
    const b1 = buf[21];
    const b2 = buf[22];
    const b3 = buf[23];
    const b4 = buf[24];
    return {
      width: 1 + (((b2 & 0x3f) << 8) | b1),
      height: 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6)),
    };
  }
  return null;
}

/** Any image an attachment may carry (GIF is allowed there, not for photos). */
export function sniffAnyImage(buf: Buffer): string | null {
  const photo = sniffImageType(buf);
  if (photo) return photo.mime;
  if (!buf || buf.length < 12) return null;
  if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  return null;
}

/**
 * The container types attachments may hold. `application/zip` also stands for
 * the OpenXML documents (.docx / .xlsx are zip archives) — the caller decides
 * whether the declared type is allowed to ride on a zip signature.
 */
export function sniffDocumentType(buf: Buffer): string | null {
  const image = sniffAnyImage(buf);
  if (image) return image;
  if (!buf || buf.length < 5) return null;
  if (buf.subarray(0, 5).toString('ascii') === '%PDF-') return 'application/pdf';
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return 'application/zip';
  // plain text / CSV: printable characters and no NUL bytes
  const sample = buf.subarray(0, 4096);
  if (!sample.includes(0x00) && !/[\u0001-\u0008\u000b\u000c\u000e-\u001f]/.test(sample.toString('latin1'))) {
    return 'text/plain';
  }
  return null;
}

/**
 * True when the declared MIME type is plausible for the file's bytes.
 * Anything else is refused before it is written to disk.
 */
export function declaredTypeMatchesBytes(declared: string, buf: Buffer): boolean {
  const sniffed = sniffDocumentType(buf);
  if (!sniffed) return false;
  if (sniffed === declared) return true;
  if (sniffed === 'application/zip') {
    return [
      'application/zip',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ].includes(declared);
  }
  // a spreadsheet/CSV saved as text is still text
  if (sniffed === 'text/plain') return ['text/plain', 'text/csv'].includes(declared);
  return false;
}
