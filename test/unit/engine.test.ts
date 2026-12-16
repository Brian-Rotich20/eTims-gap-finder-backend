import { describe, expect, it } from 'vitest';
import {
  findDuplicates,
  invoiceLooseKey,
  isPlausibleKraPin,
  manualMatchOutcome,
  normalizeSupplierName,
  reconcile,
  resolveSettings,
  scorePair,
  supplierNameSimilarity,
  type ExpenseInput,
  type PurchaseInput,
} from '../../src/engine/index.js';

const CLIENT_PIN = 'P051111111A';
let seq = 0;

function expense(over: Partial<ExpenseInput> = {}): ExpenseInput {
  seq++;
  return {
    id: `e${seq}`,
    rowNumber: seq,
    supplierName: 'Mwangaza Stationers Ltd',
    supplierPin: 'P051234567A',
    invoiceNumber: 'INV-2041',
    invoiceDate: '2026-09-03',
    amountCents: 1_276_000,
    ...over,
  };
}

function purchase(over: Partial<PurchaseInput> = {}): PurchaseInput {
  seq++;
  return {
    id: `p${seq}`,
    rowNumber: seq,
    supplierName: 'MWANGAZA STATIONERS LIMITED',
    supplierPin: 'P051234567A',
    invoiceNumber: 'INV-2041',
    invoiceDate: '2026-09-03',
    amountCents: 1_276_000,
    buyerPin: CLIENT_PIN,
    ...over,
  };
}

const run = (e: ExpenseInput[], p: PurchaseInput[], s = {}) => reconcile(e, p, { clientPin: CLIENT_PIN, ...s });
const resultFor = (out: ReturnType<typeof run>, expenseId: string) => out.results.find((r) => r.expenseId === expenseId)!;

describe('normalisation', () => {
  it('validates KRA PIN shape without claiming registration', () => {
    expect(isPlausibleKraPin('P051234567A')).toBe(true);
    expect(isPlausibleKraPin(' p051234567a ')).toBe(true);
    expect(isPlausibleKraPin('P06456789')).toBe(false);
    expect(isPlausibleKraPin(null)).toBe(false);
  });

  it('builds loose invoice keys that ignore punctuation and leading zeros', () => {
    expect(invoiceLooseKey('SOS-00312')).toBe(invoiceLooseKey('sos 312'));
    expect(invoiceLooseKey('KF/0098')).toBe('KF98');
    expect(invoiceLooseKey('   ')).toBeNull();
  });

  it('drops legal suffixes and punctuation from supplier names', () => {
    expect(normalizeSupplierName('Baraka Hardware & Paints Ltd.')).toBe('baraka hardware paints');
    expect(normalizeSupplierName('The Pwani Logistics Limited')).toBe('pwani logistics');
  });

  it('treats contained multi-word names as similar but not single shared words', () => {
    expect(supplierNameSimilarity('Upendo Catering', 'UPENDO CATERING SERVICES')).toBeGreaterThanOrEqual(0.85);
    expect(supplierNameSimilarity('Kenya Hardware', 'Kenya Power')).toBeLessThan(0.85);
    expect(supplierNameSimilarity('Pwani Logistics Ltd', 'PWANI LOGISTICS LIMITED')).toBe(1);
  });
});

describe('settings', () => {
  it('rejects out-of-range tolerances', () => {
    expect(() => resolveSettings({ dateToleranceDays: 120 })).toThrow(RangeError);
    expect(() => resolveSettings({ nameSimilarityThreshold: 0.2 })).toThrow(RangeError);
    expect(resolveSettings({}).dateToleranceDays).toBe(3);
  });
});

