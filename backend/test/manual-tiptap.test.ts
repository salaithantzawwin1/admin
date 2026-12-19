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

  await throwsAsync(() => validateBodyJson({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] }] }] }, SECTION_ID, prisma), 'bad link href rejected');
  await throwsAsync(() => validateBodyJson({ type: 'doc', content: [{ type: 'image', attrs: { attachmentId: '33333333-3333-3333-3333-333333333333' } }] }, SECTION_ID, prisma), 'foreign image rejected');

  const imgDoc = await validateBodyJson({ type: 'doc', content: [{ type: 'image', attrs: { attachmentId: ATT_ID, alt: 'a' } }] }, SECTION_ID, prisma);
  check(imgDoc.content[0].attrs.attachmentId === ATT_ID, 'owned image passes');

  await throwsAsync(() => validateBodyJson({ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }, SECTION_ID, prisma), 'non-doc root rejected');

  console.log('\nHTML generation round trip');
  const html = generateHTML(valid, createExtensions());
  check(typeof html === 'string' && html.includes('hi'), 'generateHTML produces html');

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

  console.log(`\n${checks} passed, ${failures.length} failed`);
  if (failures.length) { console.error('FAILURES:'); failures.forEach((f) => console.error('  - ' + f)); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
