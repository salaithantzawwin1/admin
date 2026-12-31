import { BadRequestException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { FONT_SIZE_OPTIONS, HIGHLIGHT_COLOR_PALETTE, TEXT_COLOR_PALETTE } from './tiptap-extensions';

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const SAFE_HREF = /^https?:\/\/[^\\s"'<>`]+$/i;
const MAX_DEPTH = 20;
const MAX_CHARS = 500_000;

export const ALLOWED_NODES = new Set([
  'doc', 'paragraph', 'heading', 'text', 'hardBreak',
  'bulletList', 'orderedList', 'listItem', 'blockquote', 'codeBlock', 'horizontalRule',
  'table', 'tableRow', 'tableHeader', 'tableCell', 'image',
]);

export const ALLOWED_MARKS = new Set([
  'bold', 'italic', 'underline', 'strike', 'code', 'link',
  'fontSize', 'textColor', 'highlight',
]);

const ALIGN_VALUES = new Set(['left', 'center', 'right', 'justify']);

export const NODE_ATTRS: Record<string, Set<string>> = {
  paragraph: new Set(['textAlign']),
  heading: new Set(['level', 'textAlign']),
  tableRow: new Set(['height']),
  fontSize: new Set(['size']),
  textColor: new Set(['color']),
  highlight: new Set(['color']),
  orderedList: new Set(['start', 'type']),
  codeBlock: new Set(['language']),
  link: new Set(['href', 'target', 'rel', 'class', 'title']),
  image: new Set(['attachmentId', 'alt', 'width', 'height', 'wrap', 'caption', 'captionTop']),
  tableCell: new Set(['colspan', 'rowspan', 'colwidth', 'align']),
  tableHeader: new Set(['colspan', 'rowspan', 'colwidth', 'align']),
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validateMarks(marks: unknown): any[] {
  if (marks === undefined) return [];
  if (!Array.isArray(marks)) throw new BadRequestException('marks must be an array');
  const out: any[] = [];
  for (const m of marks) {
    if (!isPlainObject(m)) throw new BadRequestException('mark must be an object');
    const type = m.type;
    if (typeof type !== 'string' || !ALLOWED_MARKS.has(type)) {
      throw new BadRequestException(`unknown mark type: ${String(type)}`);
    }
    const attrs = isPlainObject(m.attrs) ? { ...m.attrs } : {};
    const allowed = NODE_ATTRS[type] ?? new Set();
    // strip unknown attrs
    for (const k of Object.keys(attrs)) {
      if (!allowed.has(k)) delete attrs[k];
    }
    // mark-specific validation
    if (type === 'fontSize') {
      if (typeof attrs.size !== 'string' || !(FONT_SIZE_OPTIONS as readonly string[]).includes(attrs.size)) continue;
    }
    if (type === 'textColor') {
      if (typeof attrs.color !== 'string' || !(TEXT_COLOR_PALETTE as readonly string[]).includes(attrs.color)) continue;
    }
    if (type === 'highlight') {
      if (typeof attrs.color !== 'string' || !(HIGHLIGHT_COLOR_PALETTE as readonly string[]).includes(attrs.color)) continue;
    }
    if (type === 'link') {
      const href = attrs.href;
      if (typeof href !== 'string' || !SAFE_HREF.test(href)) {
        throw new BadRequestException('link href must be http(s)://');
      }
      for (const k of ['target', 'rel', 'class', 'title']) {
        if (attrs[k] !== undefined && typeof attrs[k] !== 'string') delete attrs[k];
      }
    }
    out.push(Object.keys(attrs).length ? { type, attrs } : { type });
  }
  return out;
}

async function validateNode(node: unknown, depth: number, sectionId: string, prisma: PrismaClient): Promise<any> {
  if (depth > MAX_DEPTH) throw new BadRequestException('nesting depth exceeds 20');
  if (!isPlainObject(node)) throw new BadRequestException('node must be an object');
  const type = node.type;
  if (typeof type !== 'string' || !ALLOWED_NODES.has(type)) {
    throw new BadRequestException(`unknown node type: ${String(type)}`);
  }
  const out: Record<string, unknown> = { type };
  // attrs
  if (node.attrs !== undefined) {
    if (!isPlainObject(node.attrs)) throw new BadRequestException('attrs must be an object');
    const allowed = NODE_ATTRS[type] ?? new Set();
    const attrs: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node.attrs)) {
      if (!allowed.has(k)) continue; // strip unknown
      attrs[k] = v;
    }
    // node-specific validation
    if (type === 'heading') {
      const lvl = attrs.level;
      if (lvl !== undefined && (typeof lvl !== 'number' || lvl < 1 || lvl > 6)) {
        throw new BadRequestException('heading level must be 1-6');
      }
    }
    if (type === 'paragraph' || type === 'heading') {
      if (typeof attrs.textAlign !== 'string' || !ALIGN_VALUES.has(attrs.textAlign)) delete attrs.textAlign;
    }
    if (type === 'tableRow') {
      const h = attrs.height;
      if (typeof h !== 'number' || !Number.isFinite(h) || h < 10 || h > 600) delete attrs.height;
    }
    if (type === 'orderedList') {
      if (attrs.start !== undefined && (typeof attrs.start !== 'number' || attrs.start < 1)) {
        delete attrs.start;
      }
      if (attrs.type !== undefined && (typeof attrs.type !== 'string' || !['1', 'a', 'A', 'i', 'I'].includes(attrs.type))) delete attrs.type;
    }
    if (type === 'codeBlock') {
      if (attrs.language !== undefined && typeof attrs.language !== 'string') delete attrs.language;
    }
    if (type === 'tableCell' || type === 'tableHeader') {
      for (const k of ['colspan', 'rowspan']) {
        if (attrs[k] !== undefined && (typeof attrs[k] !== 'number' || (attrs[k] as number) < 1)) delete attrs[k];
      }
      if (attrs.colwidth !== undefined) {
        if (!Array.isArray(attrs.colwidth)) delete attrs.colwidth;
        else attrs.colwidth = (attrs.colwidth as unknown[]).filter((n) => typeof n === 'number');
      }
      if (attrs.align !== undefined && attrs.align !== 'left' && attrs.align !== 'center' && attrs.align !== 'right') delete attrs.align;
    }
    if (type === 'image') {
      const id = attrs.attachmentId;
      if (typeof id !== 'string' || !UUID_RE.test(id)) {
        throw new BadRequestException('image attachmentId must be a UUID');
      }
      // ownership check
      const att = await prisma.attachment.findUnique({ where: { id }, select: { manualSectionId: true } });
      if (!att || att.manualSectionId !== sectionId) {
        throw new BadRequestException('image attachment does not belong to this section');
      }
      if (attrs.alt !== undefined && typeof attrs.alt !== 'string') attrs.alt = String(attrs.alt ?? '').slice(0, 200);
      if (attrs.width !== undefined && attrs.width !== null) {
        const w = attrs.width;
        if (typeof w !== 'number' || !Number.isInteger(w) || w < 10 || w > 100) {
          throw new BadRequestException('image width must be an integer 10-100');
        }
      }
      if (attrs.height !== undefined && attrs.height !== null) {
        const h = attrs.height;
        if (typeof h !== 'number' || !Number.isInteger(h) || h < 40 || h > 1200) {
          throw new BadRequestException('image height must be an integer 40-1200');
        }
      }
      if (attrs.wrap !== undefined && attrs.wrap !== null) {
        if (attrs.wrap !== 'left' && attrs.wrap !== 'center' && attrs.wrap !== 'right' && attrs.wrap !== 'none') {
          throw new BadRequestException('image wrap must be left, center, right or none');
        }
      }
      if (attrs.caption !== undefined && attrs.caption !== null) {
        if (typeof attrs.caption !== 'string') delete attrs.caption;
        else attrs.caption = attrs.caption.slice(0, 300);
      }
      if (attrs.captionTop !== undefined && attrs.captionTop !== null) {
        if (typeof attrs.captionTop !== 'string') delete attrs.captionTop;
        else attrs.captionTop = attrs.captionTop.slice(0, 300);
      }
    }
    if (Object.keys(attrs).length) out.attrs = attrs;
  }
  // text
  if (type === 'text') {
    if (typeof node.text !== 'string') throw new BadRequestException('text node requires text string');
    out.text = node.text;
    const marks = validateMarks(node.marks);
    if (marks.length) out.marks = marks;
    return out;
  }
  // hardBreak / horizontalRule: no content
  if (type === 'hardBreak' || type === 'horizontalRule') {
    return out;
  }
  // content
  if (node.content !== undefined) {
    if (!Array.isArray(node.content)) throw new BadRequestException('content must be an array');
    const children: any[] = [];
    for (const c of node.content) {
      children.push(await validateNode(c, depth + 1, sectionId, prisma));
    }
    if (children.length) out.content = children;
  }
  return out;
}

export async function validateBodyJson(raw: unknown, sectionId: string, prisma: PrismaClient): Promise<any> {
  const serialized = JSON.stringify(raw ?? null);
  if (serialized.length > MAX_CHARS) throw new BadRequestException('bodyJson exceeds 500,000 characters');
  if (!isPlainObject(raw)) throw new BadRequestException('bodyJson must be an object');
  const doc = await validateNode(raw, 0, sectionId, prisma);
  if (doc.type !== 'doc') throw new BadRequestException('root node must be type "doc"');
  return doc;
}