describe('reconcile: exact and tolerance matching', () => {
  it('auto-matches only exact, issue-free pairs', () => {
    const e = expense();
    const out = run([e], [purchase()]);
    const r = resultFor(out, e.id);
    expect(r.category).toBe('matched');
    expect(r.status).toBe('auto_matched');
    expect(r.matchType).toBe('exact');
    expect(r.confidence).toBe(100);
    expect(r.explanation).toMatch(/Matched to eTIMS invoice INV-2041/);
  });

  it('suggests (never auto-confirms) a match when the amount is within tolerance', () => {
    const e = expense({ amountCents: 4_118_000 });
    const r = resultFor(run([e], [purchase({ amountCents: 4_118_050 })]), e.id);
    expect(r.category).toBe('review');
    expect(r.status).toBe('suggested');
    expect(r.matchType).toBe('tolerance');
    expect(r.issues).toContain('AMOUNT_WITHIN_TOLERANCE');
    expect(r.amountDifferenceCents).toBe(-50);
  });

  it('respects a configurable percentage amount tolerance', () => {
    const e = expense({ amountCents: 100_000_00 });
    const p = purchase({ amountCents: 100_400_00 });
    expect(resultFor(run([e], [p]), e.id).issues).toContain('AMOUNT_MISMATCH');
    expect(resultFor(run([e], [p], { amountTolerancePercent: 0.5 }), e.id).issues).toContain('AMOUNT_WITHIN_TOLERANCE');
  });

  it('flags dates within and beyond the configured tolerance', () => {
    const e1 = expense({ invoiceDate: '2026-09-10' });
    expect(resultFor(run([e1], [purchase({ invoiceDate: '2026-09-08' })]), e1.id).issues).toContain('DATE_WITHIN_TOLERANCE');
    const e2 = expense({ invoiceDate: '2026-09-29' });
    const r2 = resultFor(run([e2], [purchase({ invoiceDate: '2026-09-24' })]), e2.id);
    expect(r2.issues).toContain('DATE_MISMATCH');
    expect(r2.followUpType).toBe('invoice_correction');
  });

  it('recognises invoice number formatting variants', () => {
    const e = expense({ invoiceNumber: 'SOS-00312' });
    const r = resultFor(run([e], [purchase({ invoiceNumber: 'SOS-312' })]), e.id);
    expect(r.issues).toContain('INVOICE_NUMBER_VARIANT');
    expect(r.category).toBe('review');
  });

  it('flags a buyer PIN that is not the client PIN and asks for a correction', () => {
    const e = expense();
    const r = resultFor(run([e], [purchase({ buyerPin: 'P059999999Z' })]), e.id);
    expect(r.category).toBe('review');
    expect(r.issues).toContain('BUYER_PIN_MISMATCH');
    expect(r.followUpType).toBe('buyer_pin');
  });

  it('flags a material amount mismatch on the same invoice', () => {
    const e = expense({ amountCents: 3_480_000 });
    const r = resultFor(run([e], [purchase({ amountCents: 2_900_000 })]), e.id);
    expect(r.issues).toContain('AMOUNT_MISMATCH');
    expect(r.recommendedAction).toMatch(/corrected invoice or credit note/);
  });
});

