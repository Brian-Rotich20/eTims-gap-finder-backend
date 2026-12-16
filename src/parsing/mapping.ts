import type { ParsedSheet } from './spreadsheet.js';
import { cellToString, parseAmountToCents, parseDate, ValueError, type DateFormat } from './values.js';
import { normalizeSupplierName } from '../engine/normalize.js';

export type FileKind = 'expenses' | 'purchases';

export type MappableField =
  | 'supplierName'
  | 'supplierPin'
  | 'invoiceNumber'
  | 'invoiceDate'
  | 'amount'
  | 'vatAmount'
  | 'description'
  | 'reference'
  | 'buyerPin';

interface FieldDefinition {
  field: MappableField;
  label: string;
  required: boolean;
  /** Header names commonly seen for this field. Heuristics for suggestions only, not an official format. */
  synonyms: string[];
}

const COMMON: Record<string, FieldDefinition> = {
  supplierName: {
    field: 'supplierName',
    label: 'Supplier name',
    required: true,
    synonyms: ['supplier', 'supplier name', 'vendor', 'vendor name', 'payee', 'name of supplier', 'seller name', 'trader name'],
  },
  invoiceDate: {
    field: 'invoiceDate',
    label: 'Invoice date',
    required: true,
    synonyms: ['date', 'invoice date', 'inv date', 'transaction date', 'txn date', 'document date', 'bill date'],
  },
  amount: {
    field: 'amount',
    label: 'Invoice total (VAT inclusive)',
    required: true,
    synonyms: ['amount', 'total', 'total amount', 'gross amount', 'invoice amount', 'invoice total', 'amount incl vat', 'amount kes', 'value'],
  },
  vatAmount: {
    field: 'vatAmount',
    label: 'VAT amount',
    required: false,
    synonyms: ['vat', 'vat amount', 'tax', 'tax amount', 'vat kes'],
  },
};

export const FIELD_DEFINITIONS: Record<FileKind, FieldDefinition[]> = {
  expenses: [
    COMMON.supplierName!,
    { field: 'supplierPin', label: 'Supplier KRA PIN', required: false, synonyms: ['pin', 'kra pin', 'supplier pin', 'vendor pin', 'pin no', 'supplier kra pin'] },
    { field: 'invoiceNumber', label: 'Invoice number', required: false, synonyms: ['invoice', 'invoice no', 'invoice number', 'inv no', 'bill no', 'ref no', 'document no', 'supplier invoice no'] },
    COMMON.invoiceDate!,
    COMMON.amount!,
    COMMON.vatAmount!,
    { field: 'description', label: 'Description', required: false, synonyms: ['description', 'details', 'narration', 'memo', 'particulars', 'account'] },
    { field: 'reference', label: 'Ledger reference', required: false, synonyms: ['reference', 'ledger ref', 'voucher', 'voucher no', 'journal', 'entry no'] },
  ],
  purchases: [
    COMMON.supplierName!,
    { field: 'supplierPin', label: 'Supplier KRA PIN', required: true, synonyms: ['pin', 'supplier pin', 'seller pin', 'pin of supplier', 'supplier kra pin', 'trader pin'] },
    { field: 'invoiceNumber', label: 'Invoice number', required: true, synonyms: ['invoice no', 'invoice number', 'trader invoice no', 'cu invoice no', 'receipt no', 'invoice'] },
    COMMON.invoiceDate!,
    COMMON.amount!,
    COMMON.vatAmount!,
    { field: 'buyerPin', label: 'Buyer PIN', required: false, synonyms: ['buyer pin', 'customer pin', 'pin of buyer', 'purchaser pin'] },
  ],
};

export type ColumnMapping = Partial<Record<MappableField, string | null>>;

export interface MappedRecord {
  rowNumber: number;
  supplierName: string;
  supplierPin: string | null;
  invoiceNumber: string | null;
  invoiceDate: string;
  amountCents: number;
  vatCents: number | null;
  description: string | null;
  reference: string | null;
  buyerPin: string | null;
}

export interface RowError {
  rowNumber: number;
  field: MappableField | null;
  message: string;
}

export class MappingError extends Error {}

