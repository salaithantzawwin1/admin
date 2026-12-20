import { Extension, Mark, mergeAttributes } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { StarterKit } from '@tiptap/starter-kit';
import { TableKit } from '@tiptap/extension-table';
import { Image } from '@tiptap/extension-image';

const ALIGN_VALUES = ['left', 'center', 'right', 'justify'] as const;

/** Fixed text-color palette (lowercase hex). The backend sanitizer keeps only these. */
export const TEXT_COLOR_PALETTE = [
  '#000000', '#374151', '#6b7280', '#b91c1c', '#dc2626', '#ea580c', '#d97706',
  '#15803d', '#16a34a', '#0f766e', '#2563eb', '#1d4ed8', '#7c3aed', '#db2777',
] as const;

/** Fixed highlight palette, separate from the text-color palette. */
export const HIGHLIGHT_COLOR_PALETTE = [
  '#fef08a', '#fde68a', '#fed7aa', '#fecaca', '#fbcfe8', '#e9d5ff', '#bfdbfe', '#bbf7d0',
] as const;

export const FONT_SIZE_OPTIONS = [
  '12px', '14px', '16px', '18px', '20px', '22px', '24px', '26px', '28px', '36px',
] as const;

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

/** One inline style read from a <span style="…"> as a lowercase value. */
function styleValue(element: HTMLElement, prop: string): string {
  const style = element.getAttribute('style') || '';
  const m = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i').exec(style);
  return m ? m[1].trim().toLowerCase() : '';
}

/**
 * Inline style mark on <span>: stores one value from a fixed list and renders
 * it as a single `prop: value` style. Values outside the list are rejected on
 * parse and on render; the backend validates the same list again.
 */
function styleSpanMark(name: string, prop: string, attrKey: string, allowed: readonly string[]) {
  return Mark.create({
    name,
    addAttributes() {
      return {
        [attrKey]: {
          default: null,
          parseHTML: (element: HTMLElement) => {
            const v = styleValue(element, prop);
            return allowed.includes(v) ? v : null;
          },
          renderHTML: (attributes: Record<string, any>) => {
            const v = String(attributes[attrKey] || '').toLowerCase();
            return allowed.includes(v) ? { style: `${prop}: ${v}` } : {};
          },
        },
      };
    },
    parseHTML() {
      return [
        {
          tag: 'span',
          getAttrs: (element: HTMLElement) => {
            const v = styleValue(element, prop);
            return allowed.includes(v) ? { [attrKey]: v } : false;
          },
        },
      ];
    },
    renderHTML({ HTMLAttributes }) {
      return ['span', mergeAttributes(HTMLAttributes), 0];
    },
  });
}

const FontSize = styleSpanMark('fontSize', 'font-size', 'size', FONT_SIZE_OPTIONS);
const TextColor = styleSpanMark('textColor', 'color', 'color', TEXT_COLOR_PALETTE);
const Highlight = styleSpanMark('highlight', 'background-color', 'color', HIGHLIGHT_COLOR_PALETTE);

/** Row height (pixels, 20–600) written by the table row drag handle. */
const TableRowHeight = Extension.create({
  name: 'tableRowHeight',
  addGlobalAttributes() {
    return [
      {
        types: ['tableRow'],
        attributes: {
          height: {
            default: null,
            parseHTML: (element: HTMLElement) => {
              const m = /(?:^|;)\s*height\s*:\s*(\d{1,4})\s*px/i.exec(element.getAttribute('style') || '');
              const n = m ? parseInt(m[1], 10) : 0;
              return n >= 20 && n <= 600 ? n : null;
            },
            renderHTML: (attributes: Record<string, any>) => {
              const n = Number(attributes.height);
              if (!Number.isFinite(n) || n < 20 || n > 600) return {};
              return { style: `height: ${Math.round(n)}px` };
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

function parseWrap(v: unknown): 'left' | 'center' | 'right' | 'none' | null {
  return v === 'left' || v === 'center' || v === 'right' || v === 'none' ? v : null;
}

/**
 * Image node that stores only an attachment id. No URL, ticket or Base64 is
 * ever persisted; the src is rebuilt from the id at render time.
 * Optional layout attrs (width %, wrap left/center/right/none, text above,
 * caption below) render as the same <figure><img width><figcaption> markup the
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
    // "none" = its own row, left aligned (the reader CSS honours text-align: left on figure).
    if (wrap === 'none') style.push('text-align: left');
    if (width) style.push(`width: ${width}%`);
    const figAttrs = style.length ? { style: style.join('; ') } : {};
    const children: any[] = [];
    if (captionTop) children.push(['div', {}, captionTop]);
    children.push(['img', imgAttrs]);
    if (caption) children.push(['figcaption', {}, caption]);
    return ['figure', figAttrs, ...children];
  },
  addNodeView() {
    return ({ node }: any) => {
      const id = node.attrs.attachmentId;
      const path = id ? `/api/attachments/${id}/download` : '';
      const width = parsePct(node.attrs.width);
      const wrap = parseWrap(node.attrs.wrap);
      const caption = typeof node.attrs.caption === 'string' ? node.attrs.caption.trim() : '';
      const captionTop = typeof node.attrs.captionTop === 'string' ? node.attrs.captionTop.trim() : '';

      const dom = (globalThis as any).document.createElement('figure');
      const style: string[] = [];
      if (wrap === 'left' || wrap === 'right') style.push(`float: ${wrap}`);
      if (wrap === 'none') style.push('text-align: left');
      if (width) style.push(`width: ${width}%`);
      if (style.length) dom.setAttribute('style', style.join('; '));

      if (captionTop) {
        const div = (globalThis as any).document.createElement('div');
        div.textContent = captionTop;
        dom.appendChild(div);
      }
      const img = (globalThis as any).document.createElement('img');
      img.alt = node.attrs.alt || '';
      if (width) img.setAttribute('width', `${width}%`);
      if (path) img.dataset.srcPath = path;
      // no src -> browser does not fetch (no 401); ticket minted by editor swap effect
      dom.appendChild(img);
      if (caption) {
        const fc = (globalThis as any).document.createElement('figcaption');
        fc.textContent = caption;
        dom.appendChild(fc);
      }

      return {
        dom,
        update(updatedNode: any) {
          if (updatedNode.type !== node.type) return false;
          if (JSON.stringify(updatedNode.attrs) === JSON.stringify(node.attrs)) return true;
          return false;
        },
        destroy() {},
      };
    };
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
              : /text-align\s*:\s*left/.test(style)
                ? 'none'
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
 * ProseMirror plugin that blanks bare attachment srcs synchronously, before the
 * browser can fetch (and 401) them. The ticketed URL is minted afterwards by
 * the editor's swap effect.
 */
export const BlankBareImageSrc = Extension.create({
  name: 'blankBareImageSrc',
  addProseMirrorPlugins() {
    const blank = (view: any) => {
      if (!view || !view.dom) return;
      view.dom.querySelectorAll('img').forEach((img: HTMLImageElement) => {
        const src = img.getAttribute('src') || '';
        if (src.startsWith('/api/attachments/') && !src.includes('?ticket=')) {
          img.dataset.srcPath = src;
          img.removeAttribute('src');
        }
      });
    };
    return [
      new Plugin({
        view(editorView) {
          blank(editorView);
          return { update: () => blank(editorView), destroy: () => {} };
        },
      }),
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
    FontSize,
    TextColor,
    Highlight,
    TableRowHeight,
    AttachmentImage,
    BlankBareImageSrc,
  ];
}

export { StarterKit, TableKit };
