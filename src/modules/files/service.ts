import { createHash } from 'node:crypto';
import { and, asc, count, desc, eq, or } from 'drizzle-orm';
import { env } from '../../config/env.js';
import { db } from '../../db/client.js';
import { clients, expenseRecords, purchaseRecords, reconciliationSessions, uploadedFiles } from '../../db/schema/index.js';
import { auditFrom, recordAudit, type RequestContext } from '../../lib/audit.js';
import { badRequest, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { offsetFor, paginationMeta, type PaginationQuery } from '../../lib/pagination.js';
import { deleteFile, loadFile, newStorageKey, saveFile } from '../../lib/storage.js';
import {
  applyMapping,
  FIELD_DEFINITIONS,
  MappingError,
  suggestMapping,
  type ColumnMapping,
  type FileKind,
} from '../../parsing/mapping.js';
import { detectFormat, parseSpreadsheet, SpreadsheetError, type ParsedSheet } from '../../parsing/spreadsheet.js';
import { cellToString, type DateFormat } from '../../parsing/values.js';
import { resolveSupplierIds, supplierKey } from '../suppliers/service.js';

const SAMPLE_ROWS = 10;
const STORED_ROW_ERRORS = 200;
const INSERT_CHUNK = 1000;

async function parse(buffer: Buffer, format: 'csv' | 'xlsx'): Promise<ParsedSheet> {
  try {
    return await parseSpreadsheet(buffer, format, env.MAX_ROWS_PER_FILE);
  } catch (error) {
    if (error instanceof SpreadsheetError) throw unprocessable(error.message);
    throw error;
  }
}

function previewOf(file: typeof uploadedFiles.$inferSelect, sheet: ParsedSheet) {
  return {
    headers: sheet.headers,
    sampleRows: sheet.rows.slice(0, SAMPLE_ROWS).map((r) => ({
      rowNumber: r.rowNumber,
      values: Object.fromEntries(sheet.headers.map((h) => [h, cellToString(r.values[h] ?? null)])),
    })),
    suggestedMapping: file.columnMapping ?? suggestMapping(sheet.headers, file.kind),
    fields: FIELD_DEFINITIONS[file.kind].map(({ field, label, required }) => ({ field, label, required })),
  };
}

/** Strips any path and control characters from a client-supplied filename. It is only ever displayed. */
function safeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'upload';
  // eslint-disable-next-line no-control-regex
  return base.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200) || 'upload';
}

export async function uploadFile(ctx: RequestContext, clientId: string, kind: FileKind, filename: string, buffer: Buffer) {
  const [client] = await db
    .select({ id: clients.id, archivedAt: clients.archivedAt })
    .from(clients)
    .where(and(eq(clients.organizationId, ctx.organizationId), eq(clients.id, clientId)));
  if (!client) throw notFound('Client');
  if (client.archivedAt) throw conflict('This client is archived. Restore it before uploading files.');
  if (buffer.length === 0) throw badRequest('The file is empty.');

  let format: 'csv' | 'xlsx';
  try {
    format = detectFormat(buffer, filename);
  } catch (error) {
    if (error instanceof SpreadsheetError) throw unprocessable(error.message);
    throw error;
  }
  const sheet = await parse(buffer, format);
  const storageKey = newStorageKey(ctx.organizationId);
  await saveFile(storageKey, buffer);

  try {
    const file = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(uploadedFiles)
        .values({
          organizationId: ctx.organizationId,
          clientId,
          kind,
          originalFilename: safeFilename(filename),
          storageKey,
          format,
          sizeBytes: buffer.length,
          sha256: createHash('sha256').update(buffer).digest('hex'),
          headers: sheet.headers,
          rowCount: sheet.rows.length,
          uploadedBy: ctx.userId,
        })
        .returning();
      await recordAudit(tx, auditFrom(ctx, 'file.uploaded', 'file', row!.id, { kind, format, rows: sheet.rows.length, sizeBytes: buffer.length }));
      return row!;
    });
    return { file: publicFile(file), preview: previewOf(file, sheet) };
  } catch (error) {
    await deleteFile(storageKey);
    throw error;
  }
}

/** Never expose the storage key. */
function publicFile(file: typeof uploadedFiles.$inferSelect) {
  const { storageKey, ...rest } = file;
  return { ...rest, available: storageKey != null };
}

async function getFileRow(orgId: string, fileId: string) {
  const [file] = await db.select().from(uploadedFiles).where(and(eq(uploadedFiles.organizationId, orgId), eq(uploadedFiles.id, fileId)));
  if (!file) throw notFound('File');
  return file;
}

export async function getFile(orgId: string, fileId: string) {
  return publicFile(await getFileRow(orgId, fileId));
}

export async function previewFile(orgId: string, fileId: string) {
  const file = await getFileRow(orgId, fileId);
  if (!file.storageKey) throw conflict('The source file has been deleted under the data-retention policy.');
  const sheet = await parse(await loadFile(file.storageKey), file.format);
  return { file: publicFile(file), preview: previewOf(file, sheet) };
}

export async function listFiles(orgId: string, clientId: string, kind?: FileKind) {
  const filters = [eq(uploadedFiles.organizationId, orgId), eq(uploadedFiles.clientId, clientId)];
  if (kind) filters.push(eq(uploadedFiles.kind, kind));
  const rows = await db.select().from(uploadedFiles).where(and(...filters)).orderBy(desc(uploadedFiles.createdAt)).limit(100);
  return rows.map(publicFile);
}

