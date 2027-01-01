# Word Editor v2 -> AMS Tiptap Rewrite Plan

Date: 2026-12-20
Status: Plan only. No code changes yet.

## 1. Goal

Rewrite the standalone `word-editor-v2.html` editor functions as AMS Tiptap editor features.
Keep AMS architecture: Tiptap JSON is source of truth, sanitized HTML is cache, backend validates.

## 2. Scope

Include:
- Image size slider (10-100%), Auto, text wrap left/center/right/none.
- Text above image and caption below image.
- Table insert, add/remove row and column, merge, merge row, merge col, split, resize.
- Link dialog, preview mode, save/load draft.

Exclude for first version:
- Full standalone UI clone.
- localStorage-only save.
- Untrusted HTML loading.

## 3. Mapping from word-editor-v2 to AMS

| Source function | AMS target |
|---|---|
| insertImageFile, syncBlockWidth, adjustSize | Tiptap Image extension attrs: width, wrap, captionTop, caption |
| setWrap, updateWrapButtons | Toolbar wrap buttons + node attrs |
| updateCaption, captionInput | Caption field in Photo Adjust panel |
| insertTable, focusCell, selectCell | Tiptap Table + CellSelection |
| mergeCells, mergeRight, mergeDown, splitCell | Table commands + toolbar buttons |
| addRowBelow, addColRight, deleteRow, deleteCol | Table commands + toolbar buttons |
| detectEdge, startResize | Table column/row resize or manual width controls |
| insertLink dialog | Link toolbar dialog |
| togglePreview | Editor/Preview tabs |
| saveContent, loadContent | AMS backend save and draft restore |

## 4. Phases

### Phase A - Image parity
- Add `captionTop` to Image extension.
- Render captionTop above image in editor and reader.
- Keep width and wrap behavior.
- Update sanitizer allow-list and validation.

### Phase B - Table parity
- Keep existing merge row/col/split commands.
- Add resize behavior or fixed width controls.
- Prevent nested tables in validation.
- Add Myanmar Unicode tests.

### Phase C - UI parity
- Move floating panels into React components.
- Keep Photo Adjust and Table controls panels.
- Add link dialog and preview mode.

### Phase D - Persistence parity
- Save through AMS API only.
- Restore draft from backend.
- Remove localStorage-only behavior.

### Phase E - Tests
- Unit tests for extensions and commands.
- Sanitizer tests.
- Reader render tests.
- Manual browser test on Testing build only.

## 5. Risks

- Tiptap and standalone DOM code use different selection models.
- Table resize with colgroup must survive sanitizer.
- Image width classes must be whitelisted.
- Myanmar text must round-trip through JSON and HTML.

## 6. Acceptance criteria

- Photo Adjust works with size, Auto, wrap, top text, caption.
- Table controls work for merge, merge row, merge col, split.
- Reader shows the same layout.
- Backend validation and tests pass.
- No Production or database changes during testing.
