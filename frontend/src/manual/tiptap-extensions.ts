import { Extension } from '@tiptap/core';
import { StarterKit } from '@tiptap/starter-kit';
import { TableKit } from '@tiptap/extension-table';
import { Image } from '@tiptap/extension-image';

const ALIGN_VALUES = ['left', 'center', 'right', 'justify'] as const;

/**
 * Text alignment for manual paragraphs and headings. Stored as a `textAlign`
 * node attr and rendered as an inline `text-align` style — the same
 * declaration the backend sanitizer rebuilds from its fixed enum, so it
 * survives save -> bodyHtml -> reader. No extra package needed.
 */
const TextAlign = Extension.create({
  name: 'textAlign',
  addGlobalAttributes() {
    return [
      {
        types: ['heading', 'paragraph'],
        attributes: {
          textAlign: {
            default: null,
            parseHTML: (element: HTMLElement) => {
              const style = (element.getAttribute('style') || '').toLowerCase();
              const m = /text-align\s*:\s*(left|center|right|justify)\b/.exec(style);
              if (m) return m[1];
              const a = (element.getAttribute('align') || '').toLowerCase();
              return (ALIGN_VALUES as readonly string[]).includes(a) ? a : null;
            },
            renderHTML: (attributes: Record<string, any>) => {
              const v = attributes.textAlign;
              if (!(ALIGN_VALUES as readonly string[]).includes(v)) return {};
              return { style: `text-align: ${v}` };
            },
          },
        },
      },
    ];
  },
});

const UUID_RE = /\/api\/attachments\/([0-9a-fA-F-]{36})\/download/;

function parsePct(v: unknown): number | null {
  const raw = String(v ?? '').trim().replace(/%$/, '');
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 10 && n <= 100 && n % 5 === 0 ? n : null;
}

function parseWrap(v: unknown): 'left' | 'center' | 'right' | null {
  return v === 'left' || v === 'center' || v === 'right' ? v : null;
}

/**
 * Image node that stores only an attachment id. No URL, ticket or Base64 is
 * ever persisted; the src is rebuilt from the id at render time.
 * Optional layout attrs (width %, wrap left/center/right, text above, caption
 * below) render as the same <figure><img width><figcaption> markup the
 * sanitizer and reader CSS already support.
 */
export const AttachmentImage = Image.extend({
  name: 'image',
  addAttributes() {
    return {
      attachmentId: { default: null },
      alt: { default: null },
      width: { default: null },
      wrap: { default: null },
      caption: { default: null },
      captionTop: { default: null },
    };
  },
  renderHTML({ HTMLAttributes }) {
    const id = HTMLAttributes.attachmentId;
    const width = parsePct(HTMLAttributes.width);
    const wrap = parseWrap(HTMLAttributes.wrap);
    const caption = typeof HTMLAttributes.caption === 'string' ? HTMLAttributes.caption.trim() : '';
    const captionTop = typeof HTMLAttributes.captionTop === 'string' ? HTMLAttributes.captionTop.trim() : '';
    const imgAttrs: Record<string, any> = {
      src: `/api/attachments/${id}/download`,
      alt: HTMLAttributes.alt || '',
    };
    if (width) imgAttrs.width = `${width}%`;
    if (!width && !wrap && !caption && !captionTop) return ['img', imgAttrs];
    const style: string[] = [];
    if (wrap === 'left' || wrap === 'right') style.push(`float: ${wrap}`);
    if (width) style.push(`width: ${width}%`);
    const figAttrs = style.length ? { style: style.join('; ') } : {};
    const children: any[] = [];
    if (captionTop) children.push(['div', {}, captionTop]);
    children.push(['img', imgAttrs]);
    if (caption) children.push(['figcaption', {}, caption]);
    return ['figure', figAttrs, ...children];
  },
  parseHTML() {
    return [
      {
        tag: 'figure',
        getAttrs: (el: any) => {
          const img = el.querySelector?.('img[src]');
          if (!img) return false;
          const m = UUID_RE.exec(img.getAttribute('src') || '');
          if (!m) return false;
          const style = (el.getAttribute('style') || '').toLowerCase();
          const wrap = /float\s*:\s*left/.test(style)
            ? 'left'
            : /float\s*:\s*right/.test(style)
              ? 'right'
              : 'center';
          const figWidth = /width\s*:\s*(\d{1,3})\s*%/.exec(style)?.[1];
          const width = parsePct(img.getAttribute('width')) ?? parsePct(figWidth);
          const caption = (el.querySelector?.('figcaption')?.textContent || '').trim() || null;
          const captionTop = (el.querySelector?.('div')?.textContent || '').trim() || null;
          return {
            attachmentId: m[1],
            alt: img.getAttribute('alt'),
            width,
            wrap,
            caption,
            captionTop,
          };
        },
      },
      {
        tag: 'img[src]',
        getAttrs: (el: any) => {
          const m = UUID_RE.exec(el.getAttribute('src') || '');
          return {
            attachmentId: m ? m[1] : null,
            alt: el.getAttribute('alt'),
            width: parsePct(el.getAttribute('width')),
            wrap: null,
            caption: null,
            captionTop: null,
          };
        },
      },
    ];
  },
});

/**
 * Single extension list shared (as a copy) with the frontend. Keep in sync:
 * backend is canonical; CI hash-checks node/mark/attribute names.
 */
export function createExtensions() {
  return [
    StarterKit.configure({
      link: {
        protocols: ['https', 'http'],
        validate: (url: string) => /^https?:\/\//i.test(url),
      },
    }),
    TableKit.configure({ table: { resizable: true } }),
    TextAlign,
    AttachmentImage,
  ];
}

export { StarterKit, TableKit };
