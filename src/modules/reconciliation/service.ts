import { and, asc, count, desc, eq, ilike, inArray, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db/client.js';
import {
  clients,
  expenseRecords,
  matchResults,
  organizations,
  purchaseRecords,
  reconciliationSessions,
  uploadedFiles,
  type RecordSnapshot,
} from '../../db/schema/index.js';
import {
  ENGINE_VERSION,
  reconcile,
  resolveSettings,
  type ExpenseInput,
  type MatchOutcome,
  type PurchaseInput,
  type ReconciliationSettings,
} from '../../engine/index.js';
import { auditFrom, recordAudit, type RequestContext } from '../../lib/audit.js';
import { badRequest, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { offsetFor, paginationMeta, type PaginationQuery } from '../../lib/pagination.js';
import { liveSummaries, notLinkedPurchase } from './summary.js';

const INSERT_CHUNK = 500;

export interface RunInput {
  expenseFileId: string;
  purchaseFileId: string;
  periodLabel: string | null;
  settings?: Partial<Omit<ReconciliationSettings, 'clientPin'>>;
}

type ExpenseRow = typeof expenseRecords.$inferSelect;
type PurchaseRow = typeof purchaseRecords.$inferSelect;

export const expenseSnapshot = (r: ExpenseRow): RecordSnapshot => ({
  rowNumber: r.rowNumber,
  supplierName: r.supplierName,
  supplierPin: r.supplierPin,
  invoiceNumber: r.invoiceNumber,
  invoiceDate: r.invoiceDate,
  amountCents: r.amountCents,
  description: r.description,
});

export const purchaseSnapshot = (r: PurchaseRow): RecordSnapshot => ({
  rowNumber: r.rowNumber,
  supplierName: r.supplierName,
  supplierPin: r.supplierPin,
  invoiceNumber: r.invoiceNumber,
  invoiceDate: r.invoiceDate,
  amountCents: r.amountCents,
  buyerPin: r.buyerPin,
});

export const toPurchaseInput = (id: string, s: RecordSnapshot): PurchaseInput => ({
  id,
  rowNumber: s.rowNumber,
  supplierName: s.supplierName,
  supplierPin: s.supplierPin,
  invoiceNumber: s.invoiceNumber,
  invoiceDate: s.invoiceDate,
  amountCents: s.amountCents,
  buyerPin: s.buyerPin ?? null,
});

export const toExpenseInput = (id: string, s: RecordSnapshot): ExpenseInput => ({
  id,
  rowNumber: s.rowNumber,
  supplierName: s.supplierName,
  supplierPin: s.supplierPin,
  invoiceNumber: s.invoiceNumber,
  invoiceDate: s.invoiceDate,
  amountCents: s.amountCents,
});

async function processedFile(orgId: string, clientId: string, fileId: string, kind: 'expenses' | 'purchases') {
  const [file] = await db
    .select()
    .from(uploadedFiles)
    .where(and(eq(uploadedFiles.organizationId, orgId), eq(uploadedFiles.id, fileId)));
  if (!file || file.clientId !== clientId) throw notFound(kind === 'expenses' ? 'Expense file' : 'Purchase file');
  if (file.kind !== kind) throw badRequest(`The selected ${kind === 'expenses' ? 'expense' : 'purchase'} file is a ${file.kind} file.`);
  if (file.status !== 'processed') throw conflict(`Map the columns of "${file.originalFilename}" before reconciling.`);
  return file;
}

/** Runs the engine and stores the session with every result in one transaction. Earlier sessions are untouched. */
export async function runReconciliation(ctx: RequestContext, clientId: string, input: RunInput) {
  const [client] = await db.select().from(clients).where(and(eq(clients.organizationId, ctx.organizationId), eq(clients.id, clientId)));
  if (!client) throw notFound('Client');
  const [org] = await db
    .select({ defaults: organizations.reconciliationDefaults })
    .from(organizations)
    .where(eq(organizations.id, ctx.organizationId));
  const expenseFile = await processedFile(ctx.organizationId, clientId, input.expenseFileId, 'expenses');
  const purchaseFile = await processedFile(ctx.organizationId, clientId, input.purchaseFileId, 'purchases');

  let settings: ReconciliationSettings;
  try {
    settings = resolveSettings({ ...(org?.defaults ?? {}), ...(input.settings ?? {}), clientPin: client.kraPin });
  } catch (error) {
    if (error instanceof RangeError) throw unprocessable(error.message);
    throw error;
  }

  const [expenses, purchases] = await Promise.all([
    db.select().from(expenseRecords).where(and(eq(expenseRecords.organizationId, ctx.organizationId), eq(expenseRecords.fileId, expenseFile.id))),
    db.select().from(purchaseRecords).where(and(eq(purchaseRecords.organizationId, ctx.organizationId), eq(purchaseRecords.fileId, purchaseFile.id))),
  ]);
  if (expenses.length === 0) throw unprocessable('The expense file has no valid records.');

  const started = performance.now();
  const output = reconcile(expenses, purchases, settings);
  const durationMs = Math.round(performance.now() - started);

  const expenseById = new Map(expenses.map((e) => [e.id, e]));
  const purchaseById = new Map(purchases.map((p) => [p.id, p]));
  const toRow = (sessionId: string, o: MatchOutcome) => {
    const e = o.expenseId ? expenseById.get(o.expenseId)! : null;
    const p = o.purchaseId ? purchaseById.get(o.purchaseId)! : null;
    const lead = (e ?? p)!;
    return {
      organizationId: ctx.organizationId,
      sessionId,
      expenseRecordId: e?.id ?? null,
      purchaseRecordId: p?.id ?? null,
      isPurchaseOnly: e == null,
      expenseSnapshot: e ? expenseSnapshot(e) : null,
      purchaseSnapshot: p ? purchaseSnapshot(p) : null,
      supplierName: lead.supplierName,
      supplierPin: lead.supplierPin ?? p?.supplierPin ?? null,
      supplierId: lead.supplierId ?? p?.supplierId ?? null,
      category: o.category,
      status: o.status,
      matchType: o.matchType,
      confidence: o.confidence,
      checks: o.checks,
      issues: o.issues,
      explanation: o.explanation,
      recommendedAction: o.recommendedAction,
      followUpType: o.followUpType,
      alternatives: o.alternatives,
      amountDifferenceCents: o.amountDifferenceCents,
      dateDifferenceDays: o.dateDifferenceDays,
    };
  };

  const session = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(reconciliationSessions)
      .values({
        organizationId: ctx.organizationId,
        clientId,
        expenseFileId: expenseFile.id,
        purchaseFileId: purchaseFile.id,
        periodLabel: input.periodLabel,
        settings,
        status: 'completed',
        initialSummary: output.summary,
        engineVersion: ENGINE_VERSION,
        durationMs,
        createdBy: ctx.userId,
      })
      .returning();
    for (let i = 0; i < output.results.length; i += INSERT_CHUNK) {
      await tx.insert(matchResults).values(output.results.slice(i, i + INSERT_CHUNK).map((o) => toRow(row!.id, o)));
    }
    await recordAudit(
      tx,
      auditFrom(ctx, 'reconciliation.run', 'reconciliation', row!.id, {
        clientId,
        expenses: expenses.length,
        purchases: purchases.length,
        matched: output.summary.matched,
        review: output.summary.review,
        unresolved: output.summary.unresolved,
      }),
    );
    return row!;
  });
  return session;
}

