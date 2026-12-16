import { followUpFor, hasBlockingIssue, recommendAction } from './actions.js';
import { findDuplicates } from './duplicates.js';
import { invoiceLooseKey, isoDateToDayNumber, isPlausibleKraPin, normalizePin } from './normalize.js';
import { evaluatePair, scorePair } from './scoring.js';
import {
  DEFAULT_SETTINGS,
  type Category,
  type ExpenseInput,
  type IssueCode,
  type MatchOutcome,
  type MatchType,
  type PurchaseInput,
  type ReconciliationOutput,
  type ReconciliationSettings,
  type ReconciliationSummary,
  type ScoredCandidate,
} from './types.js';

const MAX_ALTERNATIVES = 5;

export function resolveSettings(partial: Partial<ReconciliationSettings> = {}): ReconciliationSettings {
  const settings = { ...DEFAULT_SETTINGS, ...partial };
  if (settings.dateToleranceDays < 0 || settings.dateToleranceDays > 90) throw new RangeError('dateToleranceDays must be between 0 and 90');
  if (settings.amountToleranceCents < 0) throw new RangeError('amountToleranceCents must not be negative');
  if (settings.amountTolerancePercent < 0 || settings.amountTolerancePercent > 10) throw new RangeError('amountTolerancePercent must be between 0 and 10');
  if (settings.nameSimilarityThreshold < 0.5 || settings.nameSimilarityThreshold > 1) throw new RangeError('nameSimilarityThreshold must be between 0.5 and 1');
  return settings;
}

class PurchaseIndex {
  private readonly byPin = new Map<string, PurchaseInput[]>();
  private readonly byInvoice = new Map<string, PurchaseInput[]>();
  private readonly byDay: { day: number; purchase: PurchaseInput }[];

  constructor(purchases: readonly PurchaseInput[]) {
    for (const p of purchases) {
      const pin = normalizePin(p.supplierPin);
      if (pin) push(this.byPin, pin, p);
      const inv = invoiceLooseKey(p.invoiceNumber);
      if (inv) push(this.byInvoice, inv, p);
    }
    this.byDay = purchases
      .map((purchase) => ({ day: isoDateToDayNumber(purchase.invoiceDate), purchase }))
      .sort((a, b) => a.day - b.day);
  }

