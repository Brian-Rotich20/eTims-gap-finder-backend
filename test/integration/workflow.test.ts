import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/client.js';
import { getApp, resetDb, setupReconciliationFixture, signUp, type Client } from './helpers.js';

beforeEach(resetDb);
afterAll(async () => {
  await (await getApp()).close();
  await pool.end();
});

async function runFixture(owner: Client) {
  const fx = await setupReconciliationFixture(owner);
  const run = await owner.json('POST', `/api/orgs/${fx.orgId}/clients/${fx.clientId}/reconciliations`, {
    expenseFileId: fx.expenseFileId,
    purchaseFileId: fx.purchaseFileId,
    periodLabel: 'September 2026',
  });
  expect(run.status).toBe(201);
  const base = `/api/orgs/${fx.orgId}/reconciliations/${run.body.data.id}`;
  const results = async (query = '') => (await owner.json('GET', `${base}/results?pageSize=200${query}`)).body.data as any[];
  const byLedgerRow = async (row: number) => (await results()).find((r) => r.expenseSnapshot?.rowNumber === row);
  return { ...fx, sessionId: run.body.data.id as string, base, results, byLedgerRow };
}

describe('upload and mapping', () => {
  it('rejects unsupported and disguised files', async () => {
    const owner = await signUp('owner@example.test');
    const orgId = (await owner.json('POST', '/api/orgs', { name: 'Firm' })).body.data.id;
    const clientId = (await owner.json('POST', `/api/orgs/${orgId}/clients`, { businessName: 'Acme', kraPin: 'P051111111A' })).body.data.id;
    const url = `/api/orgs/${orgId}/clients/${clientId}/files?kind=expenses`;
    expect((await owner.upload(url, 'notes.txt', Buffer.from('hello'))).status).toBe(422);
    expect((await owner.upload(url, 'fake.xlsx', Buffer.from('a,b\n1,2'))).status).toBe(422);
    expect((await owner.upload(url, 'empty.csv', Buffer.from('Supplier,Amount\n'))).status).toBe(422);
  });

  it('reports invalid mappings and malformed rows', async () => {
    const owner = await signUp('owner@example.test');
    const orgId = (await owner.json('POST', '/api/orgs', { name: 'Firm' })).body.data.id;
    const clientId = (await owner.json('POST', `/api/orgs/${orgId}/clients`, { businessName: 'Acme', kraPin: 'P051111111A' })).body.data.id;
    const csv = 'Supplier,Date,Amount\nA Ltd,03/09/2026,100\nB Ltd,not a date,200\nC Ltd,05/09/2026,=1+1\n';
    const up = await owner.upload(`/api/orgs/${orgId}/clients/${clientId}/files?kind=expenses`, 'l.csv', Buffer.from(csv));
    expect(up.status).toBe(201);
    const fileId = up.body.data.file.id;
    expect(up.body.data.file.storageKey).toBeUndefined();

    const bad = await owner.json('POST', `/api/orgs/${orgId}/files/${fileId}/mapping`, { mapping: { supplierName: 'Supplier' } });
    expect(bad.status).toBe(422);
    expect(bad.body.error.message).toMatch(/Invoice date/);

    const good = await owner.json('POST', `/api/orgs/${orgId}/files/${fileId}/mapping`, {
      mapping: { supplierName: 'Supplier', invoiceDate: 'Date', amount: 'Amount' },
    });
    expect(good.status).toBe(200);
    expect(good.body.data).toMatchObject({ status: 'processed', validRowCount: 1, errorCount: 2 });
    expect(good.body.data.rowErrors.map((e: any) => e.rowNumber)).toEqual([3, 4]);
  });
});