export async function getSession(orgId: string, sessionId: string) {
  const [row] = await db
    .select({
      session: reconciliationSessions,
      clientName: clients.businessName,
      clientPin: clients.kraPin,
      expenseFileName: sql<string | null>`(select original_filename from uploaded_files where id = ${reconciliationSessions.expenseFileId})`,
      purchaseFileName: sql<string | null>`(select original_filename from uploaded_files where id = ${reconciliationSessions.purchaseFileId})`,
    })
    .from(reconciliationSessions)
    .innerJoin(clients, eq(clients.id, reconciliationSessions.clientId))
    .where(and(eq(reconciliationSessions.organizationId, orgId), eq(reconciliationSessions.id, sessionId)));
  if (!row) throw notFound('Reconciliation');
  const summary = (await liveSummaries(orgId, [sessionId])).get(sessionId)!;
  return {
    ...row.session,
    clientName: row.clientName,
    clientPin: row.clientPin,
    expenseFileName: row.expenseFileName,
    purchaseFileName: row.purchaseFileName,
    summary,
  };
}

export async function listSessions(orgId: string, q: PaginationQuery & { clientId?: string }) {
  const filters = [eq(reconciliationSessions.organizationId, orgId)];
  if (q.clientId) filters.push(eq(reconciliationSessions.clientId, q.clientId));
  const where = and(...filters);
  const [rows, [total]] = await Promise.all([
    db
      .select({ session: reconciliationSessions, clientName: clients.businessName })
      .from(reconciliationSessions)
      .innerJoin(clients, eq(clients.id, reconciliationSessions.clientId))
      .where(where)
      .orderBy(desc(reconciliationSessions.createdAt))
      .limit(q.pageSize)
      .offset(offsetFor(q)),
    db.select({ n: count() }).from(reconciliationSessions).where(where),
  ]);
  const summaries = await liveSummaries(orgId, rows.map((r) => r.session.id));
  return {
    items: rows.map((r) => ({ ...r.session, clientName: r.clientName, summary: summaries.get(r.session.id)! })),
    meta: paginationMeta(q.page, q.pageSize, total?.n ?? 0),
  };
}

