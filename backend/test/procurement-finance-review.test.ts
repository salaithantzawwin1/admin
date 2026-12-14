/**
 * Procurement + Finance code-review regressions.
 *
 *  1. RFQ: a CLOSED round refuses new vendors and new quotations — the API used
 *     to accept both, so the closed round could still grow answers.
 *  2. /procurement/requests: an unknown status filter is a 400, not a Prisma 500
 *     (WorkflowStatus is an enum).
 *  3. Client-supplied dates: an unparsable date is a 400 for a PO's expected
 *     delivery, a quotation's dates, a supplier contact log and the payment /
 *     petty-cash range filters.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/procurement-finance-review.test.ts
 */
const assert = require('assert');
const { BadRequestException, ConflictException } = require('@nestjs/common');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  ✓ ${name}`);
    })
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
    });
}

const ACTOR = { userId: 'u-1', username: 'admin1' };

const { ProcurementService } = require('../src/procurement/procurement.service');
const { PurchaseOrdersService } = require('../src/procurement/purchase-orders.service');
const { PaymentsService } = require('../src/procurement/payments.service');
const { PettyCashService } = require('../src/pettycash/pettycash.service');
const { SuppliersService } = require('../src/suppliers/suppliers.service');

const audit = { log: async () => ({}) };
const numbering = { next: async (p: string) => `${p}-202611-0001` };

function procurementSvc(rfqStatus: string) {
  const prisma: any = {
    quotationRequest: { findUnique: async () => ({ id: 'qr-1', docNumber: 'RFQ-202611-0001', status: rfqStatus }) },
    supplier: { findUnique: async () => ({ id: 'sup-1', name: 'Acme', isActive: true }) },
    rfqVendor: { findFirst: async () => ({ id: 'rfqv-1' }), create: async () => ({ id: 'rfqv-1' }) },
    quotation: { findFirst: async () => null, create: async () => ({ id: 'q-1', items: [] }) },
  };
  return new ProcurementService(prisma, audit, numbering, {} as never, { notify: async () => {}, notifyMany: async () => {} } as never, {} as never);
}

const QUOTE = {
  supplierId: 'sup-1',
  quoteNumber: 'QT-1',
  items: [{ description: 'Chairs', quantity: 2, unitPrice: 1000 }],
};

async function main() {
  console.log('\n== RFQ round state ==');

  await test('a CLOSED RFQ refuses a new quotation', async () => {
    const svc = procurementSvc('CLOSED');
    await assert.rejects(
      () => svc.addQuotation('qr-1', QUOTE, ACTOR),
      (e: Error) => e instanceof ConflictException && /accepts no new vendors or quotations/.test(e.message),
    );
  });

  await test('a CLOSED RFQ refuses a new vendor invite', async () => {
    const svc = procurementSvc('CLOSED');
    await assert.rejects(
      () => svc.addRfqVendor('qr-1', { supplierId: 'sup-1' }, ACTOR),
      (e: Error) => e instanceof ConflictException && /accepts no new vendors or quotations/.test(e.message),
    );
  });

  await test('an OPEN RFQ still accepts a quotation', async () => {
    const svc = procurementSvc('OPEN');
    const quote = await svc.addQuotation('qr-1', QUOTE, ACTOR);
    assert.strictEqual(quote.id, 'q-1');
  });

  await test('an invalid quotation date is a 400, not a Prisma write', async () => {
    const svc = procurementSvc('OPEN');
    await assert.rejects(
      () => svc.addQuotation('qr-1', { ...QUOTE, validUntil: 'not-a-date' }, ACTOR),
      (e: Error) => e instanceof BadRequestException && /Valid-until date is not a valid date/.test(e.message),
    );
  });

  console.log('\n== /procurement/requests status filter ==');

  await test('an unknown status filter is rejected before the query', async () => {
    const svc = procurementSvc('OPEN');
    await assert.rejects(
      () => svc.list({ page: 1, pageSize: 20, status: 'BOGUS', canReadAll: true, actor: ACTOR }),
      (e: Error) => e instanceof BadRequestException && /Unknown status filter/.test(e.message),
    );
  });

  console.log('\n== client dates ==');

  await test("a PO's unparsable expected delivery is a 400", async () => {
    const prisma: any = {
      supplier: { findUnique: async () => ({ id: 'sup-1', name: 'Acme', isActive: true }) },
      account: { findMany: async () => [{ id: 'acc-1' }] },
    };
    const svc = new PurchaseOrdersService(
      prisma, audit, numbering,
      {} as never, { checkTotals: async () => undefined } as never, {} as never, {} as never,
      { get: async () => ({ grnCustodianDefault: false }) } as never,
    );
    await assert.rejects(
      () => svc.create({
        supplierId: 'sup-1',
        expectedDelivery: 'soon',
        items: [{ description: 'Paper', quantity: 1, unitPrice: 1000, accountId: 'acc-1' }],
      }, ACTOR),
      (e: Error) => e instanceof BadRequestException && /Expected delivery is not a valid date/.test(e.message),
    );
  });

  await test('an unparsable payment range filter is a 400', async () => {
    const svc = new PaymentsService({} as never, numbering, audit);
    await assert.rejects(
      () => svc.list({ page: 1, pageSize: 20, from: 'yesterday' }),
      (e: Error) => e instanceof BadRequestException && /Invalid from date/.test(e.message),
    );
    await assert.rejects(
      () => svc.list({ page: 1, pageSize: 20, to: '31/02/2026' }),
      (e: Error) => e instanceof BadRequestException && /Invalid to date/.test(e.message),
    );
  });

  await test('an unparsable petty-cash range filter is a 400', async () => {
    const svc = new PettyCashService({} as never, audit, numbering);
    await assert.rejects(
      () => svc.list({ from: 'nope' }),
      (e: Error) => e instanceof BadRequestException && /Invalid from date/.test(e.message),
    );
  });

  await test('an unparsable supplier contact-log date is a 400', async () => {
    const prisma: any = { supplier: { findUnique: async () => ({ id: 'sup-1' }) } };
    const svc = new SuppliersService(prisma, audit, numbering, {} as never);
    await assert.rejects(
      () => svc.createContactLog('sup-1', { summary: 'Called about delivery', followUpAt: 'next week' }, ACTOR),
      (e: Error) => e instanceof BadRequestException && /Follow-up date is not a valid date/.test(e.message),
    );
  });

  const summary = failures.length ? `\nFAILED (${failures.length}): ${failures.join(' | ')}` : `\n${passed} passed, 0 failed`;
  console.log(summary);
  process.exitCode = failures.length ? 1 : 0;
}

main();
