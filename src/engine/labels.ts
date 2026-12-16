import type { Category, IssueCode } from './types.js';

export const ISSUE_LABELS: Record<IssueCode, string> = {
  SUPPLIER_PIN_MISMATCH: 'Supplier PIN differs',
  MISSING_SUPPLIER_PIN: 'Supplier PIN missing in ledger',
  INVALID_SUPPLIER_PIN: 'Supplier PIN format invalid',
  MISSING_INVOICE_NUMBER: 'Invoice number missing in ledger',
  INVOICE_NUMBER_VARIANT: 'Invoice number formatted differently',
  INVOICE_NUMBER_MISMATCH: 'Invoice number differs',
  AMOUNT_WITHIN_TOLERANCE: 'Amount differs within tolerance',
  AMOUNT_MISMATCH: 'Amount differs',
  DATE_WITHIN_TOLERANCE: 'Date differs within tolerance',
  DATE_MISMATCH: 'Date differs',
  SUPPLIER_NAME_DIFFERS: 'Supplier name differs',
  BUYER_PIN_MISMATCH: "Buyer PIN is not the client's PIN",
  NOT_FOUND_IN_ETIMS: 'Not found in eTIMS records',
  AMBIGUOUS_MATCH: 'Several possible eTIMS matches',
  CANDIDATE_ALREADY_MATCHED: 'Best candidate matched elsewhere',
  DUPLICATE_EXPENSE: 'Possible duplicate ledger entry',
  DUPLICATE_PURCHASE: 'Possible duplicate eTIMS record',
  PURCHASE_NOT_IN_LEDGER: 'eTIMS purchase not in ledger',
  POSSIBLE_NON_ETIMS: 'Possible non-eTIMS supplier',
};

export const CATEGORY_LABELS: Record<Category, string> = {
  matched: 'Matched',
  review: 'At risk / requires review',
  unresolved: 'Unresolved',
  unmatched_purchase: 'eTIMS purchase not in ledger',
};