describe('reconcile: fuzzy, unmatched and ambiguous', () => {
  it('matches by invoice and amount when the ledger has no PIN, as a suggestion', () => {
    const e = expense({ supplierName: 'Upendo Catering', supplierPin: null, invoiceNumber: 'UC-118', amountCents: 950_000 });
    const p = purchase({ supplierName: 'UPENDO CATERING SERVICES', supplierPin: 'P068901234T', invoiceNumber: 'UC-118', amountCents: 950_000 });
    const r = resultFor(run([e], [p]), e.id);
    expect(r.status).toBe('suggested');
    expect(r.matchType).toBe('fuzzy');
    expect(r.issues).toContain('MISSING_SUPPLIER_PIN');
    expect(r.issues).not.toContain('SUPPLIER_NAME_DIFFERS');
  });

  it('matches by name, amount and date when neither side has an invoice number in common', () => {
    const e = expense({ supplierPin: null, invoiceNumber: null, supplierName: 'Bahari Water Suppliers', amountCents: 464_000 });
    const p = purchase({ supplierName: 'BAHARI WATER SUPPLIERS', supplierPin: 'P062345678M', invoiceNumber: 'BWS-077', amountCents: 464_000 });
    const r = resultFor(run([e], [p]), e.id);
    expect(r.purchaseId).toBe(p.id);
    expect(r.category).toBe('review');
  });

  it('never suggests unrelated records', () => {
    const e = expense({ supplierName: 'Zuri Interiors', supplierPin: 'P063456789N', invoiceNumber: 'ZI-1450', amountCents: 18_560_000 });
    const out = run([e], [purchase()]);
    expect(resultFor(out, e.id).purchaseId).toBeNull();
    expect(out.results.filter((r) => r.category === 'unmatched_purchase')).toHaveLength(1);
  });

  it('sends complete but missing invoices to review with a missing-invoice follow-up', () => {
    const e = expense({ supplierName: 'Kipepeo Travel', supplierPin: 'P061234567L', invoiceNumber: 'KTA-2208' });
    const r = resultFor(run([e], []), e.id);
    expect(r.category).toBe('review');
    expect(r.issues).toEqual(['NOT_FOUND_IN_ETIMS']);
    expect(r.followUpType).toBe('missing_invoice');
  });

  it('marks entries without PIN or invoice as unresolved and possibly non-eTIMS, without a legal conclusion', () => {
    const e = expense({ supplierName: 'Mama Njeri Kiosk', supplierPin: null, invoiceNumber: null, amountCents: 230_000 });
    const r = resultFor(run([e], []), e.id);
    expect(r.category).toBe('unresolved');
    expect(r.issues).toEqual(expect.arrayContaining(['POSSIBLE_NON_ETIMS', 'MISSING_SUPPLIER_PIN', 'MISSING_INVOICE_NUMBER']));
    expect(r.recommendedAction).not.toMatch(/disallow|not deductible|penalt/i);
  });

  it('detects ambiguous matches and lists the alternatives instead of choosing', () => {
    const e = expense({ invoiceNumber: null, amountCents: 348_000, invoiceDate: '2026-09-18' });
    const p1 = purchase({ invoiceNumber: 'KF/0120', amountCents: 348_000, invoiceDate: '2026-09-18' });
    const p2 = purchase({ invoiceNumber: 'KF/0121', amountCents: 348_000, invoiceDate: '2026-09-18' });
    const out = run([e], [p1, p2]);
    const r = resultFor(out, e.id);
    expect(r.status).toBe('ambiguous');
    expect(r.category).toBe('unresolved');
    expect(r.alternatives.map((a) => a.purchaseId).sort()).toEqual([p1.id, p2.id].sort());
    expect(out.summary.unmatchedPurchases).toBe(2);
  });

  it('matches the original when the only alternative is a duplicate eTIMS transmission', () => {
    const e = expense({ invoiceNumber: 'KL-0090', amountCents: 1_392_000 });
    const original = purchase({ invoiceNumber: 'KL-0090', amountCents: 1_392_000 });
    const repeat = purchase({ invoiceNumber: 'KL-0090', amountCents: 1_392_000 });
    const out = run([e], [original, repeat]);
    expect(resultFor(out, e.id).purchaseId).toBe(original.id);
    const leftover = out.results.find((r) => r.purchaseId === repeat.id)!;
    expect(leftover.category).toBe('unmatched_purchase');
    expect(leftover.issues).toContain('DUPLICATE_PURCHASE');
  });

  it('resolves ambiguity once other expenses claim their exact matches', () => {
    const exact = expense({ invoiceNumber: 'KF/0120', amountCents: 348_000, invoiceDate: '2026-09-18' });
    const vague = expense({ invoiceNumber: null, amountCents: 348_000, invoiceDate: '2026-09-18' });
    const p1 = purchase({ invoiceNumber: 'KF/0120', amountCents: 348_000, invoiceDate: '2026-09-18' });
    const p2 = purchase({ invoiceNumber: 'KF/0121', amountCents: 348_000, invoiceDate: '2026-09-18' });
    const out = run([exact, vague], [p1, p2]);
    expect(resultFor(out, exact.id).purchaseId).toBe(p1.id);
    const r = resultFor(out, vague.id);
    expect(r.purchaseId).toBe(p2.id);
    expect(r.category).toBe('review');
  });
});

