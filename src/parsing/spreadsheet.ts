import ExcelJS from 'exceljs';
import Papa from 'papaparse';
import type { CellValue } from './values.js';

export type SpreadsheetFormat = 'csv' | 'xlsx';

export interface ParsedSheet {
  headers: string[];
  /** Data rows keyed by header. `rowNumber` is the 1-based row in the source file. */
  rows: { rowNumber: number; values: Record<string, CellValue> }[];
}

export class SpreadsheetError extends Error {}

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];

/** Detects the format from file content, not from the client-supplied name or MIME type. */
export function detectFormat(buffer: Buffer, filename: string): SpreadsheetFormat {
  const isZip = ZIP_MAGIC.every((b, i) => buffer[i] === b);
  const lower = filename.toLowerCase();
  if (isZip && lower.endsWith('.xlsx')) return 'xlsx';
  if (!isZip && lower.endsWith('.csv')) {
    // Reject binary content posing as CSV.
    const sample = buffer.subarray(0, 4096);
    if (sample.includes(0)) throw new SpreadsheetError('The file does not look like a text CSV file.');
    return 'csv';
  }
  throw new SpreadsheetError('Only .csv and .xlsx files are supported, and the file content must match its extension.');
}

function uniqueHeaders(raw: unknown[]): string[] {
  const seen = new Map<string, number>();
  return raw.map((h, i) => {
    let name = String(h ?? '').trim() || `Column ${i + 1}`;
    const count = seen.get(name) ?? 0;
    seen.set(name, count + 1);
    if (count > 0) name = `${name} (${count + 1})`;
    return name;
  });
}

function isBlankRow(values: Record<string, CellValue>): boolean {
  return Object.values(values).every((v) => v == null || (typeof v === 'string' && v.trim() === ''));
}

function parseCsv(buffer: Buffer, maxRows: number): ParsedSheet {
  let text = buffer.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const parsed = Papa.parse<string[]>(text, { skipEmptyLines: false });
  if (parsed.errors.some((e) => e.type === 'Quotes')) {
    throw new SpreadsheetError(`The CSV file has unbalanced quotes near row ${(parsed.errors[0]?.row ?? 0) + 1}.`);
  }
  const data = parsed.data;
  const headerIndex = data.findIndex((row) => row.some((c) => c.trim() !== ''));
  if (headerIndex === -1) throw new SpreadsheetError('The file is empty.');
  const headers = uniqueHeaders(data[headerIndex]!);
  const rows: ParsedSheet['rows'] = [];
  for (let i = headerIndex + 1; i < data.length; i++) {
    const values: Record<string, CellValue> = {};
    headers.forEach((h, j) => (values[h] = data[i]![j] ?? null));
    if (isBlankRow(values)) continue;
    rows.push({ rowNumber: i + 1, values });
    if (rows.length > maxRows) throw new SpreadsheetError(`The file has more than ${maxRows} data rows.`);
  }
  return { headers, rows };
}

function excelCell(value: ExcelJS.CellValue): CellValue {
  if (value == null) return null;
  if (value instanceof Date || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'object') {
    // Formula cells: use the cached result only. Formulas are never evaluated.
    if ('result' in value) return excelCell(value.result as ExcelJS.CellValue);
    if ('richText' in value) return value.richText.map((r) => r.text).join('');
    if ('text' in value) return String(value.text);
    if ('error' in value) return null;
  }
  return String(value);
}

async function parseXlsx(buffer: Buffer, maxRows: number): Promise<ParsedSheet> {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  } catch {
    throw new SpreadsheetError('The XLSX file could not be read. It may be corrupted or password-protected.');
  }
  const sheet = workbook.worksheets.find((ws) => ws.actualRowCount > 0);
  if (!sheet) throw new SpreadsheetError('The workbook has no data.');
  if (sheet.actualRowCount > maxRows + 1) throw new SpreadsheetError(`The file has more than ${maxRows} data rows.`);

  let headers: string[] | null = null;
  let columnCount = 0;
  const rows: ParsedSheet['rows'] = [];
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    const cells: CellValue[] = [];
    const width = headers ? columnCount : row.cellCount;
    for (let c = 1; c <= width; c++) cells.push(excelCell(row.getCell(c).value));
    if (!headers) {
      headers = uniqueHeaders(cells);
      columnCount = headers.length;
      return;
    }
    const values: Record<string, CellValue> = {};
    headers.forEach((h, j) => (values[h] = cells[j] ?? null));
    if (!isBlankRow(values)) rows.push({ rowNumber, values });
  });
  if (!headers) throw new SpreadsheetError('The workbook has no header row.');
  return { headers, rows };
}

export async function parseSpreadsheet(buffer: Buffer, format: SpreadsheetFormat, maxRows: number): Promise<ParsedSheet> {
  const sheet = format === 'csv' ? parseCsv(buffer, maxRows) : await parseXlsx(buffer, maxRows);
  if (sheet.rows.length === 0) throw new SpreadsheetError('The file has a header row but no data rows.');
  return sheet;
}
