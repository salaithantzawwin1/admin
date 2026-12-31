/**
 * Allow-list sanitizer for announcement rich-text content.
 *
 * The composer produces a small subset of HTML (bold, italic, underline,
 * strike, headings, lists, links). Announcement content is rendered with
 * `dangerouslySetInnerHTML` in the browser, so every byte that leaves this
 * function must be markup we emitted ourselves — anything else would be stored
 * XSS and could read a signed-in administrator's session token.
 *
 * HOW IT WORKS
 * - dangerous elements are removed with their content first (script/style/
 *   iframe/object/embed), so their text never becomes visible markup;
 * - the remaining string is split at every `<…>` and re-emitted from scratch:
 *   an allow-listed tag becomes a tag we build, anything else is dropped;
 * - all text between tags is HTML-escaped, so a stray `<` can never start a
 *   tag that the browser would parse (this closes the old bypass where
 *   `<img/onerror=alert(1)>` failed the tag regex and was passed through raw);
 * - attributes exist only on <a> (http(s) hrefs + rel/target) and, with the
 *   manual's `images` option, on <img> (attachment src + alt + a width %).
 *   Everything else is rebuilt from the tiny enum in safeStyle.
 *
 * Deliberately dependency-free: the tag set is tiny and stable, and the code
 * is auditable at a glance. backend/test/security.test.ts pins the bypasses.
 */

const ALLOWED_TAGS = new Set([
  'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del',
  'h2', 'h3', 'br', 'p', 'div', 'span',
  'ul', 'ol', 'li',
  'a',
  // <figure>/<figcaption> wrap a manual screenshot + its caption. The image
  // itself still only survives with `images: true` (see renderTag), so an
  // announcement carrying a bare <figure> caption renders as plain text.
  'figure', 'figcaption',
  // Tables are manual-only (opt-in via `tables` below): step-by-step
  // instructions in the manual are tables first. Announcements never turn
  // this on.
  'table', 'thead', 'tbody', 'colgroup', 'col', 'tr', 'th', 'td',
]);

const TABLE_TAGS = new Set(['table', 'thead', 'tbody', 'colgroup', 'col', 'tr', 'th', 'td']);

/** Tags whose entire content is discarded (never render their inner text). */
const DROP_WITH_CONTENT = ['script', 'style', 'iframe', 'object', 'embed'];

const SAFE_HREF = /^https?:\/\/[^\s"'<>`]+$/i;

/**
 * Entities the composer / the editor write on purpose. `&` in front of one of
 * them is already an entity and must NOT be escaped again: the old blanket
 * `&` → `&amp;` turned a non-breaking space into the literal text
 * "&amp;nbsp;" that users saw on the manual cover page, and every save added
 * one more layer.
 */
const ENTITY = /^(?:#\d{1,7}|#x[0-9a-fA-F]{1,6}|amp|lt|gt|quot|apos|#39|nbsp);/;

/** Escape text, but keep an `&` that already starts a known entity. */
export function escapeText(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '&') {
      const rest = s.slice(i + 1);
      const m = ENTITY.exec(rest);
      if (m) {
        out += `&${m[0]}`;
        i += m[0].length;
        continue;
      }
      out += '&amp;';
      continue;
    }
    out += ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch;
  }
  return out;
}

/** The single attribute set we are willing to emit: a safe absolute link. */
function safeAnchorAttributes(tag: string): string {
  const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
  const raw = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '').trim();
  if (!raw || !SAFE_HREF.test(raw)) return '';
  const href = raw.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return ` href="${href}" rel="noopener noreferrer" target="_blank"`;
}

/**
 * A picture is an attachment we stored ourselves: only its own download path.
 * `data:`, `javascript:`, absolute `https://` URLs and any other scheme never
 * match, so a pasted remote image cannot track a reader or slip past the CSP.
 */
const SAFE_IMG_SRC = /^\/api\/attachments\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/download$/;

