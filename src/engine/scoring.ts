import { daysBetween, invoiceLooseKey, normalizeInvoice, normalizePin } from './normalize.js';
import { levenshtein, supplierNameSimilarity } from './similarity.js';
import type {
  ExpenseInput,
  FieldCheck,
  PurchaseInput,
  ReconciliationSettings,
  ScoredCandidate,
} from './types.js';

/**
 * Score weights. They sum to 100 so a score reads directly as a confidence percentage.
 * PIN and invoice number identify the document; amount and date confirm it; name is a
 * weak signal used mainly when the ledger has no PIN.
 */
export const WEIGHTS = {
  pinExact: 30,
  invoiceExact: 30,
  invoiceVariant: 18,
  amountExact: 25,
  amountTolerance: 15,
  dateExact: 10,
  dateTolerance: 6,
  nameStrong: 5,
  nameSimilar: 3,
} as const;

export function formatKes(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100).toLocaleString('en-KE');
  const fraction = String(abs % 100).padStart(2, '0');
  return `${sign}KES ${whole}.${fraction}`;
}

export function amountToleranceFor(a: number, b: number, settings: ReconciliationSettings): number {
  const relative = Math.round((Math.max(Math.abs(a), Math.abs(b)) * settings.amountTolerancePercent) / 100);
  return Math.max(settings.amountToleranceCents, relative);
}

function checkPin(expense: ExpenseInput, purchase: PurchaseInput): FieldCheck {
  const ep = normalizePin(expense.supplierPin);
  const pp = normalizePin(purchase.supplierPin);
  if (ep == null || pp == null) {
    return {
      field: 'supplierPin',
      outcome: 'missing',
      points: 0,
      detail: ep == null ? 'The ledger entry has no supplier PIN.' : 'The eTIMS record has no supplier PIN.',
    };
  }
  if (ep === pp) {
    return { field: 'supplierPin', outcome: 'exact', points: WEIGHTS.pinExact, detail: `Supplier PIN matches (${ep}).` };
  }
  return {
    field: 'supplierPin',
    outcome: 'mismatch',
    points: 0,
    detail: `Supplier PIN differs: ledger ${ep}, eTIMS ${pp}.`,
  };
}

function checkInvoice(expense: ExpenseInput, purchase: PurchaseInput): FieldCheck {
  const ei = normalizeInvoice(expense.invoiceNumber);
  const pi = normalizeInvoice(purchase.invoiceNumber);
  if (ei == null || pi == null) {
    return {
      field: 'invoiceNumber',
      outcome: 'missing',
      points: 0,
      detail: ei == null ? 'The ledger entry has no invoice number.' : 'The eTIMS record has no invoice number.',
    };
  }
  if (ei === pi) {
    return { field: 'invoiceNumber', outcome: 'exact', points: WEIGHTS.invoiceExact, detail: `Invoice number matches (${ei}).` };
  }
  const ek = invoiceLooseKey(ei)!;
  const pk = invoiceLooseKey(pi)!;
  if (ek === pk || (Math.min(ek.length, pk.length) >= 5 && levenshtein(ek, pk) <= 1)) {
    return {
      field: 'invoiceNumber',
      outcome: 'similar',
      points: WEIGHTS.invoiceVariant,
      detail: `Invoice numbers are similar but not identical: ledger "${ei}", eTIMS "${pi}".`,
    };
  }
  return {
    field: 'invoiceNumber',
    outcome: 'mismatch',
    points: 0,
    detail: `Invoice number differs: ledger "${ei}", eTIMS "${pi}".`,
  };
}

function checkAmount(expense: ExpenseInput, purchase: PurchaseInput, settings: ReconciliationSettings): FieldCheck {
  const diff = Math.abs(expense.amountCents - purchase.amountCents);
  if (diff === 0) {
    return { field: 'amount', outcome: 'exact', points: WEIGHTS.amountExact, detail: `Amount matches (${formatKes(expense.amountCents)}).` };
  }
  const tolerance = amountToleranceFor(expense.amountCents, purchase.amountCents, settings);
  if (diff <= tolerance) {
    return {
      field: 'amount',
      outcome: 'within_tolerance',
      points: WEIGHTS.amountTolerance,
      detail: `Amount differs by ${formatKes(diff)}, within the ${formatKes(tolerance)} tolerance.`,
    };
  }
  return {
    field: 'amount',
    outcome: 'mismatch',
    points: 0,
    detail: `Amount differs by ${formatKes(diff)}: ledger ${formatKes(expense.amountCents)}, eTIMS ${formatKes(purchase.amountCents)}.`,
  };
}