async function usedByReconciliation(orgId: string, fileId: string): Promise<boolean> {
  const [row] = await db
    .select({ n: count() })
    .from(reconciliationSessions)
    .where(
      and(
        eq(reconciliationSessions.organizationId, orgId),
        or(eq(reconciliationSessions.expenseFileId, fileId), eq(reconciliationSessions.purchaseFileId, fileId)),
      ),
    );
  return (row?.n ?? 0) > 0;
}

/**
 * Applies a confirmed column mapping: validates every row, stores the valid records and reports
 * row-level errors. Re-mapping is allowed until the file has been used in a reconciliation.
 */
export async function processFile(ctx: RequestContext, fileId: string, mapping: ColumnMapping, dateFormat: DateFormat) {
  const file = await getFileRow(ctx.organizationId, fileId);
  if (!file.storageKey) throw conflict('The source file has been deleted under the data-retention policy.');
  if (await usedByReconciliation(ctx.organizationId, fileId)) {
    throw conflict('This file has already been used in a reconciliation. Upload it again to use a different mapping.');
  }
  const sheet = await parse(await loadFile(file.storageKey), file.format);

  let mapped: ReturnType<typeof applyMapping>;
  try {
    mapped = applyMapping(sheet, file.kind, mapping, dateFormat);
  } catch (error) {
    if (error instanceof MappingError) throw unprocessable(error.message);
    throw error;
  }
  const { records, errors } = mapped;
  if (records.length === 0) {
    await db
      .update(uploadedFiles)
      .set({ status: 'failed', validRowCount: 0, errorCount: errors.length, rowErrors: errors.slice(0, STORED_ROW_ERRORS), columnMapping: mapping, dateFormat })
      .where(eq(uploadedFiles.id, fileId));
    throw unprocessable('No valid rows were found with this mapping. Check the column mapping and date format.', {
      rowErrors: errors.slice(0, 50),
    });
  }

  const updated = await db.transaction(async (tx) => {
    const table = file.kind === 'expenses' ? expenseRecords : purchaseRecords;
    await tx.delete(table).where(and(eq(table.organizationId, ctx.organizationId), eq(table.fileId, fileId)));
    const supplierIds = await resolveSupplierIds(tx, ctx.organizationId, records);
    for (let i = 0; i < records.length; i += INSERT_CHUNK) {
      const chunk = records.slice(i, i + INSERT_CHUNK).map((r) => ({
        organizationId: ctx.organizationId,
        clientId: file.clientId,
        fileId,
        rowNumber: r.rowNumber,
        supplierName: r.supplierName,
        supplierPin: r.supplierPin,
        invoiceNumber: r.invoiceNumber,
        invoiceDate: r.invoiceDate,
        amountCents: r.amountCents,
        vatCents: r.vatCents,
        supplierId: supplierIds.get(supplierKey(r.supplierName, r.supplierPin)) ?? null,
      }));
      if (file.kind === 'expenses') {
        await tx.insert(expenseRecords).values(
          chunk.map((c, j) => ({ ...c, description: records[i + j]!.description, reference: records[i + j]!.reference })),
        );
      } else {
        await tx.insert(purchaseRecords).values(chunk.map((c, j) => ({ ...c, buyerPin: records[i + j]!.buyerPin })));
      }
    }
    const [row] = await tx
      .update(uploadedFiles)
      .set({
        status: 'processed',
        columnMapping: mapping,
        dateFormat,
        validRowCount: records.length,
        errorCount: errors.length,
        rowErrors: errors.slice(0, STORED_ROW_ERRORS),
        processedAt: new Date(),
      })
      .where(eq(uploadedFiles.id, fileId))
      .returning();
    await recordAudit(tx, auditFrom(ctx, 'file.processed', 'file', fileId, { validRows: records.length, errorRows: errors.length }));
    return row!;
  });
  return publicFile(updated);
}

export async function listRecords(orgId: string, fileId: string, q: PaginationQuery) {
  const file = await getFileRow(orgId, fileId);
  const table = file.kind === 'expenses' ? expenseRecords : purchaseRecords;
  const where = and(eq(table.organizationId, orgId), eq(table.fileId, fileId));
  const [items, [total]] = await Promise.all([
    db.select().from(table).where(where).orderBy(asc(table.rowNumber)).limit(q.pageSize).offset(offsetFor(q)),
    db.select({ n: count() }).from(table).where(where),
  ]);
  return { items, meta: paginationMeta(q.page, q.pageSize, total?.n ?? 0) };
}

/** Deletes the stored file and its parsed records. Reconciliation results keep their snapshots. */
export async function removeFile(ctx: RequestContext, fileId: string) {
  const file = await getFileRow(ctx.organizationId, fileId);
  await db.transaction(async (tx) => {
    await tx.delete(uploadedFiles).where(and(eq(uploadedFiles.organizationId, ctx.organizationId), eq(uploadedFiles.id, fileId)));
    await recordAudit(tx, auditFrom(ctx, 'file.deleted', 'file', fileId, { kind: file.kind }));
  });
  await deleteFile(file.storageKey);
}
