/** Cell value as read from CSV (always string) or XLSX (string, number, boolean or Date). */
export type CellValue = string | number | boolean | Date | null;

export type DateFormat = 'auto' | 'DD/MM/YYYY' | 'MM/DD/YYYY' | 'YYYY-MM-DD';

export class ValueError extends Error {}

export function cellToString(value: CellValue): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value).trim();
  return text.length === 0 ? null : text;
}

/**
 * Parses a money value into integer cents. Accepts "12,500.50", "KES 12500", "Ksh 1,200",
 * "(1,200.00)" for negatives, and numeric XLSX cells. Rejects anything else rather than guessing.
 */
export function parseAmountToCents(value: CellValue): number {
  if (value == null || value === '') throw new ValueError('Amount is empty');
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ValueError('Amount is not a finite number');
    return Math.round(value * 100);
  }
  if (typeof value !== 'string') throw new ValueError('Amount is not a number');
  let text = value.trim().replace(/^(kes|ksh|kshs)\.?\s*/i, '').replace(/\s*(kes|ksh|kshs)$/i, '');
  let negative = false;
  if (/^\(.*\)$/.test(text)) {
    negative = true;
    text = text.slice(1, -1);
  }
  if (text.startsWith('-')) {
    negative = !negative;
    text = text.slice(1);
  }
  text = text.replace(/[,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(text)) throw new ValueError(`"${value}" is not a valid amount`);
  const [whole, fraction = ''] = text.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) throw new ValueError('Amount is too large');
  return negative ? -cents : cents;
}

function toIso(year: number, month: number, day: number, raw: string): string {
  if (year < 1900 || year > 2100) throw new ValueError(`"${raw}" has an implausible year`);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    throw new ValueError(`"${raw}" is not a real calendar date`);
  }
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Excel stores dates as days since 1899-12-30 (accounting for the 1900 leap-year bug). */
function fromExcelSerial(serial: number): string {
  const ms = Math.round((serial - 25569) * 86_400_000);
  const d = new Date(ms);
  return toIso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), String(serial));
}

/**
 * Parses a date into YYYY-MM-DD. Slash or dash dates are read using the chosen format;
 * "auto" assumes day-first (the Kenyan convention) unless the first part is a 4-digit year.
 */
export function parseDate(value: CellValue, format: DateFormat = 'auto'): string {
  if (value == null || value === '') throw new ValueError('Date is empty');
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new ValueError('Date is invalid');
    return toIso(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate(), value.toISOString());
  }
  if (typeof value === 'number') {
    if (value > 20000 && value < 80000) return fromExcelSerial(value);
    throw new ValueError(`"${value}" is not a recognisable date`);
  }
  const raw = String(value).trim();
  const isoMatch = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/.exec(raw);
  if (isoMatch && (format === 'auto' || format === 'YYYY-MM-DD')) {
    return toIso(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]), raw);
  }
  const dmy = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:\s.*)?$/.exec(raw);
  if (dmy && format !== 'YYYY-MM-DD') {
    const a = Number(dmy[1]);
    const b = Number(dmy[2]);
    let year = Number(dmy[3]);
    if (dmy[3]!.length === 2) year += 2000;
    return format === 'MM/DD/YYYY' ? toIso(year, a, b, raw) : toIso(year, b, a, raw);
  }
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const named = /^(\d{1,2})[\s-]([A-Za-z]{3,9})[\s-](\d{4})$/.exec(raw);
  if (named) {
    const month = months.indexOf(named[2]!.slice(0, 3).toLowerCase()) + 1;
    if (month > 0) return toIso(Number(named[3]), month, Number(named[1]), raw);
  }
  throw new ValueError(`"${raw}" is not a recognisable date for format ${format}`);
}