function checkDate(expense: ExpenseInput, purchase: PurchaseInput, settings: ReconciliationSettings): FieldCheck {
  const diff = daysBetween(expense.invoiceDate, purchase.invoiceDate);
  if (diff === 0) {
    return { field: 'invoiceDate', outcome: 'exact', points: WEIGHTS.dateExact, detail: `Invoice date matches (${expense.invoiceDate}).` };
  }
  if (diff <= settings.dateToleranceDays) {
    return {
      field: 'invoiceDate',
      outcome: 'within_tolerance',
      points: WEIGHTS.dateTolerance,
      detail: `Invoice date differs by ${diff} day${diff === 1 ? '' : 's'}, within the ${settings.dateToleranceDays}-day tolerance.`,
    };
  }
  return {
    field: 'invoiceDate',
    outcome: 'mismatch',
    points: 0,
    detail: `Invoice date differs by ${diff} days: ledger ${expense.invoiceDate}, eTIMS ${purchase.invoiceDate}.`,
  };
}

function checkName(expense: ExpenseInput, purchase: PurchaseInput, settings: ReconciliationSettings): FieldCheck {
  const similarity = supplierNameSimilarity(expense.supplierName, purchase.supplierName);
  const pct = Math.round(similarity * 100);
  if (similarity >= 0.95) {
    return { field: 'supplierName', outcome: 'exact', points: WEIGHTS.nameStrong, detail: `Supplier name matches (${pct}% similar).` };
  }
  if (similarity >= settings.nameSimilarityThreshold) {
    return {
      field: 'supplierName',
      outcome: 'similar',
      points: WEIGHTS.nameSimilar,
      detail: `Supplier names are ${pct}% similar: ledger "${expense.supplierName}", eTIMS "${purchase.supplierName}".`,
    };
  }
  return {
    field: 'supplierName',
    outcome: 'mismatch',
    points: 0,
    detail: `Supplier names differ (${pct}% similar): ledger "${expense.supplierName}", eTIMS "${purchase.supplierName}".`,
  };
}

/**
 * Scores one expense/purchase pair. Returns null when the pair is not a plausible candidate,
 * so unrelated records are never suggested no matter how the weights add up.
 *
 * A pair is a candidate when either:
 *  - the invoice number matches (exactly or as a close variant) and the supplier does not clearly differ, or
 *  - the invoice number matches exactly and the amount agrees (catches a wrong PIN in the ledger), or
 *  - the supplier agrees (by PIN, or by name when PINs are unavailable) and both amount and date agree.
 */
/** Scores a pair unconditionally. Used when a reviewer links records by hand, so the checks are still recorded. */
export function evaluatePair(expense: ExpenseInput, purchase: PurchaseInput, settings: ReconciliationSettings): ScoredCandidate {
  const checks = [
    checkPin(expense, purchase),
    checkInvoice(expense, purchase),
    checkAmount(expense, purchase, settings),
    checkDate(expense, purchase, settings),
    checkName(expense, purchase, settings),
  ];
  return { purchaseId: purchase.id, score: checks.reduce((sum, c) => sum + c.points, 0), checks };
}

export function scorePair(
  expense: ExpenseInput,
  purchase: PurchaseInput,
  settings: ReconciliationSettings,
): ScoredCandidate | null {
  const pin = checkPin(expense, purchase);
  const invoice = checkInvoice(expense, purchase);
  const amount = checkAmount(expense, purchase, settings);
  const date = checkDate(expense, purchase, settings);
  const name = checkName(expense, purchase, settings);

  const invoiceAgrees = invoice.outcome === 'exact' || invoice.outcome === 'similar';
  const nameAgrees = name.outcome !== 'mismatch';
  const supplierAgrees = pin.outcome === 'exact' || (pin.outcome === 'missing' && nameAgrees);
  const supplierNotContradicted = pin.outcome === 'exact' || (pin.outcome === 'missing' && nameAgrees) || (pin.outcome === 'mismatch' && nameAgrees);
  const amountAgrees = amount.outcome !== 'mismatch';
  const dateAgrees = date.outcome !== 'mismatch';

  const isCandidate =
    (invoiceAgrees && supplierNotContradicted) ||
    (invoice.outcome === 'exact' && amountAgrees) ||
    (supplierAgrees && amountAgrees && dateAgrees);

  if (!isCandidate) return null;

  const checks = [pin, invoice, amount, date, name];
  const score = checks.reduce((sum, c) => sum + c.points, 0);
  return { purchaseId: purchase.id, score, checks };
}
