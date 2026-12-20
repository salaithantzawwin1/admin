import { useCallback, useEffect, useRef, useState } from 'react';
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
  onImageFile?: (file: File) => Promise<string>;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
}

const SAFE_LINK = /^https?:\/\/[^\s"'<>`]+$/i;

export function TiptapEditor({ value, onChange, minHeight = 280, onImageFile, onCompositionStart, onCompositionEnd }: Props) {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState('');
  const [linkError, setLinkError] = useState('');
  const [linkExisting, setLinkExisting] = useState(false);
  const [pop, setPop] = useState<'text' | 'bg' | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const insertImageRef = useRef<((file: File) => Promise<void>) | null>(null);
  const openLinkRef = useRef<() => void>(() => {});

  const editor = useEditor({
    extensions: createExtensions(),
    // Tiptap v3 does not re-render React on selection changes by default.
    // The table/image toolbars depend on the current selection, so enable it.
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
  useEffect(() => {
    if (!editor) return;
    let cancelled = false;
    const swap = async () => {
      const imgs = Array.from(editor.view.dom.querySelectorAll('img'));
      await Promise.all(imgs.map(async (img) => {
        const src = img.getAttribute('src') || '';
        if (/^\/api\/attachments\/.+\/download$/.test(src)) {
          try {
            const t = await mintPreviewUrl(src);
            if (!cancelled) img.setAttribute('src', t);
          } catch { /* ignore */ }
        }
      }));
    };
    void swap();
    const onUpdate = () => { void swap(); };
    editor.on('update', onUpdate);
    return () => { cancelled = true; editor.off('update', onUpdate); };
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

  if (!editor) return <div className="text-sm text-gray-400">Loading editor…</div>;

  const btn = (label: string, onClick: () => void, active = false, title?: string, disabled = false) => (
    <button
      type="button"
      title={title || label}
      disabled={disabled}
      onClick={onClick}
      className={`rounded px-2 py-1 text-xs font-medium ${active ? 'bg-blue-100 text-blue-700' : 'text-gray-700 hover:bg-gray-100'} disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent`}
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
      setLinkError('http:// သို့မဟုတ် https:// ဖြင့်စသော လိပ်စာ ထည့်ပါ။');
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

  const inTable = editor.isActive('table');
  const imgSelected = editor.isActive('image');
  const imgAttrs = imgSelected ? editor.getAttributes('image') : {};
  const imgWidth = typeof imgAttrs.width === 'number' ? imgAttrs.width : null;
  const imgWrap = imgAttrs.wrap === 'left' || imgAttrs.wrap === 'right' || imgAttrs.wrap === 'none' ? imgAttrs.wrap : 'center';
  const imgCaptionTop = typeof imgAttrs.captionTop === 'string' ? imgAttrs.captionTop : '';
  const imgCaption = typeof imgAttrs.caption === 'string' ? imgAttrs.caption : '';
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

  return (
    <div className="rounded-lg border border-gray-300">
      <div className="relative flex flex-wrap items-center gap-1 border-b border-gray-200 bg-gray-50 px-2 py-1.5">
        {btn('↶', () => editor.chain().focus().undo().run(), false, 'နောက်ပြန် (Ctrl+Z)', !editor.can().undo())}
        {btn('↷', () => editor.chain().focus().redo().run(), false, 'ရှေ့ပြန် (Ctrl+Y)', !editor.can().redo())}
        <span className="mx-1 text-gray-300">|</span>
        <select
          aria-label="စာလုံးအရွယ်အစား"
          title="စာလုံးအရွယ်အစား"
          value={fontSize}
          onChange={(e) => {
            const size = e.target.value;
            if (size) editor.chain().focus().setMark('fontSize', { size }).run();
            else editor.chain().focus().unsetMark('fontSize').run();
          }}
          className="h-7 rounded border border-gray-300 bg-white px-1 text-xs"
        >
          <option value="">အရွယ်</option>
          {FONT_SIZE_OPTIONS.map((size) => (
            <option key={size} value={size}>{parseInt(size, 10)}</option>
          ))}
        </select>
        {btn('B', () => editor.chain().focus().toggleBold().run(), editor.isActive('bold'), 'Bold')}
        {btn('I', () => editor.chain().focus().toggleItalic().run(), editor.isActive('italic'), 'Italic')}
        {btn('U', () => editor.chain().focus().toggleUnderline().run(), editor.isActive('underline'), 'Underline')}
        {btn('S', () => editor.chain().focus().toggleStrike().run(), editor.isActive('strike'), 'Strike')}
        <div className="relative" data-pop>
          <button
            type="button"
            title="စာလုံးအရောင်"
            aria-label="စာလုံးအရောင်"
            onClick={() => setPop(pop === 'text' ? null : 'text')}
            className={`relative h-7 rounded px-2 pb-1 text-xs font-semibold ${pop === 'text' ? 'bg-blue-100 text-blue-700' : 'text-gray-700 hover:bg-gray-100'}`}
          >
            A
            <span className="absolute bottom-0.5 left-1.5 right-1.5 h-[3px] rounded" style={{ background: textColor || '#1f2937' }} />
          </button>
          {pop === 'text' && (
            <div className="absolute left-0 top-full z-50 mt-1 w-44 rounded-lg border border-gray-200 bg-white p-2 shadow-lg">
              <div className="grid grid-cols-7 gap-1">
                {TEXT_COLOR_PALETTE.map((c) => (
                  <button
                    key={c}
                    type="button"
                    title={c}
                    aria-label={`စာလုံးအရောင် ${c}`}
                    onClick={() => { editor.chain().focus().setMark('textColor', { color: c }).run(); setPop(null); }}
                    className={`h-5 w-5 rounded border ${textColor === c ? 'border-blue-600 ring-2 ring-blue-200' : 'border-gray-300'}`}
                    style={{ background: c }}
                  />
                ))}
              </div>
              <button
                type="button"
                onClick={() => { editor.chain().focus().unsetMark('textColor').run(); setPop(null); }}
                className="mt-1.5 w-full rounded px-2 py-1 text-left text-xs text-gray-600 hover:bg-gray-100"
              >
                အရောင်ဖယ်ရန်
              </button>
            </div>
          )}
        </div>
        <div className="relative" data-pop>
          <button
            type="button"
            title="Highlight အရောင်"
            aria-label="Highlight အရောင်"
            onClick={() => setPop(pop === 'bg' ? null : 'bg')}
            className={`relative h-7 rounded px-2 pb-1 text-xs font-semibold ${pop === 'bg' ? 'bg-blue-100 text-blue-700' : 'text-gray-700 hover:bg-gray-100'}`}
          >
            <span className="rounded px-0.5" style={{ background: highlight || '#fef08a' }}>ab</span>
            <span className="absolute bottom-0.5 left-1.5 right-1.5 h-[3px] rounded" style={{ background: highlight || '#fef08a' }} />
          </button>
          {pop === 'bg' && (
            <div className="absolute left-0 top-full z-50 mt-1 w-44 rounded-lg border border-gray-200 bg-white p-2 shadow-lg">
              <div className="grid grid-cols-4 gap-1">
                {HIGHLIGHT_COLOR_PALETTE.map((c) => (
                  <button
                    key={c}
                    type="button"
                    title={c}
                    aria-label={`Highlight အရောင် ${c}`}
                    onClick={() => { editor.chain().focus().setMark('highlight', { color: c }).run(); setPop(null); }}
                    className={`h-6 w-6 rounded border ${highlight === c ? 'border-blue-600 ring-2 ring-blue-200' : 'border-gray-300'}`}
                    style={{ background: c }}
                  />
                ))}
              </div>
              <button
                type="button"
                onClick={() => { editor.chain().focus().unsetMark('highlight').run(); setPop(null); }}
                className="mt-1.5 w-full rounded px-2 py-1 text-left text-xs text-gray-600 hover:bg-gray-100"
              >
                Highlight ဖယ်ရန်
              </button>
            </div>
          )}
        </div>
        <span className="mx-1 text-gray-300">|</span>
        {btn('H1', () => editor.chain().focus().toggleHeading({ level: 1 }).run(), editor.isActive('heading', { level: 1 }))}
        {btn('H2', () => editor.chain().focus().toggleHeading({ level: 2 }).run(), editor.isActive('heading', { level: 2 }))}
        {btn('H3', () => editor.chain().focus().toggleHeading({ level: 3 }).run(), editor.isActive('heading', { level: 3 }))}
        <span className="mx-1 text-gray-300">|</span>
        {btn('•', () => editor.chain().focus().toggleBulletList().run(), editor.isActive('bulletList'), 'Bullet list')}
        {btn('1.', () => editor.chain().focus().toggleOrderedList().run(), editor.isActive('orderedList'), 'Ordered list')}
        {btn('❝', () => editor.chain().focus().toggleBlockquote().run(), editor.isActive('blockquote'), 'Quote')}
        <span className="mx-1 text-gray-300">|</span>
        {btn('Left', () => setAlign('left'), editor.isActive({ textAlign: 'left' }), 'ဘယ်ညှိ')}
        {btn('Center', () => setAlign('center'), editor.isActive({ textAlign: 'center' }), 'အလယ်ညှိ')}
        {btn('Right', () => setAlign('right'), editor.isActive({ textAlign: 'right' }), 'ညာညှိ')}
        {btn('Justify', () => setAlign('justify'), editor.isActive({ textAlign: 'justify' }), 'နှစ်ဖက်ညှိ')}
        {btn('Clear', clearFormatting, false, 'Format ရှင်းရန် (စာလုံးအသွင်း/စာပိုဒ်ပုံစံ ဖယ်ရန်)')}
        <span className="mx-1 text-gray-300">|</span>
        {btn('🔗', openLinkDialog, editor.isActive('link'), 'Link ထည့် / ပြင် / ဖယ်ရန် (Ctrl+K)')}
        {btn('⊞', () => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(), false, 'Table')}
        {onImageFile && (
          <label className="cursor-pointer rounded px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-100" title="ပုံထည့်ရန် (Clipboard မှ Paste လည်း ရသည်)">
            🖼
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
        <div className="relative ml-auto" data-help>
          <button
            type="button"
            title="အကူအညီနှင့် Shortcut"
            aria-label="အကူအညီ"
            onClick={() => setHelpOpen((v) => !v)}
            className={`h-7 w-7 rounded text-xs font-semibold ${helpOpen ? 'bg-blue-100 text-blue-700' : 'text-gray-600 hover:bg-gray-100'}`}
          >
            ?
          </button>
          {helpOpen && (
            <div className="absolute right-0 top-full z-50 mt-1 w-72 rounded-lg border border-gray-200 bg-white p-3 text-xs shadow-lg">
              <div className="mb-1.5 font-semibold text-gray-800">အသုံးဝင်သော Shortcut များ</div>
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-gray-700">
                <dt className="font-semibold">Ctrl + Z</dt><dd>နောက်ပြန်</dd>
                <dt className="font-semibold">Ctrl + Y</dt><dd>ရှေ့ပြန်</dd>
                <dt className="font-semibold">Ctrl + B / I / U</dt><dd>Bold / Italic / Underline</dd>
                <dt className="font-semibold">Ctrl + K</dt><dd>Link ထည့် / ပြင်</dd>
                <dt className="font-semibold">Ctrl + S</dt><dd>သိမ်းမည်</dd>
                <dt className="font-semibold">Tab</dt><dd>ဇယား နောက် Cell သို့ ကူးမည်</dd>
                <dt className="font-semibold">Paste</dt><dd>Clipboard မှ ပုံ တိုက်ရိုက်ထည့်မည်</dd>
                <dt className="font-semibold">မျဉ်းဆွဲ</dt><dd>ဇယား column အကျယ် / row အမြင့် ပြောင်းမည်</dd>
                <dt className="font-semibold">Esc</dt><dd>Link dialog ပိတ်မည်</dd>
              </dl>
            </div>
          )}
        </div>
      </div>

      {inTable && (
        <div className="flex flex-wrap items-center gap-1 border-b border-amber-100 bg-amber-50 px-2 py-1.5" aria-label="Table controls">
          <span className="mr-1 text-[11px] font-semibold text-amber-900">Table</span>
          {btn('+ Row ↑', () => editor.chain().focus().addRowBefore().run(), false, 'Add row above')}
          {btn('+ Row ↓', () => editor.chain().focus().addRowAfter().run(), false, 'Add row below')}
          {btn('+ Col ←', () => editor.chain().focus().addColumnBefore().run(), false, 'Add column left')}
          {btn('+ Col →', () => editor.chain().focus().addColumnAfter().run(), false, 'Add column right')}
          {btn('− Row', () => editor.chain().focus().deleteRow().run(), false, 'Delete row')}
          {btn('− Col', () => editor.chain().focus().deleteColumn().run(), false, 'Delete column')}
          {btn('Merge', () => editor.chain().focus().mergeCells().run(), false, 'Merge cells selected by drag or Shift+click')}
          {btn('Merge row', () => mergeLine('row'), false, 'Merge all cells in this row')}
          {btn('Merge col', () => mergeLine('col'), false, 'Merge all cells in this column')}
          {btn('Split', () => editor.chain().focus().splitCell().run(), false, 'Split merged cell')}
          {btn('Delete table', () => editor.chain().focus().deleteTable().run(), false, 'Delete table')}
        </div>
      )}

      {imgSelected && (
        <div className="border-b border-blue-100 bg-blue-50 px-2 py-2 text-xs text-gray-700" aria-label="Image controls">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="font-semibold text-blue-800">🖼 Photo Adjust</span>
            <label className="flex items-center gap-1.5">
              <span className="text-gray-600">Size</span>
              <input
                type="range"
                min={10}
                max={100}
                step={5}
                value={imgWidth ?? 100}
                aria-label="Image width slider"
                title="ပုံ အကျယ် (%): 10–100, step 5"
                className="w-24 accent-blue-600"
                onChange={(e) => setImg({ width: Number(e.target.value) })}
              />
              <span className="w-10 text-right tabular-nums">{imgWidth !== null ? `${imgWidth}%` : 'Auto'}</span>
            </label>
            {btn('Auto', () => setImg({ width: null }), imgWidth === null, 'Original size')}
            <div className="inline-flex items-center gap-1">
              <span className="text-gray-600">Text wrap</span>
              <div className="inline-flex flex-wrap overflow-hidden rounded border border-blue-200 bg-white" role="group" aria-label="Image placement">
                {([['left', '⬅ ဘယ်', 'ပုံကို ဘယ်ဘက်ထားပြီး စာကို ညာဘက်တွင် ရစ်စေမည်'], ['center', '⬌ အလယ်', 'ပုံကို အလယ်တွင် ထားမည် (စာ မရစ်စေပါ)'], ['right', 'ညာ ➡', 'ပုံကို ညာဘက်ထားပြီး စာကို ဘယ်ဘက်တွင် ရစ်စေမည်'], ['none', 'တစ်တန်း', 'ပုံကို သီးခြားတစ်တန်းထားမည် (ဘယ်ဘက်ကပ်၊ စာ မရစ်စေပါ)']] as const).map(([key, label, title]) => (
                  <button
                    key={key}
                    type="button"
                    title={title}
                    onClick={() => setImg({ wrap: key })}
                    className={`px-2 py-1 text-xs ${imgWrap === key ? 'bg-blue-600 text-white' : 'text-gray-700 hover:bg-blue-50'}`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            {btn('ပုံဖျက်', () => editor.chain().focus().deleteSelection().run(), false, 'ပုံကို ဖျက်ရန်')}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <input
              type="text"
              key={`${imgAttrs.attachmentId || 'image'}-top`}
              defaultValue={imgCaptionTop}
              placeholder="ပုံအပေါ် စာ (Text above)"
              aria-label="Text above image"
              maxLength={300}
              className="min-w-[150px] flex-1 rounded border border-gray-300 bg-white px-2 py-1 text-xs"
              onChange={(e) => editor.commands.updateAttributes('image', { captionTop: e.target.value.slice(0, 300) })}
              onMouseDown={(e) => e.stopPropagation()}
            />
            <input
              type="text"
              key={`${imgAttrs.attachmentId || 'image'}-caption`}
              defaultValue={imgCaption}
              placeholder="ပုံအောက် စာ (Caption below)"
              aria-label="Image caption"
              maxLength={300}
              className="min-w-[150px] flex-1 rounded border border-gray-300 bg-white px-2 py-1 text-xs"
              onChange={(e) => editor.commands.updateAttributes('image', { caption: e.target.value.slice(0, 300) })}
              onMouseDown={(e) => e.stopPropagation()}
            />
          </div>
        </div>
      )}

      <EditorContent
        editor={editor}
        className="rich-content manual-editor-content prose max-w-none px-3 py-2"
        style={{ minHeight }}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd}
      />

      {linkOpen && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Link ထည့်ရန်"
          onMouseDown={(e) => { if (e.target === e.currentTarget) { setLinkOpen(false); setLinkError(''); } }}
        >
          <div className="w-full max-w-sm rounded-xl bg-white p-4 shadow-xl" onMouseDown={(e) => e.stopPropagation()}>
            <h3 className="mb-2 text-sm font-semibold text-gray-900">Link ထည့်ရန်</h3>
            <input
              type="url"
              autoFocus
              value={linkUrl}
              placeholder="https://"
              aria-label="Link လိပ်စာ"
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
                  Link ဖယ်ရန်
                </button>
              )}
              <button type="button" onClick={() => { setLinkOpen(false); setLinkError(''); }} className="rounded border border-gray-300 px-2.5 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50">
                မလုပ်တော့ပါ
              </button>
              <button type="button" onClick={applyLink} className="rounded bg-blue-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-blue-700">
                ထည့်မည်
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
