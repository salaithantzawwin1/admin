/**
 * §11 acceptance — "comparison can reference the attachment":
 * the vendor decision (QuotationComparison) may reference ONE real paper
 * (supportingAttachmentId). The referenced file must belong to the
 * recommended quotation, or to the RFQ itself. A paper from another
 * quotation, another RFQ, or an unknown id is refused — never silently
 * dropped. The free-text supportingDocument stays as an optional note.
 *
 * REAL ProcurementService.createComparison / findComparison / byRfq with a
 * spy Prisma.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/rfq-decision-paper.test.ts
 */
const assert = require('assert');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
    });
}

const { ProcurementService } = require('../src/procurement/procurement.service');

const ACTOR = { userId: 'u-1', username: 'cy1' };
const RFQ = { id: 'rfq-1' };
const SUPPLIER = { id: 'sup-1', name: 'Vendor One' };
const QUOTE = { id: 'quote-1', rfqId: 'rfq-1', supplierId: 'sup-1', quoteNumber: 'Q-1', supplier: { name: 'Vendor One' } };
const QUOTE2 = { id: 'quote-2', rfqId: 'rfq-1', supplierId: 'sup-2', quoteNumber: 'Q-2', supplier: { name: 'Vendor Two' } };

// attachment rows: att-quote (on quote-1), att-rfq (on the RFQ), att-other (on quote-2), att-xrfq (another RFQ)
const ATTACHMENTS: Record<string, any> = {
  'att-quote': { id: 'att-quote', quotationId: 'quote-1', rfqId: null, filename: 'quote-paper.pdf', mimeType: 'application/pdf', size: 10, createdAt: new Date() },
  'att-rfq': { id: 'att-rfq', quotationId: null, rfqId: 'rfq-1', filename: 'rfq-paper.pdf', mimeType: 'application/pdf', size: 10, createdAt: new Date() },
  'att-other': { id: 'att-other', quotationId: 'quote-2', rfqId: null, filename: 'other-vendor.pdf', mimeType: 'application/pdf', size: 10, createdAt: new Date() },
  'att-xrfq': { id: 'att-xrfq', quotationId: null, rfqId: 'rfq-9', filename: 'foreign-rfq.pdf', mimeType: 'application/pdf', size: 10, createdAt: new Date() },
};

function makeSvc(existingComparison = false) {
  const calls: any = { created: null, audits: [] as any[] };
  const prisma: any = {
    quotationRequest: {
      findUnique: async ({ where, include }: any) => {
        if (where.id !== 'rfq-1') return null;
        if (!include) return { ...RFQ };
        return {
          ...RFQ, docNumber: 'RFQ-202612-0010', status: 'OPEN',
          requestedById: ACTOR.userId, departmentId: null, purchaseRequest: null,
          rfqVendors: [], quotations: [],
          comparison: existingComparison
            ? { id: 'cmp-1', supportingAttachmentId: 'att-quote', recommendedSupplier: SUPPLIER, recommendedQuote: { ...QUOTE, items: [] }, supportingAttachment: ATTACHMENTS['att-quote'] }
            : null,
        };
      },
    },
    quotation: {
      findUnique: async ({ where }: any) =>
        where.id === 'quote-1' ? { ...QUOTE } : where.id === 'quote-2' ? { ...QUOTE2 } : null,
    },
    attachment: {
      findUnique: async ({ where }: any) => ATTACHMENTS[where.id] ?? null,
    },
    quotationComparison: {
      findUnique: async ({ where }: any) =>
        (existingComparison && where.rfqId === 'rfq-1')
          ? { id: 'cmp-1', rfqId: 'rfq-1', supportingAttachmentId: 'att-quote', recommendedSupplier: SUPPLIER, recommendedQuote: { ...QUOTE, items: [], supplier: { name: 'Vendor One' } }, createdBy: { id: ACTOR.userId, fullName: 'Cy One' }, supportingAttachment: ATTACHMENTS['att-quote'] }
          : null,
      create: async ({ data, include }: any) => {
        calls.created = data; calls.createdInclude = include;
        return {
          id: 'cmp-1', ...data,
          recommendedSupplier: SUPPLIER,
          recommendedQuote: { ...QUOTE, items: [] },
          supportingAttachment: data.supportingAttachmentId ? ATTACHMENTS[data.supportingAttachmentId] : null,
        };
      },
    },
  };
  const audit = { log: async (row: any) => { calls.audits.push(row); } };
  const notifications = { notify: async () => undefined, notifyMany: async () => undefined };
  const svc = new ProcurementService(prisma, audit, {} as never, {} as never, notifications as never, {} as never);
  return { svc, calls };
}

