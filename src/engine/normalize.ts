import type { IsoDate } from './types.js';

/**
 * KRA PIN shape: one letter, nine digits, one letter (e.g. P051234567X, A001234567B).
 * This is a format check only. It does not prove that a PIN is registered or valid with KRA.
 */
const KRA_PIN_PATTERN = /^[A-Z]\d{9}[A-Z]$/;

export function normalizePin(pin: string | null | undefined): string | null {
  if (pin == null) return null;
  const cleaned = pin.replace(/\s+/g, '').toUpperCase();
  return cleaned.length === 0 ? null : cleaned;
}

export function isPlausibleKraPin(pin: string | null | undefined): boolean {
  const normalized = normalizePin(pin);
  return normalized != null && KRA_PIN_PATTERN.test(normalized);
}

/** Uppercase, trimmed, internal whitespace collapsed. Used for "exact" invoice comparisons. */
export function normalizeInvoice(invoice: string | null | undefined): string | null {
  if (invoice == null) return null;
  const cleaned = invoice.trim().replace(/\s+/g, ' ').toUpperCase();
  return cleaned.length === 0 ? null : cleaned;
}

/**
 * Loose invoice key: alphanumerics only, leading zeros removed from each digit run.
 * "INV-00123" and "inv 123" share the key "INV123".
 */
export function invoiceLooseKey(invoice: string | null | undefined): string | null {
  const normalized = normalizeInvoice(invoice);
  if (normalized == null) return null;
  const alnum = normalized.replace(/[^A-Z0-9]/g, '');
  const key = alnum.replace(/\d+/g, (digits) => digits.replace(/^0+(?=\d)/, ''));
  return key.length === 0 ? null : key;
}

const LEGAL_SUFFIXES = new Set([
  'ltd',
  'limited',
  'plc',
  'llp',
  'llc',
  'inc',
  'co',
  'company',
  'the',
  'and',
]);

/** Lowercase, punctuation removed, common legal-form words dropped. */
export function normalizeSupplierName(name: string | null | undefined): string {
  if (name == null) return '';
  const tokens = name
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 0 && !LEGAL_SUFFIXES.has(t));
  return tokens.join(' ');
}

const DAY_MS = 86_400_000;

export function isoDateToDayNumber(date: IsoDate): number {
  const [y, m, d] = date.split('-').map(Number);
  return Math.floor(Date.UTC(y!, (m ?? 1) - 1, d ?? 1) / DAY_MS);
}

export function daysBetween(a: IsoDate, b: IsoDate): number {
  return Math.abs(isoDateToDayNumber(a) - isoDateToDayNumber(b));
}
