import type { Category, FollowUpType, IssueCode } from './types.js';

/**
 * Recommended next actions. These describe reconciliation work for the accountant.
 * They are not tax advice and never state that an expense is or is not deductible.
 */
export function recommendAction(category: Category, issues: readonly IssueCode[]): string {
  const has = (code: IssueCode) => issues.includes(code);

  if (category === 'unmatched_purchase') {
    if (has('DUPLICATE_PURCHASE')) return 'Check whether this eTIMS invoice was transmitted twice and ask the supplier to cancel the duplicate if so.';
    return 'Confirm whether this eTIMS purchase should be recorded in the client\'s expense ledger.';
  }
  if (has('AMBIGUOUS_MATCH')) return 'Several eTIMS records fit this expense equally well. Select the correct record manually.';
  if (has('DUPLICATE_EXPENSE') && category !== 'matched') return 'Check whether this expense was recorded twice in the ledger.';
  if (has('BUYER_PIN_MISMATCH')) return 'Ask the supplier to correct the buyer PIN on the eTIMS invoice so it shows the client\'s PIN.';
  if (has('SUPPLIER_PIN_MISMATCH')) return 'Verify the supplier PIN in the ledger against the eTIMS invoice and correct whichever is wrong.';
  if (has('AMOUNT_MISMATCH')) return 'Compare the ledger amount with the eTIMS invoice; request a corrected invoice or credit note if the eTIMS amount is wrong.';
  if (has('DATE_MISMATCH') || has('INVOICE_NUMBER_MISMATCH')) return 'Confirm the invoice details with the supplier and correct the ledger or request an invoice correction.';
  if (has('NOT_FOUND_IN_ETIMS')) {
    if (has('MISSING_SUPPLIER_PIN') || has('INVALID_SUPPLIER_PIN') || has('POSSIBLE_NON_ETIMS')) {
      return 'Obtain the supplier\'s PIN and invoice, then confirm with the responsible accountant whether this expense needs non-eTIMS reporting.';
    }
    return 'Ask the supplier to issue or transmit this invoice through eTIMS, or obtain supporting documentation.';
  }
  if (category === 'review') return 'Review the suggested match and confirm or reject it.';
  return 'No action needed.';
}

/** Which supplier follow-up, if any, this result calls for. */
export function followUpFor(category: Category, issues: readonly IssueCode[]): FollowUpType | null {
  if (category === 'matched' && issues.length === 0) return null;
  if (category === 'unmatched_purchase' || issues.includes('AMBIGUOUS_MATCH')) return null;
  if (issues.includes('DUPLICATE_EXPENSE') && issues.includes('NOT_FOUND_IN_ETIMS')) return null;
  if (issues.includes('BUYER_PIN_MISMATCH')) return 'buyer_pin';
  if (issues.includes('AMOUNT_MISMATCH') || issues.includes('DATE_MISMATCH') || issues.includes('INVOICE_NUMBER_MISMATCH')) {
    return 'invoice_correction';
  }
  if (issues.includes('NOT_FOUND_IN_ETIMS')) {
    return issues.includes('MISSING_SUPPLIER_PIN') || issues.includes('INVALID_SUPPLIER_PIN')
      ? 'supporting_documents'
      : 'missing_invoice';
  }
  return null;
}

/** Issues that leave a confirmed match in review: the documents still need correcting. */
export const BLOCKING_ISSUES: readonly IssueCode[] = ['BUYER_PIN_MISMATCH', 'AMOUNT_MISMATCH', 'SUPPLIER_PIN_MISMATCH'];

export function hasBlockingIssue(issues: readonly IssueCode[]): boolean {
  return issues.some((i) => BLOCKING_ISSUES.includes(i));
}