export async function deleteSession(ctx: RequestContext, sessionId: string) {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .delete(reconciliationSessions)
      .where(and(eq(reconciliationSessions.organizationId, ctx.organizationId), eq(reconciliationSessions.id, sessionId)))
      .returning({ id: reconciliationSessions.id });
    if (!row) throw notFound('Reconciliation');
    await recordAudit(tx, auditFrom(ctx, 'reconciliation.deleted', 'reconciliation', sessionId));
  });
}

export const RESULT_SORTS = ['row', 'amount_desc', 'confidence_asc', 'confidence_desc', 'supplier'] as const;

export interface ResultQuery extends PaginationQuery {
  category?: 'matched' | 'review' | 'unresolved' | 'unmatched_purchase';
  status?: string;
  issue?: string;
  resolution?: 'open' | 'resolved';
  followUpType?: string;
  search?: string;
  sort: (typeof RESULT_SORTS)[number];
}

export function resultFilters(orgId: string, sessionId: string, q: Omit<ResultQuery, 'page' | 'pageSize' | 'sort'>): SQL {
  const filters: SQL[] = [eq(matchResults.organizationId, orgId), eq(matchResults.sessionId, sessionId), notLinkedPurchase];
  if (q.category) filters.push(eq(matchResults.category, q.category));
  if (q.status) filters.push(sql`${matchResults.status} = ${q.status}`);
  if (q.resolution) filters.push(eq(matchResults.resolution, q.resolution));
  if (q.issue) filters.push(sql`${q.issue} = any(${matchResults.issues})`);
  if (q.followUpType) filters.push(sql`${matchResults.followUpType} = ${q.followUpType}`);
  if (q.search) {
    const term = `%${q.search.replace(/[%_\\]/g, '\\$&')}%`;
    filters.push(
      or(
        ilike(matchResults.supplierName, term),
        ilike(matchResults.supplierPin, term),
        sql`${matchResults.expenseSnapshot}->>'invoiceNumber' ilike ${term}`,
        sql`${matchResults.purchaseSnapshot}->>'invoiceNumber' ilike ${term}`,
      )!,
    );
  }
  return and(...filters)!;
}