describe('reconciliation workflow', () => {
  it('produces the expected categories for the sample dataset', async () => {
    const owner = await signUp('owner@example.test');
    const fx = await runFixture(owner);
    const session = (await owner.json('GET', fx.base)).body.data;
    expect(session.summary).toMatchObject({ totalExpenses: 26, matched: 11, unmatchedPurchases: 4 });
    expect(session.clientName).toBe('Acme Kenya Ltd');

    expect((await fx.byLedgerRow(2)).status).toBe('auto_matched');
    expect((await fx.byLedgerRow(8)).issues).toContain('BUYER_PIN_MISMATCH');
    expect((await fx.byLedgerRow(9)).issues).toContain('AMOUNT_MISMATCH');
    expect((await fx.byLedgerRow(12)).issues).toContain('POSSIBLE_NON_ETIMS');
    expect((await fx.byLedgerRow(14)).issues).toContain('DUPLICATE_EXPENSE');
    expect((await fx.byLedgerRow(23)).status).toBe('auto_matched');
    expect((await fx.byLedgerRow(27)).status).toBe('ambiguous');

    const review = await fx.results('&category=review');
    expect(review.every((r) => r.category === 'review')).toBe(true);
    const searched = await fx.results('&search=Kijani');
    expect(searched.length).toBeGreaterThan(0);
    expect(searched.every((r) => r.supplierName.toLowerCase().includes('kijani'))).toBe(true);
  });

  it('supports confirm, reject and manual match with live summary updates', async () => {
    const owner = await signUp('owner@example.test');
    const fx = await runFixture(owner);
    const before = (await owner.json('GET', fx.base)).body.data.summary;

    // Confirm a tolerance match: moves to matched.
    const tolerance = await fx.byLedgerRow(6);
    const confirmed = await owner.json('POST', `${fx.base}/results/${tolerance.id}/confirm`, { note: 'Rounding difference' });
    expect(confirmed.body.data).toMatchObject({ status: 'confirmed', category: 'matched', reviewNote: 'Rounding difference' });
    expect((await owner.json('POST', `${fx.base}/results/${tolerance.id}/confirm`, {})).status).toBe(409);

    // Confirming a buyer-PIN mismatch keeps it in review: the document still needs correcting.
    const buyerPin = await fx.byLedgerRow(8);
    expect((await owner.json('POST', `${fx.base}/results/${buyerPin.id}/confirm`, {})).body.data.category).toBe('review');

    // Reject a suggestion: purchase returns to the unmatched pool.
    const variant = await fx.byLedgerRow(5);
    const rejected = await owner.json('POST', `${fx.base}/results/${variant.id}/reject`, { note: 'Different order' });
    expect(rejected.body.data).toMatchObject({ status: 'rejected', category: 'unresolved', purchaseRecordId: null });
    const pool = (await owner.json('GET', `${fx.base}/available-purchases?pageSize=100`)).body.data as any[];
    expect(pool.map((p) => p.purchaseRecordId)).toContain(variant.purchaseRecordId);

    // Manually re-link it.
    const manual = await owner.json('POST', `${fx.base}/results/${variant.id}/match`, { purchaseRecordId: variant.purchaseRecordId });
    expect(manual.status).toBe(200);
    expect(manual.body.data).toMatchObject({ status: 'manually_matched', matchType: 'manual', category: 'matched' });
    expect((await owner.json('GET', `${fx.base}/available-purchases?pageSize=100`)).body.data.map((p: any) => p.purchaseRecordId)).not.toContain(
      variant.purchaseRecordId,
    );

    // Resolve an ambiguous item by picking one of its alternatives.
    const ambiguous = await fx.byLedgerRow(27);
    const detail = (await owner.json('GET', `${fx.base}/results/${ambiguous.id}`)).body.data;
    expect(detail.alternatives).toHaveLength(2);
    expect(detail.alternatives[0].purchase.invoiceNumber).toMatch(/^KF\/012/);
    const picked = await owner.json('POST', `${fx.base}/results/${ambiguous.id}/match`, { purchaseRecordId: detail.alternatives[0].purchaseId });
    expect(picked.body.data.status).toBe('manually_matched');
    // The same purchase cannot be linked twice.
    const kiosk = await fx.byLedgerRow(12);
    expect((await owner.json('POST', `${fx.base}/results/${kiosk.id}/match`, { purchaseRecordId: detail.alternatives[0].purchaseId })).status).toBe(409);

    // Resolution requires a note.
    expect((await owner.json('POST', `${fx.base}/results/${kiosk.id}/resolution`, { resolution: 'resolved' })).status).toBe(400);
    expect((await owner.json('POST', `${fx.base}/results/${kiosk.id}/resolution`, { resolution: 'resolved', note: 'Petty cash; receipt on file' })).status).toBe(200);

    const after = (await owner.json('GET', fx.base)).body.data.summary;
    // L6 confirmed, L5 rejected then manually re-linked, L27 picked from its alternatives.
    expect(after.matched).toBe(before.matched + 3);
    expect(after.review).toBe(before.review - 2);
    expect(after.unmatchedPurchases).toBe(before.unmatchedPurchases - 1);
    expect(after.openUnresolved).toBe(before.openUnresolved - 2);
    expect(after.totalExpenses).toBe(before.totalExpenses);
  });

  it('bulk-confirms suggestions and preserves history across runs and file deletion', async () => {
    const owner = await signUp('owner@example.test');
    const fx = await runFixture(owner);
    const suggested = await fx.results('&status=suggested');
    const bulk = await owner.json('POST', `${fx.base}/results/bulk-confirm`, { resultIds: suggested.map((r) => r.id) });
    expect(bulk.body.data.confirmed).toBe(suggested.length);
    const first = (await owner.json('GET', fx.base)).body.data.summary;

    // Re-mapping a used file is blocked.
    expect((await owner.json('POST', `/api/orgs/${fx.orgId}/files/${fx.expenseFileId}/mapping`, { mapping: {} })).status).toBe(409);

    const second = await owner.json('POST', `/api/orgs/${fx.orgId}/clients/${fx.clientId}/reconciliations`, {
      expenseFileId: fx.expenseFileId,
      purchaseFileId: fx.purchaseFileId,
      settings: { dateToleranceDays: 7 },
    });
    expect(second.status).toBe(201);
    expect(second.body.data.settings.dateToleranceDays).toBe(7);

    // Deleting source files leaves both sessions' results intact.
    expect((await owner.json('DELETE', `/api/orgs/${fx.orgId}/files/${fx.expenseFileId}`)).status).toBe(204);
    expect((await owner.json('DELETE', `/api/orgs/${fx.orgId}/files/${fx.purchaseFileId}`)).status).toBe(204);
    const kept = (await owner.json('GET', fx.base)).body.data;
    expect(kept.summary).toEqual(first);
    expect(kept.expenseFileId).toBeNull();
    const rows = await fx.results();
    expect(rows.every((r) => r.expenseSnapshot || r.purchaseSnapshot)).toBe(true);

    const list = (await owner.json('GET', `/api/orgs/${fx.orgId}/reconciliations?clientId=${fx.clientId}`)).body;
    expect(list.meta.total).toBe(2);
    const dash = (await owner.json('GET', `/api/orgs/${fx.orgId}/dashboard`)).body.data;
    expect(dash.totals).toMatchObject({ totalClients: 1, reconciledClients: 1, expensesProcessed: 26 });
  });
});

