/**
 * Strip identifying metadata from an asset photo before it is stored.
 *
 * A phone picture carries EXIF: GPS coordinates, the device serial, the capture
 * time. Keeping that in an internal register leaks where staff and equipment
 * were. The image data is copied byte-for-byte and only the metadata containers
 * are dropped, so no encoder (and no extra dependency) is needed and the file
 * stays in its original format.
 *
 * JPEG, PNG, WebP and GIF reach this function — the caller has already checked
 * the file signature. Pixels are kept; only metadata segments/chunks are dropped.
 */

/** Chunks that carry pixels or colour information. Everything else (tEXt,
 *  iTXt, zTXt, eXIf, tIME, …) is metadata and is dropped. */
const PNG_KEEP = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'sRGB', 'gAMA', 'cHRM', 'iCCP',
  'bKGD', 'pHYs', 'sBIT', 'hIST', 'cICP', 'mDCv', 'cLLi',
  // animated PNG
  'acTL', 'fcTL', 'fdAT',
]);

/** APP1 holds EXIF and XMP; every other marker is copied unchanged. */
function stripJpeg(buf: Buffer): Buffer {
  const parts: Buffer[] = [buf.subarray(0, 2)];
  let i = 2;
  let changed = false;
  while (i + 1 < buf.length) {
    if (buf[i] !== 0xff) return buf; // not at a marker: leave the file untouched
    const marker = buf[i + 1];
    if (marker === 0xff) { i += 1; continue; } // fill byte
    if (marker === 0xda) { // start of scan — everything after is pixel data
      parts.push(buf.subarray(i));
      return changed ? Buffer.concat(parts) : buf;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { // standalone
      parts.push(buf.subarray(i, i + 2));
      i += 2;
      continue;
    }
    if (i + 4 > buf.length) return buf;
    const len = buf.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > buf.length) return buf; // truncated header
    if (marker === 0xe1) changed = true;
    else parts.push(buf.subarray(i, i + 2 + len));
    i += 2 + len;
  }
  return buf; // no scan found — not a usable JPEG, keep it as uploaded
}

function stripPng(buf: Buffer): Buffer {
  const parts: Buffer[] = [buf.subarray(0, 8)];
  let i = 8;
  let changed = false;
  while (i + 8 <= buf.length) {
    const len = buf.readUInt32BE(i);
    const type = buf.subarray(i + 4, i + 8).toString('latin1');
    const end = i + 12 + len;
    if (end > buf.length) return buf; // truncated chunk table
    if (PNG_KEEP.has(type)) parts.push(buf.subarray(i, end));
    else changed = true;
    i = end;
    if (type === 'IEND') break;
  }
  return changed ? Buffer.concat(parts) : buf;
}

function stripWebp(buf: Buffer): Buffer {
  const chunks: { type: string; data: Buffer }[] = [];
  let i = 12;
  let changed = false;
  while (i + 8 <= buf.length) {
    const type = buf.subarray(i, i + 4).toString('latin1');
    const len = buf.readUInt32LE(i + 4);
    const end = i + 8 + len;
    if (end > buf.length) return buf;
    if (type === 'EXIF' || type === 'XMP ') changed = true;
    else chunks.push({ type, data: buf.subarray(i + 8, end) });
    i = end + (len % 2); // RIFF chunks are padded to an even length
  }
  if (!changed) return buf;
  const body: Buffer[] = [];
  for (const c of chunks) {
    let data = c.data;
    // VP8X flags announce the metadata blocks: bit 3 = EXIF, bit 2 = XMP.
    if (c.type === 'VP8X' && data.length >= 1) {
      const copy = Buffer.from(data);
      copy[0] &= ~0x0c;
      data = copy;
    }
    const head = Buffer.alloc(8);
    head.write(c.type, 0, 'latin1');
    head.writeUInt32LE(data.length, 4);
    body.push(head, data);
    if (data.length % 2) body.push(Buffer.alloc(1));
  }
  const payload = Buffer.concat(body);
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(4 + payload.length, 4);
  head.write('WEBP', 8, 'latin1');
  return Buffer.concat([head, payload]);
}

/** Offset after a GIF data sub-block chain (including its zero terminator), or null if truncated. */
function gifSubBlockEnd(buf: Buffer, start: number): number | null {
  let i = start;
  while (i < buf.length) {
    const size = buf[i];
    i += 1;
    if (size === 0) return i;
    if (i + size > buf.length) return null;
    i += size;
  }
  return null;
}

/** Loop and colour-profile application extensions are kept so animation and display do not change. */
const GIF_KEEP_APP = new Set(['NETSCAPE2.0', 'ANIMEXTS1.0', 'ICCRGBG1012']);

/** Drop comments and non-essential application extensions (XMP, Photoshop, etc.). */
function stripGif(buf: Buffer): Buffer {
  if (buf.length < 13) return buf;
  const sig = buf.subarray(0, 6).toString('ascii');
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return buf;
  let i = 13;
  if (buf[10] & 0x80) {
    const tableSize = 3 * (1 << ((buf[10] & 0x07) + 1));
    if (i + tableSize > buf.length) return buf;
    i += tableSize;
  }
  const parts: Buffer[] = [buf.subarray(0, i)];
  let changed = false;
  while (i < buf.length) {
    const introducer = buf[i];
    if (introducer === 0x3b) {
      parts.push(buf.subarray(i));
      return changed ? Buffer.concat(parts) : buf;
    }
    if (introducer === 0x2c) {
      if (i + 10 > buf.length) return buf;
      const packed = buf[i + 9];
      let j = i + 10;
      if (packed & 0x80) {
        const tableSize = 3 * (1 << ((packed & 0x07) + 1));
        if (j + tableSize > buf.length) return buf;
        j += tableSize;
      }
      if (j >= buf.length) return buf;
      j += 1; // LZW minimum code size
      const end = gifSubBlockEnd(buf, j);
      if (end == null) return buf;
      parts.push(buf.subarray(i, end));
      i = end;
      continue;
    }
    if (introducer === 0x21) {
      if (i + 2 > buf.length) return buf;
      const label = buf[i + 1];
      const end = gifSubBlockEnd(buf, i + 2);
      if (end == null) return buf;
      let keep = true;
      if (label === 0xfe) {
        keep = false; // comment extension
      } else if (label === 0xff) {
        const blockSize = buf[i + 2];
        if (blockSize !== 11 || i + 14 > buf.length) return buf;
        const appId = buf.subarray(i + 3, i + 14).toString('ascii');
        keep = GIF_KEEP_APP.has(appId);
      }
      if (keep) parts.push(buf.subarray(i, end));
      else changed = true;
      i = end;
      continue;
    }
    return buf; // unknown block — leave the original untouched
  }
  return buf; // no trailer found
}

/** Returns the picture with EXIF/XMP/comments (hence GPS or hidden metadata) removed;
 *  unchanged when the file has none, and left alone when it cannot be parsed safely. */
export function stripPhotoMetadata(buf: Buffer, mime: string): Buffer {
  try {
    if (mime === 'image/jpeg') return stripJpeg(buf);
    if (mime === 'image/png') return stripPng(buf);
    if (mime === 'image/webp') return stripWebp(buf);
    if (mime === 'image/gif') return stripGif(buf);
  } catch {
    /* unparseable: store what was signature-checked rather than failing */
  }
  return buf;
}
