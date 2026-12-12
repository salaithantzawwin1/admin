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
]);

/** Tags whose entire content is discarded (never render their inner text). */
const DROP_WITH_CONTENT = ['script', 'style', 'iframe', 'object', 'embed'];

const SAFE_HREF = /^https?:\/\/[^\s"'<>`]+$/i;

const escapeText = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

/** The single attribute set we are willing to emit: a safe absolute link. */
function safeAnchorAttributes(tag: string): string {
  const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
  const raw = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '').trim();
  if (!raw || !SAFE_HREF.test(raw)) return '';
  const href = raw.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return ` href="${href}" rel="noopener noreferrer" target="_blank"`;
}

/**
 * A manual screenshot is an attachment we stored ourselves: either its download
 * path or an absolute https URL. `data:`, `javascript:` and any other scheme
 * never match.
 */
const SAFE_IMG_SRC = /^(\/api\/attachments\/[0-9a-fA-F-]{36}\/download|https:\/\/[^\s"'<>]+)$/;

/** `src` + `alt` (+ an optional manual width %) only — no other attribute we ever emit. */
function safeImageAttributes(tag: string): string {
  const pick = (name: string) => {
    const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
    return (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
  };
  const src = pick('src');
  if (!SAFE_IMG_SRC.test(src)) return '';
  const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const alt = pick('alt').slice(0, 200);
  // a manual figure width (editor slider/buttons). Parsed as a number from the
  // range 10-100% and re-emitted — never copied raw, so `width:100%;position:fixed`
  // cannot ride along. Preferred attribute, then a width: declaration.
  const rawWidth = pick('width').replace(/%$/, '');
  const styleWidth = /width\s*:\s*(\d{1,3})\s*%/.exec(pick('style').toLowerCase())?.[1];
  const pct = parseInt(rawWidth || styleWidth || '', 10);
  const width = Number.isFinite(pct) && pct >= 10 && pct <= 100 ? ` width="${pct}%"` : '';
  return ` src="${esc(src)}" alt="${esc(alt)}"${width}`;
}

/**
 * The only style we ever emit, rebuilt from an enum — never copied raw, so a
 * value like `url(javascript:…)` or `position:fixed` cannot ride along.
 * `text-align` (left/center/right/justify) is what the composer's alignment
 * buttons produce (Chrome writes it as a style, Firefox as an `align`
 * attribute); `float` is how a manual screenshot sits beside its text, and
 * it is kept only where `images` is on — announcements never float.
 * `clear` is what the editor's "restart text below" button writes: it ends
 * the wrap so the next paragraph starts under the picture again. Same rule:
 * manual blocks only.
 * `font-family` is the manual editor's font picker: only the three option
 * names below survive (rebuilt from the fixed list, never copied raw), and
 * only where `fonts` is on — announcements never carry a font.
 * `color` is the manual font-color picker: only the fixed palette below
 * survives (rebuilt from the list, never copied raw), manual only.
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

/** `color` → one palette hex (lowercase, rebuilt), or null. */
function manualColor(style: string): string | null {
  const m = /color\s*:\s*(#[0-9a-f]{3,8})/i.exec(style);
  if (!m) return null;
  let hex = m[1].toLowerCase();
  if (hex.length === 4) hex = `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
  if (hex.length === 9) hex = hex.slice(0, 7);
  return (MANUAL_COLORS as readonly string[]).includes(hex) ? hex : null;
}

function safeStyle(tag: string, allowFloat: boolean, allowClear = false, allowFont = false, allowColor = false): string {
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
    const color = manualColor(style);
    if (color) decls.push(`color: ${color}`);
  }
  if (allowFloat) {
    const float = /float\s*:\s*(left|right)\b/.exec(style)?.[1];
    if (float) decls.push(`float: ${float}`);
  }
  if (allowClear && /clear\s*:\s*both\b/.test(style)) decls.push('clear: both');
  return decls.length ? ` style="${decls.join('; ')}"` : '';
}

/** Inline text styling is alignment only; headings/lists get the same treatment. */
const ALIGNABLE = new Set(['p', 'div', 'h2', 'h3', 'li', 'figure', 'figcaption']);

/**
 * A manual font may sit on a paragraph or heading and carry into its inline
 * children — but not on a figure/caption: the caption keeps the page font,
 * and a float/width figure must not inherit a stray stack. Same gate as
 * `clear`: `images` on, `p`/`div` only.
 */
const FONT_TAGS = new Set(['p', 'div', 'h2', 'h3', 'li']);

/** A manual font color may sit on a paragraph/heading (block) or a <span>. */
const COLOR_TAGS = new Set(['p', 'div', 'h2', 'h3', 'li', 'span']);

/** Rebuild one `<…>` run: allow-listed tag or nothing at all. */
function renderTag(tag: string, images = false): string {
  const parsed = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9]*)/.exec(tag);
  if (!parsed) return ''; // <!doctype>, <!-- comment -->, <?xml …>, <  >
  const closing = parsed[1] === '/';
  const name = parsed[2].toLowerCase();
  // <img> is opt-in: the manual embeds its own uploaded screenshots, and the
  // attribute builder above is the only way one survives
  if (name === 'img' && images) {
    if (closing) return '';
    const attrs = safeImageAttributes(tag);
    return attrs ? `<img${attrs} />` : '';
  }
  if (!ALLOWED_TAGS.has(name)) return '';
  if (closing) return `</${name}>`;
  const selfClosing = /\/\s*>$/.test(tag);
  const attrs =
    name === 'a'
      ? safeAnchorAttributes(tag)
      : ALIGNABLE.has(name) || COLOR_TAGS.has(name)
        ? safeStyle(tag, images && name === 'figure', images && (name === 'p' || name === 'div'), images && FONT_TAGS.has(name), images && COLOR_TAGS.has(name))
        : '';
  return `<${name}${attrs}${selfClosing ? ' /' : ''}>`;
}

/**
 * Allow-list sanitizer. `images: true` (User Manual only) also keeps
 * attachment-backed <img> tags; announcements never pass it, so their
 * behaviour is unchanged.
 */
export function sanitizeHtml(input: string, opts: { images?: boolean } = {}): string {
  if (!input) return '';
  let out = input;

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
    result += renderTag(match[0], opts.images === true);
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
  text = text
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