function headerKey(header: string): string {
  return header.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Suggests a mapping from header names. The user always confirms or edits it. */
export function suggestMapping(headers: readonly string[], kind: FileKind): ColumnMapping {
  const mapping: ColumnMapping = {};
  const used = new Set<string>();
  for (const def of FIELD_DEFINITIONS[kind]) {
    const synonyms = def.synonyms.map(headerKey);
    const exact = headers.find((h) => !used.has(h) && synonyms.includes(headerKey(h)));
    const partial = exact ?? headers.find((h) => !used.has(h) && synonyms.some((s) => s.length > 3 && headerKey(h).includes(s)));
    if (partial) {
      mapping[def.field] = partial;
      used.add(partial);
    }
  }
  return mapping;
}

export function validateMapping(headers: readonly string[], kind: FileKind, mapping: ColumnMapping): void {
  const problems: string[] = [];
  const seen = new Map<string, MappableField>();
  for (const def of FIELD_DEFINITIONS[kind]) {
    const column = mapping[def.field];
    if (column == null || column === '') {
      if (def.required) problems.push(`"${def.label}" must be mapped to a column.`);
      continue;
    }
    if (!headers.includes(column)) problems.push(`Column "${column}" does not exist in the file.`);
    const other = seen.get(column);
    if (other) problems.push(`Column "${column}" is mapped to more than one field.`);
    seen.set(column, def.field);
  }
  const allowed = new Set(FIELD_DEFINITIONS[kind].map((d) => d.field));
  for (const key of Object.keys(mapping)) {
    if (!allowed.has(key as MappableField)) problems.push(`"${key}" is not a field for ${kind} files.`);
  }
  if (problems.length > 0) throw new MappingError(problems.join(' '));
}

const MAX_TEXT = 300;

function text(value: string | null, max = MAX_TEXT): string | null {
  if (value == null) return null;
  return value.length > max ? value.slice(0, max) : value;
}

/** Applies a confirmed column mapping, returning clean records and per-row errors. Invalid rows are skipped, never guessed. */
export function applyMapping(
  sheet: ParsedSheet,
  kind: FileKind,
  mapping: ColumnMapping,
  dateFormat: DateFormat,
): { records: MappedRecord[]; errors: RowError[] } {
  validateMapping(sheet.headers, kind, mapping);
  const records: MappedRecord[] = [];
  const errors: RowError[] = [];
  const get = (values: Record<string, unknown>, field: MappableField) => {
    const column = mapping[field];
    return column ? (values[column] as Parameters<typeof cellToString>[0]) ?? null : null;
  };

  for (const { rowNumber, values } of sheet.rows) {
    const rowErrors: RowError[] = [];
    const supplierName = cellToString(get(values, 'supplierName'));
    if (supplierName == null || normalizeSupplierName(supplierName).length === 0) {
      rowErrors.push({ rowNumber, field: 'supplierName', message: 'Supplier name is empty.' });
    }
    let invoiceDate = '';
    try {
      invoiceDate = parseDate(get(values, 'invoiceDate'), dateFormat);
    } catch (e) {
      rowErrors.push({ rowNumber, field: 'invoiceDate', message: e instanceof ValueError ? e.message : 'Invalid date.' });
    }
    let amountCents = 0;
    try {
      amountCents = parseAmountToCents(get(values, 'amount'));
    } catch (e) {
      rowErrors.push({ rowNumber, field: 'amount', message: e instanceof ValueError ? e.message : 'Invalid amount.' });
    }
    let vatCents: number | null = null;
    const vatRaw = get(values, 'vatAmount');
    if (cellToString(vatRaw) != null) {
      try {
        vatCents = parseAmountToCents(vatRaw);
      } catch (e) {
        rowErrors.push({ rowNumber, field: 'vatAmount', message: e instanceof ValueError ? e.message : 'Invalid VAT amount.' });
      }
    }
    const supplierPin = cellToString(get(values, 'supplierPin'))?.replace(/\s+/g, '').toUpperCase() ?? null;
    const invoiceNumber = cellToString(get(values, 'invoiceNumber'));
    if (kind === 'purchases') {
      if (supplierPin == null) rowErrors.push({ rowNumber, field: 'supplierPin', message: 'Supplier PIN is empty.' });
      if (invoiceNumber == null) rowErrors.push({ rowNumber, field: 'invoiceNumber', message: 'Invoice number is empty.' });
    }

    if (rowErrors.length > 0) {
      errors.push(...rowErrors);
      continue;
    }
    records.push({
      rowNumber,
      supplierName: text(supplierName)!,
      supplierPin: text(supplierPin, 20),
      invoiceNumber: text(invoiceNumber, 100),
      invoiceDate,
      amountCents,
      vatCents,
      description: text(cellToString(get(values, 'description'))),
      reference: text(cellToString(get(values, 'reference')), 100),
      buyerPin: text(cellToString(get(values, 'buyerPin'))?.replace(/\s+/g, '').toUpperCase() ?? null, 20),
    });
  }
  return { records, errors };
}