/** `src` + `alt` (+ optional width % and fixed-height style) only — no other attribute we ever emit. */
function safeImageAttributes(tag: string, allowedIds?: Set<string>): string {
  const pick = (name: string) => {
    const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
    return (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
  };
  const src = pick('src');
  const srcMatch = SAFE_IMG_SRC.exec(src);
  if (!srcMatch) return '';
  // an id that does not belong to this document (another notice, another
  // manual page, a deleted file) is dropped here, not rendered as a broken img
  if (allowedIds && !allowedIds.has(srcMatch[1].toLowerCase())) return '';
  const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const alt = pick('alt').slice(0, 200);
  // a manual figure width (editor slider/buttons). Parsed as an integer from
  // the range 10-100% and re-emitted — never copied raw, so `width:100%;position:fixed`
  // cannot ride along. Preferred attribute, then a width: declaration.
  const style = pick('style').toLowerCase();
  const rawWidth = pick('width').replace(/%$/, '');
  const styleWidth = /width\s*:\s*(\d{1,3})\s*%/.exec(style)?.[1];
  const pct = parseInt((/^\d+$/.test(rawWidth) ? rawWidth : '') || styleWidth || '', 10);
  const width = Number.isFinite(pct) && pct >= 10 && pct <= 100 ? ` width="${pct}%"` : '';
  // optional fixed photo height (40-1200 px). Rebuilt as a fixed style with
  // object-fit: cover so a changed height never stretches the picture.
  const rawHeight = pick('height').replace(/px$/i, '');
  const styleHeight = /(?:^|;)\s*height\s*:\s*(\d{1,4})\s*px\b/.exec(style)?.[1];
  const hpx = parseInt(/^\d+$/.test(rawHeight) ? rawHeight : (styleHeight || ''), 10);
  const height = Number.isFinite(hpx) && hpx >= 40 && hpx <= 1200
    ? ` style="height: ${hpx}px; object-fit: cover"`
    : '';
  return ` src="${esc(src)}" alt="${esc(alt)}"${width}${height}`;
}

/**
 * The only style we ever emit, rebuilt from an enum — never copied raw, so a
 * value like `url(javascript:…)` or `position:fixed` cannot ride along.
 * `text-align` (left/center/right/justify) is what the composer's alignment
 * buttons produce (Chrome writes it as a style, Firefox as an `align`
 * attribute); `float` is how a manual screenshot sits beside its text, and
 * it is kept only where `images` is on (manual + notices).
 * `clear` is what the editor's "restart text below" button writes: it ends
 * the wrap so the next paragraph starts under the picture again. Same rule:
 * manual blocks only.
 * `font-family` is the manual editor's font picker: only the three option
 * names below survive (rebuilt from the fixed list, never copied raw), and
 * only where `fonts` is on — announcements never carry a font.
 * `color` is the manual font-color picker: only the fixed palette below
 * survives (rebuilt from the list, never copied raw), manual only.
 * `font-size` is the shared font-size picker: only the fixed sizes below
 * survive (rebuilt from the list, never copied raw), and only where
 * `fontSizes` is on.
 * `width` (figure only, images on) is the editor's image width: any integer
 * 10-100 percent the `<img width>` keeps, rebuilt from the style.
 * For a floated figure it is the figure's share of the column (the reader
 * CSS sizes the figure, the picture fills it) — without it a floated
 * picture saves at its natural size while the editor shows the cap.
 */
const pickAttr = (tag: string, name: string) => {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
  return (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
};

/** Fixed option list shared with the editor / reader CSS. */
const MANUAL_FONTS = [
  { token: 'noto sans myanmar', emitted: `'Noto Sans Myanmar'` },
  { token: 'padauk', emitted: `'Padauk'` },
  { token: 'myanmar text', emitted: `'Myanmar Text'` },
] as const;

/** `font-family` → one of MANUAL_FONTS' emitted values, or null. */
function manualFont(style: string): string | null {
  const cleaned = style.replace(/['"]/g, '').toLowerCase();
  if (!/font-family\s*:/.test(cleaned)) return null;
  for (const f of MANUAL_FONTS) {
    if (new RegExp(`font-family\\s*:[^;]*\\b${f.token}\\b`).test(cleaned)) return f.emitted;
  }
  return null;
}

/** Fixed font-color palette shared with the editor / reader. Lowercase hex. */
const MANUAL_COLORS = [
  '#000000', '#374151', '#6b7280', '#b91c1c', '#dc2626', '#ea580c',
  '#d97706', '#15803d', '#16a34a', '#0f766e', '#2563eb', '#1d4ed8',
  '#7c3aed', '#db2777',
] as const;

/** Fixed highlight palette shared with the editor / reader. Lowercase hex. */
const HIGHLIGHT_COLORS = [
  '#fef08a', '#fde68a', '#fed7aa', '#fecaca', '#fbcfe8', '#e9d5ff', '#bfdbfe', '#bbf7d0',
] as const;

/** Fixed font sizes shared with the editor picker, smallest first. */
const FONT_SIZES = ['8px', '9px', '10px', '11px', '12px', '14px', '16px', '18px', '20px', '22px', '24px', '26px', '28px', '36px', '48px', '72px'] as const;

/** `font-size` → one fixed size (rebuilt), or null. */
function fontSize(style: string): string | null {
  const m = /font-size\s*:\s*(\d{1,3})\s*px\b/i.exec(style);
  if (!m) return null;
  const px = `${parseInt(m[1], 10)}px`;
  return (FONT_SIZES as readonly string[]).includes(px) ? px : null;
}

/** One `prop: #hex` → a lowercase palette hex, or null. The leading boundary
 *  keeps `color` from matching inside `background-color`. */
function paletteHex(style: string, prop: string, palette: readonly string[]): string | null {
  const m = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*(#[0-9a-f]{3,8})`, 'i').exec(style);
  if (!m) return null;
  let hex = m[1].toLowerCase();
  if (hex.length === 4) hex = `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
  if (hex.length === 9) hex = hex.slice(0, 7);
  return palette.includes(hex) ? hex : null;
}

function safeStyle(tag: string, allowFloat: boolean, allowClear = false, allowFont = false, allowColor = false, allowFontSize = false, allowWidth = false, allowHeight = false): string {
  const decls: string[] = [];
  const style = pickAttr(tag, 'style').toLowerCase();
  const align = pickAttr(tag, 'align').toLowerCase();
  const textAlign =
    /text-align\s*:\s*(justify|left|center|right)\b/.exec(style)?.[1] ??
    (['justify', 'left', 'center', 'right'].includes(align) ? align : null);
  if (textAlign) decls.push(`text-align: ${textAlign}`);
  if (allowFont) {
    const font = manualFont(style);
    if (font) decls.push(`font-family: ${font}`);
  }
  if (allowColor) {
    const color = paletteHex(style, 'color', MANUAL_COLORS);
    if (color) decls.push(`color: ${color}`);
    const bg = paletteHex(style, 'background-color', HIGHLIGHT_COLORS);
    if (bg) decls.push(`background-color: ${bg}`);
  }
  if (allowFontSize) {
    const size = fontSize(style);
    if (size) decls.push(`font-size: ${size}`);
  }
  if (allowFloat) {
    const float = /float\s*:\s*(left|right)\b/.exec(style)?.[1];
    if (float) decls.push(`float: ${float}`);
  }
  if (allowWidth) {
    // any integer 10-100 percent, rebuilt — never raw
    const wpct = parseInt(/width\s*:\s*(\d{1,3})\s*%/.exec(style)?.[1] ?? '', 10);
    if (Number.isFinite(wpct) && wpct >= 10 && wpct <= 100) decls.push(`width: ${wpct}%`);
  }
  if (allowHeight) {
    // row resize (manual tables): an integer pixel height, bounded so a bad
    // paste cannot make a 60000px row
    const hpx = parseInt(/(?:^|;)\s*height\s*:\s*(\d{1,4})\s*px\b/.exec(style)?.[1] ?? '', 10);
    if (Number.isFinite(hpx) && hpx >= 10 && hpx <= 600) decls.push(`height: ${hpx}px`);
  }
  if (allowClear && /clear\s*:\s*both\b/.test(style)) decls.push('clear: both');
  return decls.length ? ` style="${decls.join('; ')}"` : '';
}

/**
 * Column width for the manual table resizer: a percent 2…100 with at most two
 * decimals, rebuilt — never copied raw. The editor writes all columns so the
 * widths add up to 100% (fixed table layout).
 */
function safeColWidth(tag: string): string {
  const raw = /(?:^|;)\s*width\s*:\s*(\d{1,3}(?:\.\d{1,2})?)\s*%/i.exec(pickAttr(tag, 'style'))?.[1];
  if (!raw) return '';
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 2 || n > 100) return '';
  return ` style="width: ${Number(n.toFixed(2))}%"`;
}

/** Inline text styling is alignment only; headings/lists/table cells get the same treatment. */
const ALIGNABLE = new Set(['p', 'div', 'h2', 'h3', 'li', 'figure', 'figcaption', 'td', 'th']);

/**
 * A manual font may sit on a block, a table cell, or a <span> run — but not on
 * a figure/caption: the caption keeps the page font, and a float/width figure
 * must not inherit a stray stack. Gated by fonts on.
 */
const FONT_TAGS = new Set(['p', 'div', 'h2', 'h3', 'li', 'span', 'td', 'th']);

/** A manual font color may sit on a block, table cell, or a <span>. */
const COLOR_TAGS = new Set(['p', 'div', 'h2', 'h3', 'li', 'span', 'td', 'th']);

/** A chosen font size may sit on a block, table cell, or a <span>. */
const SIZE_TAGS = new Set(['p', 'div', 'h2', 'h3', 'li', 'span', 'td', 'th']);

/** Which optional features one body may carry (see SanitizeOptions). */
interface Features {
  images: boolean;
  fonts: boolean;
  colors: boolean;
  fontSizes: boolean;
  tables: boolean;
  /** null = no id list given (manual legacy path); a Set = only those ids */
  allowedIds: Set<string> | null;
}

/**
 * An <ol start> the editor left when it split a numbered list around a
 * figure (see normalizeListsWithFigures in RichTextEditor.tsx). Only a
 * plain positive integer (1…999) survives, rebuilt — anything else (a
 * quote, a handler, a huge index) drops to nothing, so the opening tag
 * can never break out of its attribute.
 */
function safeOlStart(tag: string): string {
  const raw = pickAttr(tag, 'start');
  if (!/^\d+$/.test(raw)) return '';
  const n = Number(raw);
  return n >= 1 && n <= 999 ? ` start="${n}"` : '';
}

/**
 * Merged table cells (the manual editor's header merge): colspan 1…10,
 * rowspan 1…20. Rebuilt from digits only; a value of 1 is the default and is
 * dropped, and anything outside the range or non-numeric is ignored.
 */
function safeTableSpan(tag: string, name: 'colspan' | 'rowspan'): string {
  const raw = pickAttr(tag, name);
  if (!/^\d+$/.test(raw)) return '';
  const n = Number(raw);
  const max = name === 'colspan' ? 10 : 20;
  return n >= 2 && n <= max ? ` ${name}="${n}"` : '';
}

/** Rebuild one `<…>` run: allow-listed tag or nothing at all. */
function renderTag(tag: string, f: Features): string {
  const parsed = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9]*)/.exec(tag);
  if (!parsed) return ''; // <!doctype>, <!-- comment -->, <?xml …>, <  >
  const closing = parsed[1] === '/';
  const name = parsed[2].toLowerCase();
  // <img> is opt-in: the body embeds its own uploaded pictures, and the
  // attribute builder above is the only way one survives
  if (name === 'img' && f.images) {
    if (closing) return '';
    const attrs = safeImageAttributes(tag, f.allowedIds ?? undefined);
    return attrs ? `<img${attrs} />` : '';
  }
  if (TABLE_TAGS.has(name) && !f.tables) return '';
  if (name === 'col') {
    if (closing) return '';
    return `<col${safeColWidth(tag)} />`;
  }
  if (name === 'colgroup') {
    return closing ? '</colgroup>' : '<colgroup>';
  }
  if (!ALLOWED_TAGS.has(name)) return '';
  if (closing) return `</${name}>`;
  const selfClosing = /\/\s*>$/.test(tag);
  const attrs =
    name === 'ol'
      ? safeOlStart(tag)
      : name === 'a'
        ? safeAnchorAttributes(tag)
        : name === 'tr'
          ? (f.tables ? safeStyle(tag, false, false, false, false, false, false, true) : '')
          : ALIGNABLE.has(name) || COLOR_TAGS.has(name) || SIZE_TAGS.has(name)
          ? (name === 'th' || name === 'td'
              ? safeTableSpan(tag, 'colspan') + safeTableSpan(tag, 'rowspan')
              : '') +
            safeStyle(
              tag,
              f.images && name === 'figure',
              f.images && (name === 'p' || name === 'div'),
              f.fonts && FONT_TAGS.has(name),
              f.colors && COLOR_TAGS.has(name),
              f.fontSizes && SIZE_TAGS.has(name),
              f.images && name === 'figure',
            )
          : '';
  return `<${name}${attrs}${selfClosing ? ' /' : ''}>`;
}

/**
 * What one body may carry. Announcements and the manual share the allow-list;
 * each turns on only the parts its screen needs, so enabling pictures for
 * announcements does not also enable the manual's fonts and colours.
 */
export interface SanitizeOptions {
  /** keep attachment-backed <img> + <figure> + float/width/clear */
  images?: boolean;
  /** keep the three manual font families */
  fonts?: boolean;
  /** keep the fixed colour palette */
  colors?: boolean;
  /** keep the fixed font sizes */
  fontSizes?: boolean;
  /** keep tables (manual step-by-step instructions) */
  tables?: boolean;
  /**
   * Attachment ids this body is allowed to show. When given, an <img> whose id
   * is not in the set is dropped — a notice can only show its own files.
   * Lower-case uuids.
   */
  attachmentIds?: Iterable<string>;
}

/** Allow-list sanitizer. */
export function sanitizeHtml(input: string, opts: SanitizeOptions = {}): string {
  if (!input) return '';
  let out = input;
  const f: Features = {
    images: opts.images === true,
    fonts: opts.fonts === true,
    colors: opts.colors === true,
    fontSizes: opts.fontSizes === true,
    tables: opts.tables === true,
    allowedIds: opts.attachmentIds ? new Set([...opts.attachmentIds].map((id) => id.toLowerCase())) : null,
  };

  // 1) remove dangerous elements together with their content
  for (const tag of DROP_WITH_CONTENT) {
    out = out.replace(new RegExp(`<\\s*${tag}\\b[^>]*>[\\s\\S]*?<\\s*\\/\\s*${tag}\\s*>`, 'gi'), '');
    // an opening or closing tag with no partner also goes
    out = out.replace(new RegExp(`<\\s*\\/?\\s*${tag}\\b[^>]*>`, 'gi'), '');
  }

  // 2) rebuild the string tag by tag; everything else is escaped text
  let result = '';
  let last = 0;
  for (const match of out.matchAll(/<[^>]*>/g)) {
    const at = match.index ?? 0;
    result += escapeText(out.slice(last, at));
    result += renderTag(match[0], f);
    last = at + match[0].length;
  }
  result += escapeText(out.slice(last));

  // 3) typing while an image is selected often lands text inside a <figure>
  // (between <img> and <figcaption>); move it after the figure so it wraps
  // beside a floated picture instead of hiding inside it. Only our own emitted
  // tags are matched here, so nothing new can enter.
  result = result.replace(
    /(<figure[^>]*>[\s\S]*?<img[^>]*>)([^<]+)(<figcaption>[\s\S]*?<\/figcaption><\/figure>)/gi,
    (m, open, stray, close) => (stray.trim() ? `${open}${close}<p>${stray.trim()}</p>` : m),
  );

  // 4) a heading/paragraph typed right after a floated figure can land INSIDE
  // the <figure> (the caret was still in the caption), wrapped in EXTRA
  // <figcaption> elements. Rendered as-is, that content prints in the small
  // grey caption style. Only the extra-caption case is rescued: unwrap the
  // extra captions and move their blocks after the figure, where a floated
  // figure still wraps text beside the picture (Word-style "wrap text").
  // Content with no extra caption wrapper is genuine beside-text: it stays
  // inside the figure so the float wrap actually happens. Only our own
  // emitted tags are matched here, so nothing new can enter.
  result = result.replace(/<figure[^>]*>[\s\S]*?<\/figure>/gi, (whole) => {
    const open = whole.slice(0, whole.indexOf('>') + 1);
    const inner = whole.slice(open.length, -'</figure>'.length);
    const parts = inner.split(/(<figcaption[^>]*>[\s\S]*?<\/figcaption>)/gi);
    const capCount = parts.filter((part) => /^<figcaption[\s>]/.test(part)).length;
    if (capCount <= 1) return whole;
    let kept = '';
    const moved: string[] = [];
    let capSeen = false;
    for (const part of parts) {
      if (!part) continue;
      const isCap = /^<figcaption[\s>]/.test(part);
      if (isCap && !capSeen) {
        kept += part;
        capSeen = true;
        continue;
      }
      if (!capSeen) {
        kept += part;
        continue;
      }
      if (isCap) {
        moved.push(part.replace(/^<figcaption[^>]*>/i, '').replace(/<\/figcaption>$/i, ''));
      } else if (/<(h2|h3|p|div|ul|ol|li)\b/i.test(part)) {
        // bare block between extra captions: it belongs with the rescued tail
        moved.push(part);
      } else {
        kept += part;
      }
    }
    // Rescued content keeps its order: real blocks stay blocks; a bare inline
    // run (what an extra figcaption wrapped) becomes a paragraph.
    let tail = '';
    let pending = '';
    const flush = () => {
      if (pending.trim()) tail += `<p>${pending.trim()}</p>`;
      pending = '';
    };
    for (const chunk of moved) {
      const blockRe = /<(?:h2|h3|p|div|ul|ol|li)\b[^>]*>[\s\S]*?<\/(?:h2|h3|p|div|ul|ol|li)>/gi;
      let at = 0;
      for (const m of chunk.matchAll(blockRe)) {
        pending += chunk.slice(at, m.index ?? 0);
        flush();
        tail += m[0];
        at = (m.index ?? 0) + m[0].length;
      }
      pending += chunk.slice(at);
    }
    flush();
    return `${open}${kept}</figure>${tail}`;
  });

  return result;
}
/** Reduce sanitized HTML to plain text (Telegram mirror / notification body). */
export function htmlToText(input: string): string {
  if (!input) return '';
  let text = sanitizeHtml(input);
  // a caption describes a picture; without the picture it only repeats it in
  // the Telegram mirror, so drop the whole element rather than its words
  text = text
    .replace(/<figcaption[^>]*>[\s\S]*?<\/figcaption>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h2|h3|li|figure|figcaption)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '');
  return text
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Plain text without tags or entities — for comparisons / previews. */
export function htmlToPlain(input: string): string {
  return htmlToText(input);
}
