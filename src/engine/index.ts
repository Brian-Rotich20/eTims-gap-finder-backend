export * from './types.js';
export { reconcile, resolveSettings, summarize, manualMatchOutcome } from './reconcile.js';
export const ENGINE_VERSION = '1.0.0';
export { scorePair, evaluatePair, formatKes, WEIGHTS } from './scoring.js';
export { findDuplicates } from './duplicates.js';
export { recommendAction, followUpFor, hasBlockingIssue, BLOCKING_ISSUES } from './actions.js';
export {
  normalizePin,
  normalizeInvoice,
  invoiceLooseKey,
  normalizeSupplierName,
  isPlausibleKraPin,
  daysBetween,
} from './normalize.js';
export { supplierNameSimilarity, diceCoefficient, tokenJaccard, tokenContainment, levenshtein } from './similarity.js';
export { ISSUE_LABELS, CATEGORY_LABELS } from './labels.js';