  /** Purchases that could plausibly match: same PIN, same invoice key, or (for name matching) a nearby date. */
  candidatesFor(expense: ExpenseInput, dateToleranceDays: number): PurchaseInput[] {
    const found = new Map<string, PurchaseInput>();
    const pin = normalizePin(expense.supplierPin);
    if (pin) for (const p of this.byPin.get(pin) ?? []) found.set(p.id, p);
    const inv = invoiceLooseKey(expense.invoiceNumber);
    if (inv) for (const p of this.byInvoice.get(inv) ?? []) found.set(p.id, p);
    // Name-based matching is only used when the ledger lacks a PIN, and only inside the date window.
    if (!pin) {
      const day = isoDateToDayNumber(expense.invoiceDate);
      let i = lowerBound(this.byDay, day - dateToleranceDays);
      while (i < this.byDay.length && this.byDay[i]!.day <= day + dateToleranceDays) {
        const p = this.byDay[i]!.purchase;
        found.set(p.id, p);
        i++;
      }
    }
    return [...found.values()];
  }
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function lowerBound(arr: readonly { day: number }[], target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid]!.day < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

interface Assignment {
  candidate: ScoredCandidate;
  /** True when the result must be reviewed regardless of score (resolved only after other matches). */
  forceReview: boolean;
  /** True when the best candidate for this expense was already taken by another expense. */
  fellBack: boolean;
}

/**
 * Reconciles ledger expenses against eTIMS purchase records.
 *
 * Steps: detect duplicates; generate and score candidates per expense; flag ambiguous expenses
 * (top two candidates too close to call); assign remaining pairs greedily by score, one-to-one;
 * give ambiguous expenses a second chance once other matches have claimed their purchases;
 * classify every expense and every leftover purchase.
 *
 * Only exact, issue-free matches are auto-matched. Everything else is a suggestion for review.
 */
export function reconcile(
  expenses: readonly ExpenseInput[],
  purchases: readonly PurchaseInput[],
  partialSettings: Partial<ReconciliationSettings> = {},
): ReconciliationOutput {
  const settings = resolveSettings(partialSettings);
  const purchaseById = new Map(purchases.map((p) => [p.id, p]));
  const duplicateExpenses = findDuplicates(expenses);
  const duplicatePurchases = findDuplicates(purchases);
  const index = new PurchaseIndex(purchases);
  const orderedExpenses = [...expenses].sort((a, b) => a.rowNumber - b.rowNumber);

  const candidates = new Map<string, ScoredCandidate[]>();
  for (const expense of orderedExpenses) {
    const scored = index
      .candidatesFor(expense, settings.dateToleranceDays)
      .map((p) => scorePair(expense, p, settings))
      .filter((c): c is ScoredCandidate => c != null && c.score >= settings.minimumSuggestionScore)
      .sort((a, b) => b.score - a.score || purchaseById.get(a.purchaseId)!.rowNumber - purchaseById.get(b.purchaseId)!.rowNumber);
    candidates.set(expense.id, scored);
  }

  // A repeated eTIMS record (same supplier and invoice as an earlier one) is not a genuine alternative
  // to its original: the expense matches the original and the repeat is reported as a duplicate.
  const isTooClose = (list: readonly ScoredCandidate[]) => {
    const ids = new Set(list.map((c) => c.purchaseId));
    const distinct = list.filter((c) => {
      const original = duplicatePurchases.get(c.purchaseId);
      return original == null || !ids.has(original);
    });
    return distinct.length >= 2 && distinct[0]!.score - distinct[1]!.score < settings.ambiguityMargin;
  };

  const ambiguous = new Set(orderedExpenses.filter((e) => isTooClose(candidates.get(e.id)!)).map((e) => e.id));
  const expenseRow = new Map(orderedExpenses.map((e) => [e.id, e.rowNumber]));

  // Pass 1: greedy one-to-one assignment by descending score among unambiguous expenses.
  const pairs: { expenseId: string; candidate: ScoredCandidate; rank: number }[] = [];
  for (const expense of orderedExpenses) {
    if (ambiguous.has(expense.id)) continue;
    candidates.get(expense.id)!.forEach((candidate, rank) => pairs.push({ expenseId: expense.id, candidate, rank }));
  }
  pairs.sort(
    (a, b) =>
      b.candidate.score - a.candidate.score ||
      expenseRow.get(a.expenseId)! - expenseRow.get(b.expenseId)! ||
      purchaseById.get(a.candidate.purchaseId)!.rowNumber - purchaseById.get(b.candidate.purchaseId)!.rowNumber,
  );
  const assigned = new Map<string, Assignment>();
  const taken = new Set<string>();
  for (const { expenseId, candidate, rank } of pairs) {
    if (assigned.has(expenseId) || taken.has(candidate.purchaseId)) continue;
    assigned.set(expenseId, { candidate, forceReview: rank > 0, fellBack: rank > 0 });
    taken.add(candidate.purchaseId);
  }

  // Pass 2: ambiguous expenses may become decidable once other expenses have claimed purchases.
  const stillAmbiguous = new Map<string, ScoredCandidate[]>();
  for (const expense of orderedExpenses) {
    if (!ambiguous.has(expense.id)) continue;
    const free = candidates.get(expense.id)!.filter((c) => !taken.has(c.purchaseId));
    if (free.length === 0) continue;
    if (isTooClose(free)) {
      stillAmbiguous.set(expense.id, free);
      continue;
    }
    assigned.set(expense.id, { candidate: free[0]!, forceReview: true, fellBack: false });
    taken.add(free[0]!.purchaseId);
  }

  const results: MatchOutcome[] = [];
  for (const expense of orderedExpenses) {
    const assignment = assigned.get(expense.id);
    const isDuplicate = duplicateExpenses.has(expense.id);
    if (assignment) {
      const purchase = purchaseById.get(assignment.candidate.purchaseId)!;
      results.push(matchedOutcome(expense, purchase, assignment, settings, isDuplicate, duplicatePurchases.has(purchase.id)));
    } else {
      const options = stillAmbiguous.get(expense.id);
      const hadCandidates = candidates.get(expense.id)!.length > 0;
      results.push(unmatchedExpenseOutcome(expense, options ?? null, hadCandidates, isDuplicate));
    }
  }
  for (const purchase of [...purchases].sort((a, b) => a.rowNumber - b.rowNumber)) {
    if (!taken.has(purchase.id)) results.push(unmatchedPurchaseOutcome(purchase, settings, duplicatePurchases.has(purchase.id)));
  }

  return { results, summary: summarize(results, expenses, purchases) };
}

/**
 * Outcome for a pair linked by a reviewer. Field checks are still evaluated and recorded; the result
 * counts as matched unless a blocking issue (amount, supplier PIN or buyer PIN) means documents need correcting.
 */
export function manualMatchOutcome(
  expense: ExpenseInput,
  purchase: PurchaseInput,
  partialSettings: Partial<ReconciliationSettings>,
  flags: { duplicateExpense: boolean; duplicatePurchase: boolean },
): MatchOutcome {
  const settings = resolveSettings(partialSettings);
  const candidate = evaluatePair(expense, purchase, settings);
  const base = matchedOutcome(expense, purchase, { candidate, forceReview: true, fellBack: false }, settings, flags.duplicateExpense, flags.duplicatePurchase);
  const issues = base.issues.filter((i) => i !== 'CANDIDATE_ALREADY_MATCHED');
  const category: Category = hasBlockingIssue(issues) ? 'review' : 'matched';
  return {
    ...base,
    issues,
    category,
    status: 'manually_matched',
    matchType: 'manual',
    explanation: [
      `Manually matched by a reviewer to eTIMS invoice ${purchase.invoiceNumber ?? '(no number)'} (row ${purchase.rowNumber}); field agreement ${candidate.score}%.`,
      ...candidate.checks.map((c) => c.detail),
    ].join(' '),
    recommendedAction: recommendAction(category, issues),
    followUpType: followUpFor(category, issues),
  };
}

function buyerPinMismatch(purchase: PurchaseInput, settings: ReconciliationSettings): boolean {
  const client = normalizePin(settings.clientPin);
  const buyer = normalizePin(purchase.buyerPin);
  return client != null && buyer != null && client !== buyer;
}

function matchedOutcome(
  expense: ExpenseInput,
  purchase: PurchaseInput,
  assignment: Assignment,
  settings: ReconciliationSettings,
  duplicateExpense: boolean,
  duplicatePurchase: boolean,
): MatchOutcome {
  const { candidate } = assignment;
  const byField = Object.fromEntries(candidate.checks.map((c) => [c.field, c])) as Record<string, (typeof candidate.checks)[number]>;
  const pin = byField.supplierPin!;
  const invoice = byField.invoiceNumber!;
  const amount = byField.amount!;
  const date = byField.invoiceDate!;
  const name = byField.supplierName!;

  const issues: IssueCode[] = [];
  if (pin.outcome === 'mismatch') issues.push('SUPPLIER_PIN_MISMATCH');
  if (normalizePin(expense.supplierPin) == null) issues.push('MISSING_SUPPLIER_PIN');
  else if (!isPlausibleKraPin(expense.supplierPin)) issues.push('INVALID_SUPPLIER_PIN');
  if (invoice.outcome === 'similar') issues.push('INVOICE_NUMBER_VARIANT');
  if (invoice.outcome === 'mismatch') issues.push('INVOICE_NUMBER_MISMATCH');
  if (invoice.outcome === 'missing' && expense.invoiceNumber == null) issues.push('MISSING_INVOICE_NUMBER');
  if (amount.outcome === 'within_tolerance') issues.push('AMOUNT_WITHIN_TOLERANCE');
  if (amount.outcome === 'mismatch') issues.push('AMOUNT_MISMATCH');
  if (date.outcome === 'within_tolerance') issues.push('DATE_WITHIN_TOLERANCE');
  if (date.outcome === 'mismatch') issues.push('DATE_MISMATCH');
  if (name.outcome === 'mismatch') issues.push('SUPPLIER_NAME_DIFFERS');
  if (buyerPinMismatch(purchase, settings)) issues.push('BUYER_PIN_MISMATCH');
  if (duplicateExpense) issues.push('DUPLICATE_EXPENSE');
  if (duplicatePurchase) issues.push('DUPLICATE_PURCHASE');
  if (assignment.fellBack) issues.push('CANDIDATE_ALREADY_MATCHED');

  const isExact = pin.outcome === 'exact' && invoice.outcome === 'exact' && amount.outcome === 'exact' && date.outcome === 'exact';
  const invoiceAgrees = invoice.outcome === 'exact' || invoice.outcome === 'similar';
  const matchType: MatchType = isExact ? 'exact' : pin.outcome === 'exact' && invoiceAgrees ? 'tolerance' : 'fuzzy';
  // A supplier-name difference alone does not block an exact match: trading and registered names often differ.
  const blocking = issues.filter((i) => i !== 'SUPPLIER_NAME_DIFFERS');
  const autoMatch = isExact && !assignment.forceReview && blocking.length === 0;
  const category: Category = autoMatch ? 'matched' : 'review';

  const lead = autoMatch
    ? `Matched to eTIMS invoice ${purchase.invoiceNumber ?? '(no number)'} (row ${purchase.rowNumber}).`
    : `Suggested match to eTIMS invoice ${purchase.invoiceNumber ?? '(no number)'} (row ${purchase.rowNumber}) with ${candidate.score}% confidence. Requires review.`;
  const notes: string[] = [];
  if (assignment.fellBack) notes.push('A stronger candidate was already matched to another expense.');
  if (assignment.forceReview && !assignment.fellBack) notes.push('Assigned after other candidates were matched elsewhere.');
  if (issues.includes('BUYER_PIN_MISMATCH')) notes.push(`The buyer PIN on the eTIMS invoice (${normalizePin(purchase.buyerPin)}) is not the client's PIN.`);
  if (duplicateExpense) notes.push('This ledger entry repeats an earlier entry.');
  if (duplicatePurchase) notes.push('This eTIMS invoice repeats an earlier record.');

  return {
    expenseId: expense.id,
    purchaseId: purchase.id,
    category,
    status: autoMatch ? 'auto_matched' : 'suggested',
    matchType,
    confidence: candidate.score,
    checks: candidate.checks,
    issues,
    explanation: [lead, ...candidate.checks.map((c) => c.detail), ...notes].join(' '),
    recommendedAction: recommendAction(category, issues),
    followUpType: followUpFor(category, issues),
    alternatives: [],
    amountDifferenceCents: expense.amountCents - purchase.amountCents,
    dateDifferenceDays: isoDateToDayNumber(expense.invoiceDate) - isoDateToDayNumber(purchase.invoiceDate),
  };
}

function unmatchedExpenseOutcome(
  expense: ExpenseInput,
  ambiguousOptions: ScoredCandidate[] | null,
  hadCandidates: boolean,
  duplicate: boolean,
): MatchOutcome {
  const issues: IssueCode[] = [];
  const pin = normalizePin(expense.supplierPin);
  if (ambiguousOptions) issues.push('AMBIGUOUS_MATCH');
  else issues.push('NOT_FOUND_IN_ETIMS');
  if (pin == null) issues.push('MISSING_SUPPLIER_PIN', 'POSSIBLE_NON_ETIMS');
  else if (!isPlausibleKraPin(pin)) issues.push('INVALID_SUPPLIER_PIN');
  if (expense.invoiceNumber == null) issues.push('MISSING_INVOICE_NUMBER');
  if (duplicate) issues.push('DUPLICATE_EXPENSE');
  if (!ambiguousOptions && hadCandidates) issues.push('CANDIDATE_ALREADY_MATCHED');

  // Complete, well-formed entries that are simply absent from eTIMS are actionable: they go to review
  // with a supplier follow-up. Anything we cannot reason about reliably is unresolved.
  const completeButMissing =
    !ambiguousOptions && !duplicate && !hadCandidates && pin != null && isPlausibleKraPin(pin) && expense.invoiceNumber != null;
  const category: Category = completeButMissing ? 'review' : 'unresolved';

  let explanation: string;
  if (ambiguousOptions) {
    explanation = `${ambiguousOptions.length} eTIMS records match this expense with similar confidence (${ambiguousOptions
      .slice(0, 3)
      .map((o) => `${o.score}%`)
      .join(', ')}). The engine will not choose between them.`;
  } else if (hadCandidates) {
    explanation = 'Every eTIMS record that fits this expense is already matched to another ledger entry.';
  } else {
    explanation = 'No eTIMS purchase record was found with this supplier and invoice, or with a matching amount and date.';
  }
  if (pin == null) explanation += ' The ledger entry has no supplier PIN.';
  else if (!isPlausibleKraPin(pin)) explanation += ` The supplier PIN "${pin}" does not have the expected KRA PIN format.`;
  if (expense.invoiceNumber == null) explanation += ' The ledger entry has no invoice number.';
  if (duplicate) explanation += ' This ledger entry repeats an earlier entry.';

  return {
    expenseId: expense.id,
    purchaseId: null,
    category,
    status: ambiguousOptions ? 'ambiguous' : 'unmatched',
    matchType: 'none',
    confidence: 0,
    checks: [],
    issues,
    explanation,
    recommendedAction: recommendAction(category, issues),
    followUpType: followUpFor(category, issues),
    alternatives: (ambiguousOptions ?? []).slice(0, MAX_ALTERNATIVES).map((o) => ({ purchaseId: o.purchaseId, score: o.score })),
    amountDifferenceCents: null,
    dateDifferenceDays: null,
  };
}

function unmatchedPurchaseOutcome(purchase: PurchaseInput, settings: ReconciliationSettings, duplicate: boolean): MatchOutcome {
  const issues: IssueCode[] = ['PURCHASE_NOT_IN_LEDGER'];
  if (duplicate) issues.push('DUPLICATE_PURCHASE');
  if (buyerPinMismatch(purchase, settings)) issues.push('BUYER_PIN_MISMATCH');
  let explanation = 'This eTIMS purchase record has no corresponding entry in the expense ledger.';
  if (duplicate) explanation += ' It repeats an earlier eTIMS record.';
  if (issues.includes('BUYER_PIN_MISMATCH')) explanation += ' Its buyer PIN is not the client\'s PIN, so it may belong to another business.';
  return {
    expenseId: null,
    purchaseId: purchase.id,
    category: 'unmatched_purchase',
    status: 'unmatched',
    matchType: 'none',
    confidence: 0,
    checks: [],
    issues,
    explanation,
    recommendedAction: recommendAction('unmatched_purchase', issues),
    followUpType: null,
    alternatives: [],
    amountDifferenceCents: null,
    dateDifferenceDays: null,
  };
}

export function summarize(
  results: readonly MatchOutcome[],
  expenses: readonly ExpenseInput[],
  purchases: readonly PurchaseInput[],
): ReconciliationSummary {
  const expenseAmount = new Map(expenses.map((e) => [e.id, e.amountCents]));
  const purchaseAmount = new Map(purchases.map((p) => [p.id, p.amountCents]));
  const summary: ReconciliationSummary = {
    totalExpenses: expenses.length,
    totalPurchases: purchases.length,
    matched: 0,
    review: 0,
    unresolved: 0,
    unmatchedPurchases: 0,
    matchedAmountCents: 0,
    reviewAmountCents: 0,
    unresolvedAmountCents: 0,
    unmatchedPurchaseAmountCents: 0,
  };
  for (const r of results) {
    const amount = r.expenseId ? expenseAmount.get(r.expenseId) ?? 0 : 0;
    switch (r.category) {
      case 'matched':
        summary.matched++;
        summary.matchedAmountCents += amount;
        break;
      case 'review':
        summary.review++;
        summary.reviewAmountCents += amount;
        break;
      case 'unresolved':
        summary.unresolved++;
        summary.unresolvedAmountCents += amount;
        break;
      case 'unmatched_purchase':
        summary.unmatchedPurchases++;
        summary.unmatchedPurchaseAmountCents += r.purchaseId ? purchaseAmount.get(r.purchaseId) ?? 0 : 0;
        break;
    }
  }
  return summary;
}