describe('follow-ups and exports', () => {
  it('generates grouped follow-up drafts and keeps sent ones on regeneration', async () => {
    const owner = await signUp('owner@example.test');
    const fx = await runFixture(owner);
    const gen = await owner.json('POST', `${fx.base}/follow-ups/generate`);
    expect(gen.body.data.generated).toBeGreaterThan(0);
    const list = (await owner.json('GET', `${fx.base}/follow-ups`)).body.data as any[];
    const buyer = list.find((f) => f.type === 'buyer_pin');
    expect(buyer.supplierName).toBe('Nyota Tech Supplies');
    expect(buyer.whatsappMessage).toContain('P051111111A');
    expect(buyer.emailBody).toContain('NT-4410');
    expect(buyer.emailBody).not.toMatch(/disallow|penalt/i);

    await owner.json('PATCH', `${fx.base}/follow-ups/${buyer.id}`, { status: 'sent' });
    await owner.json('POST', `${fx.base}/follow-ups/generate`);
    const again = (await owner.json('GET', `${fx.base}/follow-ups`)).body.data as any[];
    expect(again.filter((f) => f.type === 'buyer_pin')).toHaveLength(1);
    expect(again.find((f) => f.id === buyer.id).status).toBe('sent');
    expect(again).toHaveLength(list.length);
  });

  it('exports CSV with formula-injection protection and a PDF summary, and records history', async () => {
    const owner = await signUp('owner@example.test');
    const orgId = (await owner.json('POST', '/api/orgs', { name: 'Firm' })).body.data.id;
    const clientId = (await owner.json('POST', `/api/orgs/${orgId}/clients`, { businessName: 'Acme', kraPin: 'P051111111A' })).body.data.id;
    const exp = await owner.upload(
      `/api/orgs/${orgId}/clients/${clientId}/files?kind=expenses`,
      'l.csv',
      Buffer.from('Supplier,PIN,Invoice,Date,Amount\n"=HYPERLINK(""http://x"")",P051234567A,@SUM(1),03/09/2026,100\n'),
    );
    const pur = await owner.upload(
      `/api/orgs/${orgId}/clients/${clientId}/files?kind=purchases`,
      'e.csv',
      Buffer.from('Seller Name,Seller PIN,Invoice No,Invoice Date,Total\nOther,P059999999Z,X-1,2026-09-03,999\n'),
    );
    await owner.json('POST', `/api/orgs/${orgId}/files/${exp.body.data.file.id}/mapping`, {
      mapping: { supplierName: 'Supplier', supplierPin: 'PIN', invoiceNumber: 'Invoice', invoiceDate: 'Date', amount: 'Amount' },
    });
    await owner.json('POST', `/api/orgs/${orgId}/files/${pur.body.data.file.id}/mapping`, {
      mapping: { supplierName: 'Seller Name', supplierPin: 'Seller PIN', invoiceNumber: 'Invoice No', invoiceDate: 'Invoice Date', amount: 'Total' },
    });
    const sessionId = (
      await owner.json('POST', `/api/orgs/${orgId}/clients/${clientId}/reconciliations`, {
        expenseFileId: exp.body.data.file.id,
        purchaseFileId: pur.body.data.file.id,
      })
    ).body.data.id;
    const base = `/api/orgs/${orgId}/reconciliations/${sessionId}`;

    const csv = await owner.request('GET', `${base}/exports/all_results_csv`);
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.headers['content-disposition']).toMatch(/attachment; filename="Acme-\d{4}-\d{2}-\d{2}-all-results.csv"/);
    expect(csv.body).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(csv.body).toContain("'@SUM(1)");
    expect(csv.body).not.toMatch(/(^|,)=HYPERLINK/m);

    const pdf = await owner.request('GET', `${base}/exports/summary_pdf`);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');

    expect((await owner.request('GET', `${base}/exports/kra_official_csv`)).statusCode).toBe(400);
    const history = (await owner.json('GET', `${base}/exports`)).body.data;
    expect(history.map((h: any) => h.type).sort()).toEqual(['all_results_csv', 'summary_pdf']);
    const audit = (await owner.json('GET', `/api/orgs/${orgId}/audit-logs?pageSize=100`)).body.data.map((a: any) => a.action);
    expect(audit).toEqual(expect.arrayContaining(['client.created', 'file.uploaded', 'file.processed', 'reconciliation.run', 'report.exported']));
  });
});
