/**
 * Types for the reconciliation engine.
 *
 * The engine is deliberately independent of the database and HTTP layers: it receives
 * plain records, returns plain results, and is fully deterministic for a given input.
 * Money is always handled as integer cents to avoid floating-point drift.
 */

/** Calendar date in ISO format, YYYY-MM-DD. */
export type IsoDate = string;

export interface ExpenseInput {
  id: string;
  rowNumber: number;
  supplierName: string;
  supplierPin: string | null;
  invoiceNumber: string | null;
  invoiceDate: IsoDate;
  amountCents: number;
}

export interface PurchaseInput {
  id: string;
  rowNumber: number;
  supplierName: string;
  supplierPin: string | null;
  invoiceNumber: string | null;
  invoiceDate: IsoDate;
  amountCents: number;
  /** Buyer PIN as recorded on the eTIMS invoice, when the export contains it. */
  buyerPin: string | null;
}

export interface ReconciliationSettings {
  /** Maximum difference in days for invoice dates to count as "within tolerance". */
  dateToleranceDays: number;
  /** Absolute amount tolerance in cents. */
  amountToleranceCents: number;
  /** Relative amount tolerance (percent of the larger amount). The larger of the two tolerances applies. */
  amountTolerancePercent: number;
  /** Supplier name similarity (0..1) at or above which names are treated as the same supplier. */
  nameSimilarityThreshold: number;
  /** If the best two candidates are within this many score points, the match is ambiguous. */
  ambiguityMargin: number;
  /** Candidates scoring below this are never suggested. */
  minimumSuggestionScore: number;
  /** The client's own KRA PIN, used to check the buyer PIN recorded on eTIMS invoices. */
  clientPin: string | null;
}

export const DEFAULT_SETTINGS: ReconciliationSettings = {
  dateToleranceDays: 3,
  amountToleranceCents: 100,
  amountTolerancePercent: 0,
  nameSimilarityThreshold: 0.85,
  ambiguityMargin: 5,
  minimumSuggestionScore: 40,
  clientPin: null,
};

export type Category = 'matched' | 'review' | 'unresolved' | 'unmatched_purchase';

export type MatchType = 'exact' | 'tolerance' | 'fuzzy' | 'manual' | 'none';

export type ResultStatus =
  | 'auto_matched'
  | 'suggested'
  | 'ambiguous'
  | 'unmatched'
  | 'confirmed'
  | 'rejected'
  | 'manually_matched'
  /** A purchase-only row whose purchase was later linked to an expense by a reviewer. */
  | 'linked';

export type IssueCode =
  | 'SUPPLIER_PIN_MISMATCH'
  | 'MISSING_SUPPLIER_PIN'
  | 'INVALID_SUPPLIER_PIN'
  | 'MISSING_INVOICE_NUMBER'
  | 'INVOICE_NUMBER_VARIANT'
  | 'INVOICE_NUMBER_MISMATCH'
  | 'AMOUNT_WITHIN_TOLERANCE'
  | 'AMOUNT_MISMATCH'
  | 'DATE_WITHIN_TOLERANCE'
  | 'DATE_MISMATCH'
  | 'SUPPLIER_NAME_DIFFERS'
  | 'BUYER_PIN_MISMATCH'
  | 'NOT_FOUND_IN_ETIMS'
  | 'AMBIGUOUS_MATCH'
  | 'CANDIDATE_ALREADY_MATCHED'
  | 'DUPLICATE_EXPENSE'
  | 'DUPLICATE_PURCHASE'
  | 'PURCHASE_NOT_IN_LEDGER'
  | 'POSSIBLE_NON_ETIMS';

export type FollowUpType = 'missing_invoice' | 'buyer_pin' | 'invoice_correction' | 'supporting_documents';

export type CheckField = 'supplierPin' | 'invoiceNumber' | 'invoiceDate' | 'amount' | 'supplierName';
export type CheckOutcome = 'exact' | 'within_tolerance' | 'similar' | 'mismatch' | 'missing';

export interface FieldCheck {
  field: CheckField;
  outcome: CheckOutcome;
  points: number;
  detail: string;
}

export interface ScoredCandidate {
  purchaseId: string;
  score: number;
  checks: FieldCheck[];
}

export interface AlternativeCandidate {
  purchaseId: string;
  score: number;
}

export interface MatchOutcome {
  expenseId: string | null;
  purchaseId: string | null;
  category: Category;
  status: ResultStatus;
  matchType: MatchType;
  /** 0..100. For unmatched rows this is 0. */
  confidence: number;
  checks: FieldCheck[];
  issues: IssueCode[];
  explanation: string;
  recommendedAction: string;
  followUpType: FollowUpType | null;
  alternatives: AlternativeCandidate[];
  amountDifferenceCents: number | null;
  dateDifferenceDays: number | null;
}

export interface ReconciliationSummary {
  totalExpenses: number;
  totalPurchases: number;
  matched: number;
  review: number;
  unresolved: number;
  unmatchedPurchases: number;
  matchedAmountCents: number;
  reviewAmountCents: number;
  unresolvedAmountCents: number;
  unmatchedPurchaseAmountCents: number;
}

export interface ReconciliationOutput {
  results: MatchOutcome[];
  summary: ReconciliationSummary;
}
