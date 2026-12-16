/**
 * CSV writing with spreadsheet formula-injection protection (CWE-1236).
 * Any cell beginning with = + - @ tab or carriage return is prefixed with a single quote
 * so Excel, LibreOffice and Google Sheets treat it as text.
 */
const DANGEROUS_PREFIX = /^[=+\-@\t\r]/;

/** Byte-order mark so Excel opens UTF-8 CSV correctly. */
const BOM = String.fromCharCode(0xfeff);
const CRLF = String.fromCharCode(13, 10);

export function sanitizeCell(value: unknown): string {
  if (value == null) return '';
  let text = String(value);
  // Plain negative numbers are safe and must stay numeric for accountants.
  const isPlainNumber = typeof value === 'number' || /^-?\d+(\.\d+)?$/.test(text);
  if (!isPlainNumber && DANGEROUS_PREFIX.test(text)) text = `'${text}`;
  return text;
}

function quote(text: string): string {
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(headers: readonly string[], rows: readonly unknown[][]): string {
  const lines = [headers.map((h) => quote(sanitizeCell(h))).join(',')];
  for (const row of rows) lines.push(row.map((v) => quote(sanitizeCell(v))).join(','));
  return BOM + lines.join(CRLF) + CRLF;
}

export const centsToDecimal = (cents: number | null | undefined) => (cents == null ? '' : (cents / 100).toFixed(2));
