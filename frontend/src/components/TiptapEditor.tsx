import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import { CellSelection, TableMap, selectionCell } from '@tiptap/pm/tables';
import {
  createExtensions,
  FONT_SIZE_OPTIONS,
  HIGHLIGHT_COLOR_PALETTE,
  TEXT_COLOR_PALETTE,
} from '../manual/tiptap-extensions';
import { mintPreviewUrl } from '../util/previewTicket';

interface Props {
  value: any;
  onChange: (json: any, html: string) => void;
  minHeight?: number;
  titleMm?: string;
  titleEn?: string;
  onImageFile?: (file: File) => Promise<string>;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
}

const SAFE_LINK = /^https?:\/\/[^\s"'<>`]+$/i;
const WRAP_OPTIONS = [
  ['left', '◀', 'Float left, text wraps on the right'],
  ['right', '▶', 'Float right, text wraps on the left'],
  ['center', '●', 'Centered, no text wrap'],
  ['none', '■', 'Own row, left aligned, no text wrap'],
] as const;

export function TiptapEditor({ value, onChange, minHeight = 480, titleMm, titleEn, onImageFile, onCompositionStart, onCompositionEnd }: Props) {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState('');
  const [linkError, setLinkError] = useState('');
  const [linkExisting, setLinkExisting] = useState(false);
  const [pop, setPop] = useState<'text' | 'bg' | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [panelPos, setPanelPos] = useState({ left: 0, top: 0 });
  const [tableClosedAt, setTableClosedAt] = useState<number | null>(null);
  const insertImageRef = useRef<((file: File) => Promise<void>) | null>(null);
  const openLinkRef = useRef<() => void>(() => {});

  const editor = useEditor({
    extensions: createExtensions(),
    // Tiptap v3 does not re-render React on selection changes by default.
    // The table/image panels depend on the current selection, so enable it.
    shouldRerenderOnTransaction: true,
    content: value || { type: 'doc', content: [{ type: 'paragraph' }] },
    editorProps: {
      // A picture copied from another page/clipboard is uploaded and inserted
      // the same way the image button does.
      handlePaste: (_view, event) => {
        const items = event.clipboardData?.items;
        if (!items || !insertImageRef.current) return false;
        for (const it of Array.from(items)) {
          if (it.kind === 'file' && it.type.startsWith('image/')) {
            const file = it.getAsFile();
            if (file) {
              event.preventDefault();
              void insertImageRef.current(file);
              return true;
            }
          }
        }
        return false;
      },
    },
    onUpdate: ({ editor }) => {
      onChangeRef.current(editor.getJSON(), editor.getHTML());
    },
  });

  // Sync external value (e.g. reset) into editor.
  useEffect(() => {
    if (!editor) return;
    const current = JSON.stringify(editor.getJSON());
    const next = JSON.stringify(value || { type: 'doc', content: [{ type: 'paragraph' }] });
    if (current !== next) {
      editor.commands.setContent(value || { type: 'doc', content: [{ type: 'paragraph' }] }, { emitUpdate: false });
    }
  }, [value, editor]);

  const insertImage = useCallback(async (file: File) => {
    if (!editor || !onImageFile) return;
    const path = await onImageFile(file);
    const m = path.match(/\/api\/attachments\/([0-9a-fA-F-]{36})\/download/);
    if (m) {
      editor.chain().focus().setImage({ attachmentId: m[1], alt: file.name } as any).run();
    }
  }, [editor, onImageFile]);
  insertImageRef.current = insertImage;

  // Swap stored attachment paths for ticketed preview URLs so images render
  // during editing (an <img> cannot send the session header).
  useLayoutEffect(() => {
    if (!editor) return;
    let cancelled = false;
    const swap = async () => {
      const imgs = Array.from(editor.view.dom.querySelectorAll("img"));
      await Promise.all(imgs.map(async (img) => {
        const src = img.getAttribute("src") || "";
        const stored = img.dataset.srcPath || "";
        if (src.includes("?ticket=") || stored.includes("?ticket=")) return;
        const path = src.startsWith("/api/attachments/") ? src : stored;
        if (!(path.indexOf("/api/attachments/") === 0 && path.endsWith("/download"))) return;
        if (src.startsWith("/api/attachments/")) { img.dataset.srcPath = src; img.removeAttribute("src"); }
        try {
          const t = await mintPreviewUrl(path);
          if (!cancelled) img.setAttribute("src", t);
        } catch { /* ignore */ }
      }));
    };
    void swap();
    const mo = new MutationObserver(() => { void swap(); });
    mo.observe(editor.view.dom, { childList: true, subtree: true });
    const onUpdate = () => { void swap(); };
    editor.on("update", onUpdate);
    return () => { cancelled = true; mo.disconnect(); editor.off("update", onUpdate); };
  }, [editor]);

  // Close the color palettes / help card on an outside click.
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t || !t.closest) return;
      if (!t.closest('[data-pop]')) setPop(null);
      if (!t.closest('[data-help]')) setHelpOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);

  // Ctrl+K opens the link dialog; Esc closes the dialog, palettes and help.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPop(null);
        setHelpOpen(false);
        setLinkOpen(false);
        setLinkError('');
        if (editor) {
          if (editor.isActive('image')) editor.chain().focus().setTextSelection(editor.state.selection.to).run();
          else if (editor.isActive('table')) setTableClosedAt(editor.state.selection.from);
        }
        return;
      }
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'k') return;
      const active = document.activeElement;
      if (active && editor && editor.view.dom.contains(active)) {
        e.preventDefault();
        openLinkRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editor]);

  // Drag the bottom edge of a table row to change its height (20–600 px).
  useEffect(() => {
    if (!editor) return;
    const dom = editor.view.dom as HTMLElement;
    const EDGE = 4;
    let drag: { tr: HTMLTableRowElement; pos: number; startY: number; startH: number } | null = null;

    // Document position of the tableRow node that owns this cell.
    const rowAt = (cell: HTMLElement): number => {
      const rect = cell.getBoundingClientRect();
      const coords = editor.view.posAtCoords({ left: rect.left + 2, top: rect.top + 2 });
      if (!coords) return -1;
      const $pos = editor.state.doc.resolve(coords.pos);
      for (let d = $pos.depth; d > 0; d -= 1) {
        if ($pos.node(d).type.name === 'tableRow') return $pos.before(d);
      }
      return -1;
    };
    const onMove = (e: MouseEvent) => {
      if (drag) {
        const next = Math.min(600, Math.max(30, Math.round(drag.startH + (e.clientY - drag.startY))));
        drag.tr.style.height = `${next}px`;
        return;
      }
      const cell = (e.target as HTMLElement).closest?.('td, th') as HTMLElement | null;
      dom.style.cursor = cell && Math.abs(e.clientY - cell.getBoundingClientRect().bottom) <= EDGE ? 'row-resize' : '';
    };
    const onDown = (e: MouseEvent) => {
      if (drag) return;
      const cell = (e.target as HTMLElement).closest?.('td, th') as HTMLElement | null;
      if (!cell || !dom.contains(cell)) return;
      const rect = cell.getBoundingClientRect();
      if (Math.abs(e.clientY - rect.bottom) > EDGE) return;
      const tr = cell.closest('tr') as HTMLTableRowElement | null;
      if (!tr) return;
      const pos = rowAt(cell);
      if (pos < 0) return;
      e.preventDefault();
      drag = { tr, pos, startY: e.clientY, startH: rect.height };
      dom.style.cursor = 'row-resize';
    };
    const onUp = () => {
      if (!drag) return;
      const { tr, pos } = drag;
      drag = null;
      dom.style.cursor = '';
      const px = parseInt(tr.style.height || '', 10);
      if (!Number.isFinite(px) || px < 20 || px > 600) return;
      const $pos = editor.state.doc.resolve(pos);
      if ($pos.nodeAfter?.type.name !== 'tableRow') return;
      const tr2 = editor.state.tr.setNodeMarkup(pos, undefined, { ...$pos.nodeAfter.attrs, height: px });
      editor.view.dispatch(tr2);
    };
    dom.addEventListener('mousemove', onMove);
    dom.addEventListener('mousedown', onDown);
    window.addEventListener('mouseup', onUp);
    return () => {
      dom.removeEventListener('mousemove', onMove);
      dom.removeEventListener('mousedown', onDown);
      window.removeEventListener('mouseup', onUp);
      dom.style.cursor = '';
    };
  }, [editor]);

  // Shift+Click selects a block of table cells, like the mock editor.
  useEffect(() => {
    if (!editor) return;
    const dom = editor.view.dom as HTMLElement;
    let anchor: number | null = null;
    const cellPosAt = (cell: HTMLElement): number | null => {
      try {
        const pos = editor.view.posAtDOM(cell, 0);
        const $p = editor.state.doc.resolve(pos);
        for (let d = $p.depth; d > 0; d -= 1) {
          const name = $p.node(d).type.name;
          if (name === 'tableCell' || name === 'tableHeader') return $p.before(d);
        }
      } catch { /* not inside the edited document */ }
      return null;
    };
    const currentCellPos = (): number | null => {
      const $from = editor.state.selection.$from;
      for (let d = $from.depth; d > 0; d -= 1) {
        const name = $from.node(d).type.name;
        if (name === 'tableCell' || name === 'tableHeader') return $from.before(d);
      }
      return null;
    };
    const onDown = (e: MouseEvent) => {
      const cell = (e.target as HTMLElement).closest?.('td, th') as HTMLElement | null;
      if (!cell || !dom.contains(cell)) { anchor = null; return; }
      const pos = cellPosAt(cell);
      if (pos === null) return;
      if (e.shiftKey) {
        const start = anchor ?? currentCellPos();
        if (start !== null && start !== pos) {
          const sel = CellSelection.create(editor.state.doc, start, pos);
          editor.view.dispatch(editor.state.tr.setSelection(sel).scrollIntoView());
          editor.view.focus();
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
      anchor = pos;
    };
    const onSel = () => {
      if (editor.state.selection instanceof CellSelection) return;
      anchor = currentCellPos();
    };
    dom.addEventListener('mousedown', onDown, true);
    editor.on('selectionUpdate', onSel);
    return () => {
      dom.removeEventListener('mousedown', onDown, true);
      editor.off('selectionUpdate', onSel);
    };
  }, [editor]);

  const inTable = !!editor?.isActive('table');
  const imgSelected = !!editor?.isActive('image');
  const selFrom = editor ? editor.state.selection.from : 0;
  const tableOpen = inTable && tableClosedAt !== selFrom;

  // Place the floating panel beside the selected picture / table cell.
  useLayoutEffect(() => {
    if (!editor || (!imgSelected && !tableOpen)) return;
    const place = () => {
      const sel = editor.state.selection;
      let node: Node | null = null;
      try {
        if (imgSelected) {
          node = editor.view.nodeDOM(sel.from);
        } else {
          const cellDom = editor.view.nodeDOM(selectionCell(editor.state).pos);
          const cellEl = cellDom instanceof HTMLElement ? cellDom : (cellDom?.parentElement ?? null);
          // Anchor the Table panel beside the whole table so it never hides columns.
          node = cellEl?.closest('table') ?? cellDom;
        }
      } catch { node = null; }
      const el = node instanceof HTMLElement ? node : (node?.parentElement ?? null);
      if (!el) return;
      const r = el.getBoundingClientRect();
      const W = imgSelected ? 268 : 276;
      const H = imgSelected ? 330 : 340;
      const M = 10;
      let left = r.right + M;
      if (left + W > window.innerWidth - M) {
        left = r.left - W - M;
        if (left < M) left = Math.max(M, Math.min(window.innerWidth - W - M, r.left));
      }
      const top = Math.min(Math.max(M, r.top), Math.max(M, window.innerHeight - H - M));
      setPanelPos((prev) => (prev.left === left && prev.top === top ? prev : { left, top }));
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [editor, imgSelected, tableOpen, selFrom]);

  if (!editor) return <div className="word-editor-loading">Loading editor…</div>;

  const btn = (label: any, onClick: () => void, active = false, title?: string, disabled = false) => (
    <button
      type="button"
      title={title || (typeof label === 'string' ? label : undefined)}
      disabled={disabled}
      onClick={onClick}
      className={`word-tb${active ? ' is-active' : ''}`}
    >
      {label}
    </button>
  );

  // Text alignment: apply to the current block (or every selected block).
  // Clicking the active alignment again removes it.
  const setAlign = (value: 'left' | 'center' | 'right' | 'justify') => {
    const next = editor.isActive({ textAlign: value }) ? null : value;
    editor.chain().focus().updateAttributes('paragraph', { textAlign: next }).run();
    editor.chain().focus().updateAttributes('heading', { textAlign: next }).run();
  };

  // Remove inline formatting (bold, italic, underline, strike, link, font size,
  // colors) and block alignment, but keep the block type (heading, list, table,
  // image).
  const clearFormatting = () => {
    editor.chain().focus().unsetAllMarks().run();
    editor.chain().focus().updateAttributes('paragraph', { textAlign: null }).run();
    editor.chain().focus().updateAttributes('heading', { textAlign: null }).run();
  };

  const openLinkDialog = () => {
    const existing = editor.isActive('link') ? String(editor.getAttributes('link').href || '') : '';
    setLinkExisting(!!existing);
    setLinkUrl(existing || 'https://');
    setLinkError('');
    setLinkOpen(true);
  };
  openLinkRef.current = openLinkDialog;

  const applyLink = () => {
    const url = linkUrl.trim();
    if (!SAFE_LINK.test(url)) {
      setLinkError('Enter a URL starting with http:// or https://');
      return;
    }
    const hasSelection = !editor.state.selection.empty;
    if (linkExisting) {
      editor.chain().focus().extendMarkRange('link').setLink({ href: url }).run();
    } else if (!hasSelection) {
      editor.chain().focus().insertContent({
        type: 'text',
        text: url,
        marks: [{ type: 'link', attrs: { href: url } }],
      }).run();
    } else {
      editor.chain().focus().setLink({ href: url }).run();
    }
    setLinkOpen(false);
    setLinkError('');
  };

  const removeLink = () => {
    editor.chain().focus().extendMarkRange('link').unsetLink().run();
    setLinkOpen(false);
    setLinkError('');
  };

  const fontSize = String(editor.getAttributes('fontSize').size || '');
  const textColor = String(editor.getAttributes('textColor').color || '');
  const highlight = String(editor.getAttributes('highlight').color || '');
  const block = editor.isActive('heading', { level: 1 }) ? '1'
    : editor.isActive('heading', { level: 2 }) ? '2'
      : editor.isActive('heading', { level: 3 }) ? '3' : '0';

  const imgAttrs = imgSelected ? editor.getAttributes('image') : {};
  const imgWidth = typeof imgAttrs.width === 'number' ? imgAttrs.width : null;
  const imgWrap = imgAttrs.wrap === 'left' || imgAttrs.wrap === 'right' || imgAttrs.wrap === 'none' ? imgAttrs.wrap : 'center';
  const imgCaptionTop = typeof imgAttrs.captionTop === 'string' ? imgAttrs.captionTop : '';
  const imgCaption = typeof imgAttrs.caption === 'string' ? imgAttrs.caption : '';
  const rowHeight = inTable ? (typeof editor.getAttributes('tableRow')?.height === 'number' ? editor.getAttributes('tableRow').height : null) : null;
  const [rowHeightDraft, setRowHeightDraft] = useState<string>(rowHeight != null ? String(rowHeight) : '');
  useEffect(() => { setRowHeightDraft(rowHeight != null ? String(rowHeight) : ''); }, [rowHeight]);
  const setImg = (patch: Record<string, any>) => {
    editor.chain().focus().updateAttributes('image', patch).run();
  };
  // Select every cell in the current row or column so TableKit's mergeCells
  // can merge it into one cell (rowspan/colspan is computed by the command).
  const mergeLine = (mode: 'row' | 'col') => {
    if (!editor.isActive('table')) return;
    const { state, view } = editor;
    const $cell = selectionCell(state);
    const table = $cell.node(-1);
    const tableStart = $cell.start(-1);
    const map = TableMap.get(table);
    const cell = map.findCell($cell.pos - tableStart);
    const rect = mode === 'row'
      ? { left: 0, top: cell.top, right: map.width, bottom: cell.top + 1 }
      : { left: cell.left, top: 0, right: cell.left + 1, bottom: map.height };
    const cells = map.cellsInRect(rect);
    if (cells.length < 2) return;
    const sel = CellSelection.create(state.doc, tableStart + cells[0], tableStart + cells[cells.length - 1]);
    view.dispatch(state.tr.setSelection(sel));
    editor.chain().focus().mergeCells().run();
  };
  // Merge the current cell with the cell directly to its right / below it.
  const mergeNeighbor = (dir: 'right' | 'down') => {
    if (!editor.isActive('table')) return;
    const { state, view } = editor;
    const $cell = selectionCell(state);
    const table = $cell.node(-1);
    const tableStart = $cell.start(-1);
    const map = TableMap.get(table);
    const cell = map.findCell($cell.pos - tableStart);
    if (dir === 'right' && cell.right >= map.width) return;
    if (dir === 'down' && cell.bottom >= map.height) return;
    const rect = dir === 'right'
      ? { left: cell.left, top: cell.top, right: Math.min(map.width, cell.right + 1), bottom: cell.bottom }
      : { left: cell.left, top: cell.top, right: cell.right, bottom: Math.min(map.height, cell.bottom + 1) };
    const cells = map.cellsInRect(rect);
    if (cells.length < 2) return;
    const sel = CellSelection.create(state.doc, tableStart + cells[0], tableStart + cells[cells.length - 1]);
    view.dispatch(state.tr.setSelection(sel));
    editor.chain().focus().mergeCells().run();
  };

  return (
    <>
      <div className="word-ribbon" role="toolbar" aria-label="Editor toolbar">
        {btn('↶', () => editor.chain().focus().undo().run(), false, 'Undo (Ctrl+Z)', !editor.can().undo())}
        {btn('↷', () => editor.chain().focus().redo().run(), false, 'Redo (Ctrl+Y)', !editor.can().redo())}
        <span className="word-sep" />
        <select
          aria-label="Paragraph style"
          title="Paragraph style"
          value={block}
          onChange={(e) => {
            const v = e.target.value;
            if (v === '0') editor.chain().focus().setParagraph().run();
            else editor.chain().focus().setHeading({ level: Number(v) as 1 | 2 | 3 }).run();
          }}
          className="word-tb-select"
        >
          <option value="0">Paragraph</option>
          <option value="1">Heading 1</option>
          <option value="2">Heading 2</option>
          <option value="3">Heading 3</option>
        </select>
        <select
          aria-label="Font size"
          title="Font size"
          value={fontSize}
          onChange={(e) => {
            const size = e.target.value;
            if (size) editor.chain().focus().setMark('fontSize', { size }).run();
            else editor.chain().focus().unsetMark('fontSize').run();
          }}
          className="word-tb-select"
        >
          <option value="">Size</option>
          {FONT_SIZE_OPTIONS.map((size) => (
            <option key={size} value={size}>{parseInt(size, 10)}</option>
          ))}
        </select>
        {btn('B', () => editor.chain().focus().toggleBold().run(), editor.isActive('bold'), 'Bold (Ctrl+B)')}
        {btn('I', () => editor.chain().focus().toggleItalic().run(), editor.isActive('italic'), 'Italic (Ctrl+I)')}
        {btn('U', () => editor.chain().focus().toggleUnderline().run(), editor.isActive('underline'), 'Underline (Ctrl+U)')}
        {btn('S', () => editor.chain().focus().toggleStrike().run(), editor.isActive('strike'), 'Strike')}
        <div className="word-pop-wrap" data-pop>
          <button
            type="button"
            title="Text color"
            aria-label="Text color"
            onClick={() => setPop(pop === 'text' ? null : 'text')}
            className={`word-tb word-color-btn${pop === 'text' ? ' is-active' : ''}`}
          >
            A
            <span className="word-color-bar" style={{ background: textColor || 'currentColor' }} />
          </button>
          {pop === 'text' && (
            <div className="word-pop">
              <div className="word-swatches">
                {TEXT_COLOR_PALETTE.map((c) => (
                  <button
                    key={c}
                    type="button"
                    title={c}
                    aria-label={`Text color ${c}`}
                    onClick={() => { editor.chain().focus().setMark('textColor', { color: c }).run(); setPop(null); }}
                    className={`word-swatch${textColor === c ? ' is-active' : ''}`}
                    style={{ background: c }}
                  />
                ))}
              </div>
              <button
                type="button"
                onClick={() => { editor.chain().focus().unsetMark('textColor').run(); setPop(null); }}
                className="word-pop-clear"
              >
                Remove color
              </button>
            </div>
          )}
        </div>
        <div className="word-pop-wrap" data-pop>
          <button
            type="button"
            title="Highlight color"
            aria-label="Highlight color"
            onClick={() => setPop(pop === 'bg' ? null : 'bg')}
            className={`word-tb word-color-btn${pop === 'bg' ? ' is-active' : ''}`}
          >
            <span className="word-highlight-chip" style={{ background: highlight || '#fef08a' }}>ab</span>
          </button>
          {pop === 'bg' && (
            <div className="word-pop">
              <div className="word-swatches word-swatches-4">
                {HIGHLIGHT_COLOR_PALETTE.map((c) => (
                  <button
                    key={c}
                    type="button"
                    title={c}
                    aria-label={`Highlight color ${c}`}
                    onClick={() => { editor.chain().focus().setMark('highlight', { color: c }).run(); setPop(null); }}
                    className={`word-swatch word-swatch-lg${highlight === c ? ' is-active' : ''}`}
                    style={{ background: c }}
                  />
                ))}
              </div>
              <button
                type="button"
                onClick={() => { editor.chain().focus().unsetMark('highlight').run(); setPop(null); }}
                className="word-pop-clear"
              >
                Remove highlight
              </button>
            </div>
          )}
        </div>
        {btn(<span className="word-strike-t">T</span>, clearFormatting, false, 'Clear formatting')}
        <span className="word-sep" />
        {btn('•≡', () => editor.chain().focus().toggleBulletList().run(), editor.isActive('bulletList'), 'Bullet list')}
        {btn('1≡', () => editor.chain().focus().toggleOrderedList().run(), editor.isActive('orderedList'), 'Ordered list')}
        {btn('❝', () => editor.chain().focus().toggleBlockquote().run(), editor.isActive('blockquote'), 'Quote')}
        <span className="word-sep" />
        {btn(<AlignIcon kind="left" />, () => setAlign('left'), editor.isActive({ textAlign: 'left' }), 'Align left')}
        {btn(<AlignIcon kind="center" />, () => setAlign('center'), editor.isActive({ textAlign: 'center' }), 'Align center')}
        {btn(<AlignIcon kind="right" />, () => setAlign('right'), editor.isActive({ textAlign: 'right' }), 'Align right')}
        {btn(<AlignIcon kind="justify" />, () => setAlign('justify'), editor.isActive({ textAlign: 'justify' }), 'Justify')}
        <span className="word-sep" />
        {btn('🔗 Link', openLinkDialog, editor.isActive('link'), 'Link add/edit/remove (Ctrl+K)')}
        {btn('▦ Table', () => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(), false, 'Insert table')}
        {onImageFile && (
          <label className="word-tb word-upload-btn" title="Insert image (paste from clipboard also works)">
            ▣ Image
            <input
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void insertImage(f);
                e.target.value = '';
              }}
            />
          </label>
        )}
        <div className="word-pop-wrap word-help-wrap" data-help>
          <button
            type="button"
            title="Help and shortcuts"
            aria-label="Help"
            onClick={() => setHelpOpen((v) => !v)}
            className={`word-tb${helpOpen ? ' is-active' : ''}`}
          >
            ?
          </button>
          {helpOpen && (
            <div className="word-pop word-help-card">
              <div className="word-help-title">Useful shortcuts</div>
              <dl className="word-help-list">
                <dt>Ctrl + Z</dt><dd>Undo</dd>
                <dt>Ctrl + Y</dt><dd>Redo</dd>
                <dt>Ctrl + B / I / U</dt><dd>Bold / Italic / Underline</dd>
                <dt>Ctrl + K</dt><dd>Add/edit link</dd>
                <dt>Ctrl + S</dt><dd>Save</dd>
                <dt>Tab</dt><dd>Move to next cell</dd>
                <dt>Shift + Click</dt><dd>Select multiple cells</dd>
                <dt>Paste</dt><dd>Insert image from clipboard</dd>
                <dt>Drag</dt><dd>Resize column width</dd>
                <dt>Esc</dt><dd>Close panel/dialog</dd>
              </dl>
            </div>
          )}
        </div>
      </div>

      <div className="word-canvas">
        <div className="word-paper">
          <h2 className="text-xl font-bold tracking-tight text-gray-900">{titleMm || titleEn || 'Untitled'}</h2>
          {titleEn && titleMm && titleMm !== titleEn ? <div className="mt-0.5 text-sm text-gray-500 word-doc-sub">{titleEn}</div> : null}
          {/* Same typography classes ManualBody uses, so Editor, Preview and Live match. */}
          <EditorContent
            ref={(el) => { if (!el) return; for (const img of el.querySelectorAll("img")) { const src = img.getAttribute("src") ?? ""; if (src.startsWith("/api/attachments/") && !src.includes("?ticket=")) { img.dataset.srcPath = src; img.removeAttribute("src"); } } }}
            editor={editor}
            className="rich-content manual-editor-content mt-4 text-[15px] leading-7 text-gray-800 [&_img]:my-3 [&_figure_img]:my-0 [&_img]:max-w-full [&_img]:rounded-lg [&_img]:ring-1 [&_img]:ring-gray-200 [overflow-wrap:anywhere]"
            style={{ minHeight }}
            onCompositionStart={onCompositionStart}
            onCompositionEnd={onCompositionEnd}
          />
        </div>
      </div>

      {inTable && tableOpen && (
        <div
          className="word-float word-table-panel"
          role="dialog"
          aria-label="Table controls"
          style={{ left: panelPos.left, top: panelPos.top }}
        >
          <div className="word-float-head">
            <span>▦ Table</span>
            <button type="button" aria-label="Close panel" title="Close" onClick={() => setTableClosedAt(selFrom)}>×</button>
          </div>
          <div className="word-float-label">Merge / split cells</div>
          <div className="word-float-grid">
            <button type="button" onClick={() => mergeNeighbor('right')} title="Merge with cell on the right">Merge right</button>
            <button type="button" onClick={() => mergeNeighbor('down')} title="Merge with cell below">Merge below</button>
            <button type="button" onClick={() => editor.chain().focus().mergeCells().run()} title="Merge selected cells">Merge selected</button>
            <button type="button" onClick={() => editor.chain().focus().splitCell().run()} title="Split merged cell">Split</button>
          </div>
          <div className="word-float-label">Rows / columns</div>
          <div className="word-float-grid">
            <button type="button" onClick={() => editor.chain().focus().addRowAfter().run()} title="Add row below">+ Row</button>
            <button type="button" onClick={() => editor.chain().focus().addColumnAfter().run()} title="Add column right">+ Column</button>
            <button type="button" onClick={() => editor.chain().focus().deleteRow().run()} title="Delete current row">- Row</button>
            <button type="button" onClick={() => editor.chain().focus().deleteColumn().run()} title="Delete current column">- Column</button>
          </div>
          <label className="word-float-field">
            <span>Row height (px)</span>
            <div className="word-range-row">
              <button type="button" title="Decrease row height" onClick={() => editor.chain().focus().updateAttributes('tableRow', { height: Math.max(10, (rowHeight ?? 40) - 5) }).run()}>−</button>
              <input
                type="number"
                min={10}
                max={600}
                step={5}
                value={rowHeightDraft}
                placeholder="Auto"
                aria-label="Row height (px)"
                title="Row height in pixels (10-600). Empty = auto."
                onChange={(e) => {
                  setRowHeightDraft(e.target.value);
                  if (e.target.value === '') {
                    editor.chain().focus().updateAttributes('tableRow', { height: null }).run();
                    return;
                  }
                  const v = Number(e.target.value);
                  if (Number.isFinite(v) && v >= 10 && v <= 600) {
                    editor.chain().focus().updateAttributes('tableRow', { height: v }).run();
                  }
                }}
                onBlur={() => setRowHeightDraft(rowHeight != null ? String(rowHeight) : '')}
              />
              <button type="button" title="Increase row height" onClick={() => editor.chain().focus().updateAttributes('tableRow', { height: Math.min(600, (rowHeight ?? 40) + 5) }).run()}>+</button>
              <button type="button" title="Reset row height to auto" onClick={() => editor.chain().focus().updateAttributes('tableRow', { height: null }).run()}>Auto</button>
            </div>
          </label>
          <button
            type="button"
            className="word-float-danger"
            onClick={() => editor.chain().focus().deleteTable().run()}
            title="Delete entire table"
          >
            Delete table
          </button>
          <p className="word-float-tip">Shift+Click or drag to select multiple cells. Drag the column edge to resize width.</p>
        </div>
      )}

      {imgSelected && (
        <div
          className="word-float word-photo"
          role="dialog"
          aria-label="Image controls"
          style={{ left: panelPos.left, top: panelPos.top }}
        >
          <div className="word-float-head">
            <span>🖼 Edit image</span>
            <button
              type="button"
              aria-label="Close panel"
              title="Close"
              onClick={() => editor.chain().focus().setTextSelection(editor.state.selection.to).run()}
            >
              ×
            </button>
          </div>
          <label className="word-float-field">
            <span>Width</span>
            <div className="word-range-row">
              <input
                type="range"
                min={10}
                max={100}
                step={5}
                value={imgWidth ?? 100}
                aria-label="Image width slider"
                title="Image width (%): 10-100, step 5"
                onChange={(e) => editor.commands.updateAttributes('image', { width: Number(e.target.value) })}
              />
              <b>{imgWidth !== null ? `${imgWidth}%` : 'Auto'}</b>
            </div>
          </label>
          <div className="word-float-field">
            <span>Text wrap</span>
            <div className="word-wrap-grid" role="group" aria-label="Image placement">
              {WRAP_OPTIONS.map(([key, label, title]) => (
                <button
                  key={key}
                  type="button"
                  title={title}
                  onClick={() => setImg({ wrap: key })}
                  className={imgWrap === key ? 'is-active' : ''}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <label className="word-float-field">
            <span>Caption (below)</span>
            <input
              type="text"
              key={`${imgAttrs.attachmentId || 'image'}-caption`}
              defaultValue={imgCaption}
              placeholder="Write caption below image..."
              aria-label="Image caption"
              maxLength={300}
              onChange={(e) => { editor.chain().updateAttributes('image', { caption: e.target.value.slice(0, 300) }).run(); } }
            />
          </label>
          <label className="word-float-field">
            <span>Text above image</span>
            <input
              type="text"
              key={`${imgAttrs.attachmentId || 'image'}-top`}
              defaultValue={imgCaptionTop}
              placeholder="Write text above image..."
              aria-label="Text above image"
              maxLength={300}
              onChange={(e) => { editor.chain().updateAttributes('image', { captionTop: e.target.value.slice(0, 300) }).run(); } }
            />
          </label>
          <div className="word-float-actions">
            <button type="button" onClick={() => setImg({ width: null, wrap: 'center' })} title="Reset to original size">Reset</button>
            <button type="button" onClick={() => setImg({ wrap: 'center' })} title="Center image">Center</button>
            <button type="button" className="danger" onClick={() => editor.chain().focus().deleteSelection().run()} title="Delete image">Delete</button>
          </div>
        </div>
      )}

      {linkOpen && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Add link"
          onMouseDown={(e) => { if (e.target === e.currentTarget) { setLinkOpen(false); setLinkError(''); } }}
        >
          <div className="w-full max-w-sm rounded-xl bg-white p-4 shadow-xl" onMouseDown={(e) => e.stopPropagation()}>
            <h3 className="mb-2 text-sm font-semibold text-gray-900">Add link</h3>
            <input
              type="url"
              autoFocus
              value={linkUrl}
              placeholder="https://"
              aria-label="Link URL"
              onChange={(e) => { setLinkUrl(e.target.value); setLinkError(''); }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); applyLink(); }
                else if (e.key === 'Escape') { e.preventDefault(); setLinkOpen(false); setLinkError(''); }
              }}
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
            />
            {linkError && <p className="mt-1 text-xs text-red-600" role="alert">{linkError}</p>}
            <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
              {linkExisting && (
                <button type="button" onClick={removeLink} className="rounded px-2.5 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50">
                  Remove link
                </button>
              )}
              <button type="button" onClick={() => { setLinkOpen(false); setLinkError(''); }} className="rounded border border-gray-300 px-2.5 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50">
                Cancel
              </button>
              <button type="button" onClick={applyLink} className="rounded bg-blue-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-blue-700">
                Add
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function AlignIcon({ kind }: { kind: 'left' | 'center' | 'right' | 'justify' }) {
  const lines = kind === 'left' ? [16, 11, 16, 11]
    : kind === 'center' ? [16, 11, 16, 11]
      : kind === 'right' ? [16, 11, 16, 11]
        : [16, 16, 16, 16];
  return (
    <svg width="16" height="14" viewBox="0 0 16 14" aria-hidden="true" fill="currentColor">
      {lines.map((w, i) => {
        const x = kind === 'left' || kind === 'justify' ? 1
          : kind === 'center' ? (16 - w) / 2 : 16 - w - 1;
        return <rect key={i} x={x} y={1 + i * 3.4} width={w} height="1.7" rx="0.6" />;
      })}
    </svg>
  );
}
