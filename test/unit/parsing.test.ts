import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { sanitizeCell, toCsv } from '../../src/lib/csv.js';
import { applyMapping, MappingError, suggestMapping, validateMapping } from '../../src/parsing/mapping.js';
import { detectFormat, parseSpreadsheet, SpreadsheetError } from '../../src/parsing/spreadsheet.js';
import { parseAmountToCents, parseDate, ValueError } from '../../src/parsing/values.js';

describe('values', () => {
  it('parses Kenyan-formatted amounts into integer cents', () => {
    expect(parseAmountToCents('12,760.00')).toBe(1_276_000);
    expect(parseAmountToCents('KES 1,200')).toBe(120_000);
    expect(parseAmountToCents('Ksh. 99.5')).toBe(9_950);
    expect(parseAmountToCents('(1,200.00)')).toBe(-120_000);
    expect(parseAmountToCents(41180.5)).toBe(4_118_050);
    expect(() => parseAmountToCents('12.345')).toThrow(ValueError);
    expect(() => parseAmountToCents('abc')).toThrow(ValueError);
    expect(() => parseAmountToCents('')).toThrow(ValueError);
  });

  it('parses dates day-first by default and validates calendars', () => {
    expect(parseDate('03/09/2026')).toBe('2026-09-03');
    expect(parseDate('03/09/2026', 'MM/DD/YYYY')).toBe('2026-03-09');
    expect(parseDate('2026-09-03')).toBe('2026-09-03');
    expect(parseDate('3-Sep-2026')).toBe('2026-09-03');
    expect(parseDate(46268)).toBe('2026-09-03');
    expect(() => parseDate('31/02/2026')).toThrow(/not a real calendar date/);
    expect(() => parseDate('yesterday')).toThrow(ValueError);
  });
});

describe('spreadsheet detection and parsing', () => {
  it('detects format from content, not only the extension', () => {
    expect(detectFormat(Buffer.from('a,b\n1,2'), 'x.csv')).toBe('csv');
    expect(() => detectFormat(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0]), 'x.csv')).toThrow(SpreadsheetError);
    expect(() => detectFormat(Buffer.from('a,b'), 'x.xlsx')).toThrow(SpreadsheetError);
    expect(() => detectFormat(Buffer.from('a,b'), 'x.exe')).toThrow(SpreadsheetError);
  });

  it('parses CSV with BOM, blank rows and duplicate headers', async () => {
    const csv = '﻿Supplier,Amount,Amount\nA,1,2\n,,\nB,3,4\n';
    const sheet = await parseSpreadsheet(Buffer.from(csv), 'csv', 100);
    expect(sheet.headers).toEqual(['Supplier', 'Amount', 'Amount (2)']);
    expect(sheet.rows.map((r) => r.rowNumber)).toEqual([2, 4]);
  });

  it('enforces the row limit and rejects header-only files', async () => {
    await expect(parseSpreadsheet(Buffer.from('a\n1\n2\n3\n'), 'csv', 2)).rejects.toThrow(/more than 2/);
    await expect(parseSpreadsheet(Buffer.from('a,b\n'), 'csv', 10)).rejects.toThrow(/no data rows/);
  });

  it('reads XLSX cached formula results without evaluating formulas', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Sheet1');
    ws.addRow(['Supplier', 'Date', 'Amount']);
    ws.addRow(['Nuru Electricals', new Date(Date.UTC(2026, 8, 25)), 21460]);
    ws.getCell('C3').value = { formula: 'C2*2', result: 42920 };
    ws.getCell('A3').value = 'Nuru Electricals';
    ws.getCell('B3').value = new Date(Date.UTC(2026, 8, 26));
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    expect(detectFormat(buffer, 'ledger.xlsx')).toBe('xlsx');
    const sheet = await parseSpreadsheet(buffer, 'xlsx', 100);
    expect(sheet.rows[1]!.values.Amount).toBe(42920);
  });
});

describe('column mapping', () => {
  const headers = ['Date', 'Supplier', 'Supplier KRA PIN', 'Supplier Invoice No', 'Amount (KES)', 'Details'];

  it('suggests mappings from common header names', () => {
    expect(suggestMapping(headers, 'expenses')).toMatchObject({
      invoiceDate: 'Date',
      supplierName: 'Supplier',
      supplierPin: 'Supplier KRA PIN',
      invoiceNumber: 'Supplier Invoice No',
      amount: 'Amount (KES)',
    });
  });

  it('rejects missing required fields, unknown columns and double use', () => {
    expect(() => validateMapping(headers, 'expenses', { supplierName: 'Supplier' })).toThrow(MappingError);
    expect(() => validateMapping(headers, 'expenses', { supplierName: 'Nope', invoiceDate: 'Date', amount: 'Amount (KES)' })).toThrow(/does not exist/);
    expect(() => validateMapping(headers, 'expenses', { supplierName: 'Supplier', invoiceDate: 'Date', amount: 'Supplier' })).toThrow(/more than one/);
    expect(() => validateMapping(headers, 'purchases', { supplierName: 'Supplier', invoiceDate: 'Date', amount: 'Amount (KES)' })).toThrow(/Supplier KRA PIN/);
  });

  it('skips malformed rows and reports them with row numbers', () => {
    const sheet = {
      headers,
      rows: [
        { rowNumber: 2, values: { Date: '03/09/2026', Supplier: 'A Ltd', 'Supplier KRA PIN': 'p051234567a', 'Supplier Invoice No': 'I-1', 'Amount (KES)': '100', Details: null } },
        { rowNumber: 3, values: { Date: 'soon', Supplier: 'B Ltd', 'Supplier KRA PIN': null, 'Supplier Invoice No': null, 'Amount (KES)': 'ten', Details: null } },
        { rowNumber: 4, values: { Date: '04/09/2026', Supplier: '  ', 'Supplier KRA PIN': null, 'Supplier Invoice No': null, 'Amount (KES)': '5', Details: null } },
      ],
    };
    const { records, errors } = applyMapping(sheet, 'expenses', suggestMapping(headers, 'expenses'), 'auto');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ supplierPin: 'P051234567A', amountCents: 10_000, invoiceDate: '2026-09-03' });
    expect(errors.map((e) => [e.rowNumber, e.field])).toEqual([
      [3, 'invoiceDate'],
      [3, 'amount'],
      [4, 'supplierName'],
    ]);
  });
});

describe('CSV export safety', () => {
  it('neutralises spreadsheet formula injection but keeps negative numbers numeric', () => {
    expect(sanitizeCell('=HYPERLINK("http://evil")')).toBe('\'=HYPERLINK("http://evil")');
    expect(sanitizeCell('+254700000000')).toBe("'+254700000000");
    expect(sanitizeCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(sanitizeCell('-1200.50')).toBe('-1200.50');
    expect(sanitizeCell(-5)).toBe('-5');
    expect(sanitizeCell(null)).toBe('');
  });

  it('quotes commas, quotes and newlines', () => {
    const csv = toCsv(['a', 'b'], [['x,y', 'say "hi"\nthere']]);
    expect(csv).toContain('"x,y","say ""hi""\nthere"');
    expect(csv.charCodeAt(0)).toBe(0xfeff);
  });
});
