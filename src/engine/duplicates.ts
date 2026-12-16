import { invoiceLooseKey, normalizePin, normalizeSupplierName } from './normalize.js';

interface DuplicateCandidate {
  id: string;
  rowNumber: number;
  supplierName: string;
  supplierPin: string | null;
  invoiceNumber: string | null;
  invoiceDate: string;
  amountCents: number;
}

function duplicateKey(record: DuplicateCandidate): string {
  const supplier = normalizePin(record.supplierPin) ?? `name:${normalizeSupplierName(record.supplierName)}`;
  const invoice = invoiceLooseKey(record.invoiceNumber);
  // Without an invoice number, fall back to supplier + date + amount, which still catches double entry.
  return invoice != null
    ? `${supplier}|inv:${invoice}`
    : `${supplier}|date:${record.invoiceDate}|amt:${record.amountCents}`;
}

/**
 * Returns the IDs of records that repeat an earlier record (same supplier and invoice).
 * The first occurrence, by row number, is not flagged; every later occurrence is.
 */
export function findDuplicates<T extends DuplicateCandidate>(records: readonly T[]): Map<string, string> {
  const firstSeen = new Map<string, T>();
  const duplicates = new Map<string, string>();
  const ordered = [...records].sort((a, b) => a.rowNumber - b.rowNumber);
  for (const record of ordered) {
    const key = duplicateKey(record);
    const first = firstSeen.get(key);
    if (first) duplicates.set(record.id, first.id);
    else firstSeen.set(key, record);
  }
  return duplicates;
}
