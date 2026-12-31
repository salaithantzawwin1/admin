/**
 * User Manual Tiptap migration — security, validation, conflict, migration.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/manual-tiptap.test.ts
 */
const assert = require('assert');

let checks = 0;
const failures: string[] = [];
function check(cond: unknown, label: string) {
  if (cond) { checks++; console.log(`  ✓ ${label}`); }
  else { failures.push(label); console.error(`  ✗ ${label}`); }
}
async function throwsAsync(fn: () => Promise<any>, label: string) {
  let ok = false;
  try { await fn(); } catch (e) { ok = true; }
  if (ok) { checks++; console.log(`  ✓ ${label}`); }
  else { failures.push(label); console.error(`  ✗ ${label}`); }
}

const SECTION_ID = '11111111-1111-1111-1111-111111111111';
const ATT_ID = '22222222-2222-2222-2222-222222222222';

const prisma: any = {
  attachment: {
    findUnique: async ({ where }: any) => {
      if (where.id === ATT_ID) return { manualSectionId: SECTION_ID };
      return null;
    },
  },
};

(async () => {
  const { validateBodyJson } = require('../src/manual/tiptap-validation');
  const { generateHTML } = require('@tiptap/html/server');
  const { createExtensions } = require('../src/manual/tiptap-extensions');

  console.log('Security / validation (validateBodyJson)');

  const valid = await validateBodyJson({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }] }, SECTION_ID, prisma);
  check(valid.type === 'doc', 'valid doc passes');

  await throwsAsync(() => validateBodyJson({ type: 'doc', content: [{ type: 'script' }] }, SECTION_ID, prisma), 'unknown node type rejected');
  await throwsAsync(() => validateBodyJson({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'evil' }] }] }] }, SECTION_ID, prisma), 'unknown mark type rejected');

  let textStyleStatus = 0;
  try {
    await validateBodyJson({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'textStyle', attrs: { color: '#ff0000' } }] }] }] }, SECTION_ID, prisma);
  } catch (e: any) {
    textStyleStatus = typeof e?.getStatus === 'function' ? e.getStatus() : (e?.status ?? 0);
  }
  check(textStyleStatus === 400, 'textStyle mark rejected with 400');

  const stripped = await validateBodyJson({ type: 'doc', content: [{ type: 'heading', attrs: { level: 2, evil: 'x' }, content: [{ type: 'text', text: 'h' }] }] }, SECTION_ID, prisma);
  check(!stripped.content[0].attrs || stripped.content[0].attrs.evil === undefined, 'unknown attr stripped');

  const aligned = await validateBodyJson({ type: 'doc', content: [{ type: 'paragraph', attrs: { textAlign: 'center' }, content: [{ type: 'text', text: 'a' }] }] }, SECTION_ID, prisma);
  check(aligned.content[0].attrs && aligned.content[0].attrs.textAlign === 'center', 'paragraph textAlign passes validation');
  const badAlign = await validateBodyJson({ type: 'doc', content: [{ type: 'paragraph', attrs: { textAlign: 'url(javascript:1)' }, content: [{ type: 'text', text: 'a' }] }] }, SECTION_ID, prisma);
  check(!badAlign.content[0].attrs || badAlign.content[0].attrs.textAlign === undefined, 'bad textAlign value stripped');
  const alignedHtml = generateHTML(aligned, createExtensions());
  check(/text-align:\s*center/.test(alignedHtml), 'textAlign renders as inline style');

  const styled = await validateBodyJson({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [
    { type: 'fontSize', attrs: { size: '20px' } },
    { type: 'textColor', attrs: { color: '#dc2626' } },
    { type: 'highlight', attrs: { color: '#fef08a' } },
  ] }] }] }, SECTION_ID, prisma);
  check(styled.content[0].content[0].marks.length === 3, 'fontSize, textColor and highlight marks pass validation');
  const badMarks = await validateBodyJson({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [
    { type: 'fontSize', attrs: { size: '99px' } },
    { type: 'textColor', attrs: { color: '#123456' } },
    { type: 'highlight', attrs: { color: '#123456' } },
  ] }] }] }, SECTION_ID, prisma);
  check(!badMarks.content[0].content[0].marks, 'off-list style marks are dropped');
  const styledHtml = generateHTML(styled, createExtensions());
  check(styledHtml.includes('font-size: 20px') && styledHtml.includes('color: #dc2626') && styledHtml.includes('background-color: #fef08a'), 'style marks render as inline spans');

  const row = await validateBodyJson({ type: 'doc', content: [{ type: 'table', content: [{ type: 'tableRow', attrs: { height: 120 }, content: [{ type: 'tableCell', content: [{ type: 'paragraph' }] }] }] }] }, SECTION_ID, prisma);
  check(row.content[0].content[0].attrs.height === 120, 'table row height passes validation');
  const badRow = await validateBodyJson({ type: 'doc', content: [{ type: 'table', content: [{ type: 'tableRow', attrs: { height: 5000 }, content: [{ type: 'tableCell', content: [{ type: 'paragraph' }] }] }] }] }, SECTION_ID, prisma);
  check(!badRow.content[0].content[0].attrs || badRow.content[0].content[0].attrs.height === undefined, 'out-of-range row height stripped');
  const noneDoc = await validateBodyJson({ type: 'doc', content: [{ type: 'image', attrs: { attachmentId: ATT_ID, alt: 'a', wrap: 'none' } }] }, SECTION_ID, prisma);
  check(noneDoc.content[0].attrs.wrap === 'none', 'image wrap none passes validation');

  await throwsAsync(() => validateBodyJson({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] }] }] }, SECTION_ID, prisma), 'bad link href rejected');
  await throwsAsync(() => validateBodyJson({ type: 'doc', content: [{ type: 'image', attrs: { attachmentId: '33333333-3333-3333-3333-333333333333' } }] }, SECTION_ID, prisma), 'foreign image rejected');

  const imgDoc = await validateBodyJson({ type: 'doc', content: [{ type: 'image', attrs: { attachmentId: ATT_ID, alt: 'a' } }] }, SECTION_ID, prisma);
  check(imgDoc.content[0].attrs.attachmentId === ATT_ID, 'owned image passes');

  const layoutDoc = await validateBodyJson({ type: 'doc', content: [{ type: 'image', attrs: { attachmentId: ATT_ID, alt: 'a', width: 50, height: 160, wrap: 'left', caption: 'below', captionTop: 'above' } }] }, SECTION_ID, prisma);
  check(layoutDoc.content[0].attrs.captionTop === 'above' && layoutDoc.content[0].attrs.caption === 'below', 'image text above/below passes validation');
  const fracDoc = await validateBodyJson({ type: 'doc', content: [{ type: 'image', attrs: { attachmentId: ATT_ID, width: 33, height: 160 } }] }, SECTION_ID, prisma);
  check(fracDoc.content[0].attrs.width === 33 && fracDoc.content[0].attrs.height === 160, '1% step width and height pass validation');
  const fracHtml = generateHTML(fracDoc, createExtensions());
  check(fracHtml.includes('width: 33%') && fracHtml.includes('height: 160px') && fracHtml.includes('object-fit: cover'), '33% width and height render');
  await throwsAsync(() => validateBodyJson({ type: 'doc', content: [{ type: 'image', attrs: { attachmentId: ATT_ID, width: 33.5 } }] }, SECTION_ID, prisma), 'fractional image width rejected');
  await throwsAsync(() => validateBodyJson({ type: 'doc', content: [{ type: 'image', attrs: { attachmentId: ATT_ID, width: 9 } }] }, SECTION_ID, prisma), 'out-of-range image width rejected');
  await throwsAsync(() => validateBodyJson({ type: 'doc', content: [{ type: 'image', attrs: { attachmentId: ATT_ID, height: 20 } }] }, SECTION_ID, prisma), 'out-of-range image height rejected');
  await throwsAsync(() => validateBodyJson({ type: 'doc', content: [{ type: 'image', attrs: { attachmentId: ATT_ID, wrap: 'sideways' } }] }, SECTION_ID, prisma), 'bad image wrap rejected');

  await throwsAsync(() => validateBodyJson({ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }, SECTION_ID, prisma), 'non-doc root rejected');

  console.log('\nHTML generation round trip');
  const html = generateHTML(valid, createExtensions());
  check(typeof html === 'string' && html.includes('hi'), 'generateHTML produces html');
  const layoutHtml = generateHTML(layoutDoc, createExtensions());
  check(layoutHtml.includes('float: left') && layoutHtml.includes('width: 50%') && layoutHtml.includes('height: 160px'), 'image wrap, width and height render');
  check(layoutHtml.includes('<div>above</div>'), 'image text above renders');
  check(layoutHtml.includes('<figcaption>below</figcaption>'), 'image caption below renders');

  console.log('Validation allow-list vs schema');
  const { ALLOWED_NODES, ALLOWED_MARKS } = require('../src/manual/tiptap-validation');
  const { getSchema } = require('@tiptap/core');
  const schema = getSchema(createExtensions());
  const missingNodes = [...ALLOWED_NODES].filter((t: string) => !schema.nodes[t]);
  const missingMarks = [...ALLOWED_MARKS].filter((t: string) => !schema.marks[t]);
  check(missingNodes.length === 0, 'every allowed node exists in schema' + (missingNodes.length ? ': ' + missingNodes.join(', ') : ''));
  check(missingMarks.length === 0, 'every allowed mark exists in schema' + (missingMarks.length ? ': ' + missingMarks.join(', ') : ''));

  const attrAllow = require('../src/manual/tiptap-validation').NODE_ATTRS;
  const extraSchemaAttrs: string[] = [];
  const missingSchemaAttrs: string[] = [];
  for (const kind of ['nodes', 'marks']) {
    const entries: any[] = Object.entries((schema as any)[kind]);
    for (const [name, t] of entries) {
      const schemaAttrs: string[] = Object.keys((t as any).spec.attrs || {});
      const allowed: string[] = attrAllow[name] ? Array.from(attrAllow[name] as Set<string>) : [];
      for (const a of schemaAttrs) if (!allowed.includes(a)) extraSchemaAttrs.push(name + '.' + a);
      for (const a of allowed) if (!schemaAttrs.includes(a)) missingSchemaAttrs.push(name + '.' + a);
    }
  }
  check(extraSchemaAttrs.length === 0, 'every schema node/mark attr is in the allow-list' + (extraSchemaAttrs.length ? ': ' + extraSchemaAttrs.join(', ') : ''));
  check(missingSchemaAttrs.length === 0, 'every allow-list attr exists in schema' + (missingSchemaAttrs.length ? ': ' + missingSchemaAttrs.join(', ') : ''));

  console.log('\nConflict (optimistic lock)');
  let updateManyCalls = 0;
  const conflictPrisma: any = {
    manualSection: {
      findUnique: async () => ({ id: 's1', slug: 'intro', lockVersion: 5, bodyHtml: '<p>x</p>', bodyJson: null, titleEn: 'T', titleMm: null, status: 'DRAFT', updatedById: null, updatedByName: null, updatedAt: new Date() }),
      updateMany: async () => { updateManyCalls++; return { count: 0 }; },
      update: async () => ({}),
    },
    manualVersion: { create: async () => ({}) },
    attachment: { findMany: async () => [] },
  };
  const { ManualService } = require('../src/manual/manual.service');
  const svc = new ManualService(conflictPrisma, { log: async () => {} }, { /* attachments */ } as any);
  let conflictThrown = false;
  try {
    await svc.update('intro', { bodyJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'y' }] }] }, expectedLockVersion: 3 }, { userId: 'u1', username: 'admin' });
  } catch (e: any) {
    if (e?.status === 409 || e?.response?.statusCode === 409 || (e?.message || '').includes('Conflict') || (e?.message || '').includes('409')) conflictThrown = true;
    // HttpException stores status in getStatus
    if (typeof e?.getStatus === 'function' && e.getStatus() === 409) conflictThrown = true;
  }
  check(conflictThrown, 'lockVersion mismatch throws 409');
  check(updateManyCalls === 1, 'updateMany called once');

  console.log('\nAutosave policy + restore strict validation');
  const rows: any = {
    intro: { id: 's1', slug: 'intro', titleEn: 'T', titleMm: null, bodyHtml: '<p>x</p>', bodyJson: null, lockVersion: 1, status: 'DRAFT', updatedById: null, updatedByName: null, updatedAt: new Date() },
  };
  let versionCreateCount = 0;
  let lastSnapshotAt: Date | null = null;
  let restoreVersionRow: any = null;
  const auditEntries: any[] = [];
  const autoPrisma: any = {
    manualSection: {
      findUnique: async ({ where }: any) => (where.slug ? (rows[where.slug] ?? null) : null),
      updateMany: async ({ where, data }: any) => {
        const r = rows[where.slug];
        if (!r || r.lockVersion !== where.lockVersion) return { count: 0 };
        if (data.status !== undefined) r.status = data.status;
        if (data.titleEn !== undefined) r.titleEn = data.titleEn;
        if (data.bodyJson !== undefined) { r.bodyJson = data.bodyJson; r.bodyHtml = '<p>y</p>'; }
        r.lockVersion += 1;
        return { count: 1 };
      },
      update: async ({ where, data }: any) => ({ ...rows[where.slug], ...data }),
    },
    manualVersion: {
      create: async ({ data }: any) => { versionCreateCount++; return { ...data }; },
      findMany: async () => [],
      deleteMany: async () => ({ count: 0 }),
      findFirst: async ({ where }: any) => {
        if (where.id) return restoreVersionRow;
        return lastSnapshotAt ? { createdAt: lastSnapshotAt } : null;
      },
    },
    attachment: { findUnique: async () => null, findMany: async () => [] },
    auditLog: { findFirst: async () => null },
  };
  const autoSvc = new ManualService(autoPrisma, { log: async (e: any) => { auditEntries.push(e); return {}; } }, {} as any);
  const autoBody = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'auto' }] }] };

  rows.intro.status = 'PUBLISHED';
  let pubAutosaveStatus = 0;
  try {
    await autoSvc.update('intro', { bodyJson: autoBody, expectedLockVersion: 1, autosave: true }, { userId: 'u1', username: 'admin' });
  } catch (e: any) {
    pubAutosaveStatus = typeof e?.getStatus === 'function' ? e.getStatus() : (e?.status ?? 0);
  }
  check(pubAutosaveStatus === 400, 'autosave on a PUBLISHED page is rejected with 400');

  rows.intro.status = 'DRAFT';
  lastSnapshotAt = new Date();
  const autoRes = await autoSvc.update('intro', { bodyJson: autoBody, expectedLockVersion: 1, status: 'PUBLISHED', autosave: true }, { userId: 'u1', username: 'admin' });
  check(autoRes.lockVersion === 2, 'autosave increments lockVersion');
  check(rows.intro.status === 'DRAFT', 'autosave never changes status / never publishes');
  check(versionCreateCount === 0, 'recent snapshot: autosave skips version snapshot');
  check(auditEntries.some((e) => e.action === 'MANUAL_SECTION_AUTOSAVED'), 'autosave writes the session audit action');

  await autoSvc.update('intro', { bodyJson: autoBody, expectedLockVersion: 2 }, { userId: 'u1', username: 'admin' });
  check(versionCreateCount === 1, 'explicit save always snapshots the previous version');

  restoreVersionRow = {
    id: 'v1', sectionId: 's1', titleEn: 'T', titleMm: null, status: 'DRAFT', bodyHtml: '<p>old</p>',
    bodyJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'textStyle', attrs: { color: '#f00' } }] }] }] },
  };
  let restoreBadStatus = 0;
  try {
    await autoSvc.restoreVersion('intro', 'v1', { userId: 'u1', username: 'admin' });
  } catch (e: any) {
    restoreBadStatus = typeof e?.getStatus === 'function' ? e.getStatus() : (e?.status ?? 0);
  }
  check(restoreBadStatus === 400, 'restore rejects a version with invalid bodyJson (textStyle) with 400');

  console.log(`\n${checks} passed, ${failures.length} failed`);
  if (failures.length) { console.error('FAILURES:'); failures.forEach((f) => console.error('  - ' + f)); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