describe('reconcile: duplicates and one-to-one assignment', () => {
  it('flags repeated ledger entries and links each purchase to at most one expense', () => {
    const first = expense({ invoiceNumber: 'INV-2077' });
    const second = expense({ invoiceNumber: 'INV-2077' });
    const out = run([first, second], [purchase({ invoiceNumber: 'INV-2077' })]);
    expect(resultFor(out, first.id).category).toBe('matched');
    const dup = resultFor(out, second.id);
    expect(dup.purchaseId).toBeNull();
    expect(dup.issues).toContain('DUPLICATE_EXPENSE');
    expect(dup.category).toBe('unresolved');
    const linked = out.results.filter((r) => r.purchaseId != null && r.expenseId != null).map((r) => r.purchaseId);
    expect(new Set(linked).size).toBe(linked.length);
  });

  it('findDuplicates keeps the first occurrence unflagged', () => {
    const a = expense({ invoiceNumber: 'X-1' });
    const b = expense({ invoiceNumber: 'x 1' });
    const dups = findDuplicates([b, a].sort(() => 0));
    expect(dups.get(b.id)).toBe(a.id);
    expect(dups.has(a.id)).toBe(false);
  });

  it('summarises counts and amounts per category', () => {
    const out = run(
      [expense(), expense({ supplierPin: 'P061234567L', invoiceNumber: 'KTA-1', supplierName: 'Kipepeo' })],
      [purchase(), purchase({ supplierPin: 'P069012345U', invoiceNumber: 'MSB-410', supplierName: 'Majisafi', amountCents: 500 })],
    );
    expect(out.summary).toMatchObject({ totalExpenses: 2, totalPurchases: 2, matched: 1, review: 1, unmatchedPurchases: 1, unmatchedPurchaseAmountCents: 500 });
  });

  it('is deterministic regardless of input order', () => {
    const es = [expense({ invoiceNumber: null, amountCents: 348_000 }), expense()];
    const ps = [purchase(), purchase({ invoiceNumber: 'A-1', amountCents: 348_000 }), purchase({ invoiceNumber: 'A-2', amountCents: 348_000 })];
    const a = run(es, ps).results.map((r) => `${r.expenseId}:${r.purchaseId}:${r.status}`);
    const b = run([...es].reverse(), [...ps].reverse()).results.map((r) => `${r.expenseId}:${r.purchaseId}:${r.status}`);
    expect(b.sort()).toEqual(a.sort());
  });

  it('handles thousands of records quickly', () => {
    const es: ExpenseInput[] = [];
    const ps: PurchaseInput[] = [];
    for (let i = 0; i < 5000; i++) {
      const pin = `P0${String(10_000_000 + (i % 400)).padStart(8, '0')}A`;
      es.push(expense({ supplierPin: pin, invoiceNumber: `INV-${i}`, amountCents: 10_000 + i, invoiceDate: '2026-09-15' }));
      if (i % 10 !== 0) ps.push(purchase({ supplierPin: pin, invoiceNumber: `INV-${i}`, amountCents: 10_000 + i, invoiceDate: '2026-09-15' }));
    }
    const started = performance.now();
    const out = run(es, ps);
    expect(performance.now() - started).toBeLessThan(5000);
    expect(out.summary.matched).toBe(4500);
  });
});

describe('scoring and manual matching', () => {
  it('returns null for implausible pairs', () => {
    const e = expense({ supplierPin: 'P099999999Z', invoiceNumber: 'Q-1', amountCents: 1 });
    expect(scorePair(e, purchase(), resolveSettings({}))).toBeNull();
  });

  it('records field checks for reviewer-linked pairs and keeps blocking issues in review', () => {
    const e = expense({ amountCents: 3_480_000 });
    const p = purchase({ amountCents: 2_900_000 });
    const outcome = manualMatchOutcome(e, p, { clientPin: CLIENT_PIN }, { duplicateExpense: false, duplicatePurchase: false });
    expect(outcome.status).toBe('manually_matched');
    expect(outcome.matchType).toBe('manual');
    expect(outcome.checks).toHaveLength(5);
    expect(outcome.category).toBe('review');
    const clean = manualMatchOutcome(expense({ invoiceNumber: null }), purchase(), { clientPin: CLIENT_PIN }, { duplicateExpense: false, duplicatePurchase: false });
    expect(clean.category).toBe('matched');
  });
});