const BASE = { recommendedSupplierId: 'sup-1', recommendedQuoteId: 'quote-1', selectionReason: 'Lowest net total, delivery confirmed' };

(async () => {
  await test('decision references a paper attached to the recommended quotation (stored + returned + audited)', async () => {
    const { svc, calls } = makeSvc();
    const cmp: any = await svc.createComparison('rfq-1', { ...BASE, supportingAttachmentId: 'att-quote' }, ACTOR);
    assert.strictEqual(calls.created.supportingAttachmentId, 'att-quote');
    assert.strictEqual(cmp.supportingAttachmentId, 'att-quote');
    assert.strictEqual(cmp.supportingAttachment.filename, 'quote-paper.pdf');
    const a = calls.audits.find((x: any) => x.action === 'COMPARISON_CREATED');
    assert.ok(a, 'COMPARISON_CREATED audited');
    assert.strictEqual(a.newValue.supportingAttachmentId, 'att-quote');
    assert.strictEqual(a.newValue.supportingAttachmentFilename, 'quote-paper.pdf');
  });

  await test('decision may also reference an RFQ-level paper', async () => {
    const { svc, calls } = makeSvc();
    const cmp: any = await svc.createComparison('rfq-1', { ...BASE, supportingAttachmentId: 'att-rfq' }, ACTOR);
    assert.strictEqual(calls.created.supportingAttachmentId, 'att-rfq');
    assert.strictEqual(cmp.supportingAttachment.filename, 'rfq-paper.pdf');
  });

  await test('a paper from another quotation on the same RFQ is refused (nothing written)', async () => {
    const { svc, calls } = makeSvc();
    await assert.rejects(
      () => svc.createComparison('rfq-1', { ...BASE, supportingAttachmentId: 'att-other' }, ACTOR),
      /must belong to the recommended quotation or to this RFQ/,
    );
    assert.strictEqual(calls.created, null);
  });

  await test('a paper from another RFQ is refused (nothing written)', async () => {
    const { svc, calls } = makeSvc();
    await assert.rejects(
      () => svc.createComparison('rfq-1', { ...BASE, supportingAttachmentId: 'att-xrfq' }, ACTOR),
      /must belong to the recommended quotation or to this RFQ/,
    );
    assert.strictEqual(calls.created, null);
  });

  await test('an unknown paper id is refused, not silently dropped (nothing written)', async () => {
    const { svc, calls } = makeSvc();
    await assert.rejects(
      () => svc.createComparison('rfq-1', { ...BASE, supportingAttachmentId: 'att-missing' }, ACTOR),
      /must belong to the recommended quotation or to this RFQ/,
    );
    assert.strictEqual(calls.created, null);
  });

  await test('no paper reference still works — free-text supportingDocument unchanged', async () => {
    const { svc, calls } = makeSvc();
    const cmp: any = await svc.createComparison('rfq-1', { ...BASE, supportingDocument: 'email ref 12' }, ACTOR);
    assert.strictEqual(calls.created.supportingDocument, 'email ref 12');
    assert.strictEqual(calls.created.supportingAttachmentId, undefined);
    assert.strictEqual(cmp.supportingAttachment ?? null, null);
  });

  await test('findComparison returns the referenced paper; byRfq detail carries it too', async () => {
    const { svc } = makeSvc(true);
    const found: any = await svc.findComparison('rfq-1');
    assert.strictEqual(found.supportingAttachmentId, 'att-quote');
    assert.strictEqual(found.supportingAttachment.filename, 'quote-paper.pdf');

    const detail: any = await svc.byRfq('rfq-1', { ...ACTOR, canReadAll: true } as any);
    assert.strictEqual(detail.comparison.supportingAttachment.filename, 'quote-paper.pdf');
    assert.strictEqual(detail.rfq.comparison.supportingAttachmentId, 'att-quote');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