const rowOrder = sql`coalesce((${matchResults.expenseSnapshot}->>'rowNumber')::int, 1000000 + (${matchResults.purchaseSnapshot}->>'rowNumber')::int)`;
const amountOrder = sql`coalesce((${matchResults.expenseSnapshot}->>'amountCents')::bigint, (${matchResults.purchaseSnapshot}->>'amountCents')::bigint)`;

export function resultOrder(sort: ResultQuery['sort']): SQL[] {
  switch (sort) {
    case 'amount_desc':
      return [sql`${amountOrder} desc`, rowOrder];
    case 'confidence_asc':
      return [asc(matchResults.confidence), rowOrder];
    case 'confidence_desc':
      return [desc(matchResults.confidence), rowOrder];
    case 'supplier':
      return [asc(matchResults.supplierName), rowOrder];
    default:
      return [rowOrder];
  }
}

export async function listResults(orgId: string, sessionId: string, q: ResultQuery) {
  await assertSession(orgId, sessionId);
  const where = resultFilters(orgId, sessionId, q);
  const [items, [total]] = await Promise.all([
    db.select().from(matchResults).where(where).orderBy(...resultOrder(q.sort)).limit(q.pageSize).offset(offsetFor(q)),
    db.select({ n: count() }).from(matchResults).where(where),
  ]);
  return { items, meta: paginationMeta(q.page, q.pageSize, total?.n ?? 0) };
}

export async function assertSession(orgId: string, sessionId: string) {
  const [row] = await db
    .select()
    .from(reconciliationSessions)
    .where(and(eq(reconciliationSessions.organizationId, orgId), eq(reconciliationSessions.id, sessionId)));
  if (!row) throw notFound('Reconciliation');
  return row;
}

export async function getResult(orgId: string, sessionId: string, resultId: string) {
  const [result] = await db
    .select()
    .from(matchResults)
    .where(and(eq(matchResults.organizationId, orgId), eq(matchResults.sessionId, sessionId), eq(matchResults.id, resultId)));
  if (!result) throw notFound('Result');
  const ids = result.alternatives.map((a) => a.purchaseId);
  const alternatives =
    ids.length === 0
      ? []
      : await db
          .select()
          .from(purchaseRecords)
          .where(and(eq(purchaseRecords.organizationId, orgId), inArray(purchaseRecords.id, ids)));
  const byId = new Map(alternatives.map((p) => [p.id, p]));
  return {
    ...result,
    alternatives: result.alternatives.map((a) => ({
      ...a,
      purchase: byId.has(a.purchaseId) ? purchaseSnapshot(byId.get(a.purchaseId)!) : null,
    })),
  };
}

/** eTIMS records in this session that are not linked to any expense, for manual matching. */
export async function availablePurchases(orgId: string, sessionId: string, q: PaginationQuery & { search?: string }) {
  await assertSession(orgId, sessionId);
  const filters: SQL[] = [
    eq(matchResults.organizationId, orgId),
    eq(matchResults.sessionId, sessionId),
    eq(matchResults.isPurchaseOnly, true),
    eq(matchResults.status, 'unmatched'),
    sql`${matchResults.purchaseRecordId} is not null`,
  ];
  if (q.search) {
    const term = `%${q.search.replace(/[%_\\]/g, '\\$&')}%`;
    filters.push(
      or(
        ilike(matchResults.supplierName, term),
        ilike(matchResults.supplierPin, term),
        sql`${matchResults.purchaseSnapshot}->>'invoiceNumber' ilike ${term}`,
      )!,
    );
  }
  const where = and(...filters);
  const [items, [total]] = await Promise.all([
    db
      .select({ resultId: matchResults.id, purchaseRecordId: matchResults.purchaseRecordId, purchase: matchResults.purchaseSnapshot })
      .from(matchResults)
      .where(where)
      .orderBy(asc(matchResults.supplierName), rowOrder)
      .limit(q.pageSize)
      .offset(offsetFor(q)),
    db.select({ n: count() }).from(matchResults).where(where),
  ]);
  return { items, meta: paginationMeta(q.page, q.pageSize, total?.n ?? 0) };
}
