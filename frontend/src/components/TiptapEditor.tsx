import { useCallback, useEffect, useRef } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import { CellSelection, TableMap } from '@tiptap/pm/tables';
import { createExtensions } from '../manual/tiptap-extensions';
import { mintPreviewUrl } from '../util/previewTicket';

interface Props {
  value: any;
  onChange: (json: any, html: string) => void;
  minHeight?: number;
  onImageFile?: (file: File) => Promise<string>;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
}

export function TiptapEditor({ value, onChange, minHeight = 280, onImageFile, onCompositionStart, onCompositionEnd }: Props) {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const editor = useEditor({
    extensions: createExtensions(),
    // Tiptap v3 does not re-render React on selection changes by default.
    // The table/image toolbars depend on the current selection, so enable it.
    shouldRerenderOnTransaction: true,
    content: value || { type: 'doc', content: [{ type: 'paragraph' }] },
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

  if (!editor) return <div className="text-sm text-gray-400">Loading editor…</div>;

  const btn = (label: string, onClick: () => void, active = false, title?: string) => (
    <button
      type="button"
      title={title || label}
      onClick={onClick}
      className={`rounded px-2 py-1 text-xs font-medium ${active ? 'bg-blue-100 text-blue-700' : 'text-gray-700 hover:bg-gray-100'}`}
    >
      {label}
    </button>
  );

  const inTable = editor.isActive('table');
  const imgSelected = editor.isActive('image');
  const imgAttrs = imgSelected ? editor.getAttributes('image') : {};
  const imgWidth = typeof imgAttrs.width === 'number' ? imgAttrs.width : null;
  const imgWrap = imgAttrs.wrap === 'left' || imgAttrs.wrap === 'right' || imgAttrs.wrap === 'center' ? imgAttrs.wrap : 'center';
  const imgCaptionTop = typeof imgAttrs.captionTop === 'string' ? imgAttrs.captionTop : '';
  const imgCaption = typeof imgAttrs.caption === 'string' ? imgAttrs.caption : '';
  const setImg = (patch: Record<string, any>) => {
    editor.chain().focus().updateAttributes('image', patch).run();
  };
  // Select every cell in the current row or column so TableKit's mergeCells
  // can merge it into one cell (rowspan/colspan is computed by the command).
  const mergeLine = (mode: 'row' | 'col') => {
    const { state, view } = editor;
    const { $from } = state.selection;
    for (let d = $from.depth; d > 0; d--) {
      const table = $from.node(d);
      if (table.type.spec.tableRole !== 'table') continue;
      const tableStart = $from.start(d);
      const map = TableMap.get(table);
      const cell = map.findCell($from.pos - tableStart);
      const rect = mode === 'row'
        ? { left: 0, top: cell.top, right: map.width, bottom: cell.top + 1 }
        : { left: cell.left, top: 0, right: cell.left + 1, bottom: map.height };
      const cells = map.cellsInRect(rect);
      if (cells.length < 2) return;
      const sel = CellSelection.create(state.doc, tableStart + cells[0], tableStart + cells[cells.length - 1]);
      view.dispatch(state.tr.setSelection(sel));
      editor.chain().focus().mergeCells().run();
      return;
    }
  };

  return (
    <div className="rounded-lg border border-gray-300">
      <div className="flex flex-wrap items-center gap-1 border-b border-gray-200 bg-gray-50 px-2 py-1.5">
        {btn('B', () => editor.chain().focus().toggleBold().run(), editor.isActive('bold'), 'Bold')}
        {btn('I', () => editor.chain().focus().toggleItalic().run(), editor.isActive('italic'), 'Italic')}
        {btn('U', () => editor.chain().focus().toggleUnderline().run(), editor.isActive('underline'), 'Underline')}
        {btn('S', () => editor.chain().focus().toggleStrike().run(), editor.isActive('strike'), 'Strike')}
        <span className="mx-1 text-gray-300">|</span>
        {btn('H1', () => editor.chain().focus().toggleHeading({ level: 1 }).run(), editor.isActive('heading', { level: 1 }))}
        {btn('H2', () => editor.chain().focus().toggleHeading({ level: 2 }).run(), editor.isActive('heading', { level: 2 }))}
        {btn('H3', () => editor.chain().focus().toggleHeading({ level: 3 }).run(), editor.isActive('heading', { level: 3 }))}
        <span className="mx-1 text-gray-300">|</span>
        {btn('•', () => editor.chain().focus().toggleBulletList().run(), editor.isActive('bulletList'), 'Bullet list')}
        {btn('1.', () => editor.chain().focus().toggleOrderedList().run(), editor.isActive('orderedList'), 'Ordered list')}
        {btn('❝', () => editor.chain().focus().toggleBlockquote().run(), editor.isActive('blockquote'), 'Quote')}
        <span className="mx-1 text-gray-300">|</span>
        {btn('🔗', () => {
          const url = window.prompt('URL');
          if (url) editor.chain().focus().setLink({ href: url }).run();
        }, editor.isActive('link'), 'Link')}
        {btn('⊞', () => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(), false, 'Table')}
        {onImageFile && (
          <label className="cursor-pointer rounded px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-100">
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
              <div className="inline-flex overflow-hidden rounded border border-blue-200 bg-white" role="group" aria-label="Image placement">
                {([['left', '⬅ ဘယ်', 'ပုံကို ဘယ်ဘက်ထားပြီး စာကို ညာဘက်တွင် ရစ်စေမည်'], ['center', '⬌ အလယ်', 'ပုံကို အလယ်တွင် ထားမည် (စာ မရစ်စေပါ)'], ['right', 'ညာ ➡', 'ပုံကို ညာဘက်ထားပြီး စာကို ဘယ်ဘက်တွင် ရစ်စေမည်']] as const).map(([key, label, title]) => (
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
    </div>
  );
}
