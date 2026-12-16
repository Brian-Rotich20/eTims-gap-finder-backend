import { and, asc, count, desc, eq, ilike, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { clients, reconciliationSessions, subscriptions, uploadedFiles } from '../../db/schema/index.js';
import { auditFrom, recordAudit, type RequestContext } from '../../lib/audit.js';
import { conflict, notFound } from '../../lib/errors.js';
import { offsetFor, paginationMeta, type PaginationQuery } from '../../lib/pagination.js';
import { deleteFile } from '../../lib/storage.js';

export interface ClientInput {
  businessName: string;
  kraPin: string;
  contactName: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  taxProfile: string | null;
  vatRatePercent: number | null;
  notes: string | null;
}

const toRow = (input: Partial<ClientInput>) => ({
  ...input,
  vatRatePercent: input.vatRatePercent === undefined ? undefined : input.vatRatePercent == null ? null : input.vatRatePercent.toFixed(2),
});

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code === '23505' || e?.cause?.code === '23505';
}

export async function listClients(orgId: string, q: PaginationQuery & { search?: string; archived?: boolean }) {
  const filters = [eq(clients.organizationId, orgId), q.archived ? isNotNull(clients.archivedAt) : isNull(clients.archivedAt)];
  if (q.search) {
    const term = `%${q.search.replace(/[%_\\]/g, '\\$&')}%`;
    filters.push(or(ilike(clients.businessName, term), ilike(clients.kraPin, term))!);
  }
  const where = and(...filters);
  const lastRun = db
    .select({
      clientId: reconciliationSessions.clientId,
      lastReconciledAt: sql<Date | null>`max(${reconciliationSessions.createdAt})`.as('last_reconciled_at'),
      reconciliationCount: sql<number>`count(*)::int`.as('reconciliation_count'),
    })
    .from(reconciliationSessions)
    .where(eq(reconciliationSessions.organizationId, orgId))
    .groupBy(reconciliationSessions.clientId)
    .as('last_run');

  const [rows, [total]] = await Promise.all([
    db
      .select({
        client: clients,
        lastReconciledAt: lastRun.lastReconciledAt,
        reconciliationCount: lastRun.reconciliationCount,
      })
      .from(clients)
      .leftJoin(lastRun, eq(lastRun.clientId, clients.id))
      .where(where)
      .orderBy(asc(clients.businessName))
      .limit(q.pageSize)
      .offset(offsetFor(q)),
    db.select({ n: count() }).from(clients).where(where),
  ]);
  return {
    items: rows.map((r) => ({ ...r.client, lastReconciledAt: r.lastReconciledAt, reconciliationCount: r.reconciliationCount ?? 0 })),
    meta: paginationMeta(q.page, q.pageSize, total?.n ?? 0),
  };
}

export async function getClient(orgId: string, clientId: string) {
  const [client] = await db.select().from(clients).where(and(eq(clients.organizationId, orgId), eq(clients.id, clientId)));
  if (!client) throw notFound('Client');
  return client;
}

export async function createClient(ctx: RequestContext, input: ClientInput) {
  try {
    return await db.transaction(async (tx) => {
      const [sub] = await tx.select().from(subscriptions).where(eq(subscriptions.organizationId, ctx.organizationId)).for('update');
      const [active] = await tx
        .select({ n: count() })
        .from(clients)
        .where(and(eq(clients.organizationId, ctx.organizationId), isNull(clients.archivedAt)));
      if (sub && (active?.n ?? 0) >= sub.clientLimit) {
        throw conflict(`Your plan allows ${sub.clientLimit} active clients. Archive a client or upgrade the plan.`);
      }
      const [client] = await tx
        .insert(clients)
        .values({ ...toRow(input), businessName: input.businessName, kraPin: input.kraPin, organizationId: ctx.organizationId, createdBy: ctx.userId })
        .returning();
      await recordAudit(tx, auditFrom(ctx, 'client.created', 'client', client!.id));
      return client!;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw conflict('A client with this KRA PIN already exists in your organization.');
    throw error;
  }
}

export async function updateClient(ctx: RequestContext, clientId: string, input: Partial<ClientInput> & { archived?: boolean }) {
  const { archived, ...fields } = input;
  try {
    return await db.transaction(async (tx) => {
      const [client] = await tx
        .update(clients)
        .set({
          ...toRow(fields),
          ...(archived === undefined ? {} : { archivedAt: archived ? new Date() : null }),
          updatedAt: new Date(),
        })
        .where(and(eq(clients.organizationId, ctx.organizationId), eq(clients.id, clientId)))
        .returning();
      if (!client) throw notFound('Client');
      const action = archived === true ? 'client.archived' : archived === false ? 'client.restored' : 'client.updated';
      await recordAudit(tx, auditFrom(ctx, action, 'client', clientId, { fields: Object.keys(fields) }));
      return client;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw conflict('A client with this KRA PIN already exists in your organization.');
    throw error;
  }
}

/** Permanently deletes a client with all its files, records and reconciliations. */
export async function deleteClient(ctx: RequestContext, clientId: string) {
  const storageKeys = await db.transaction(async (tx) => {
    const files = await tx
      .select({ storageKey: uploadedFiles.storageKey })
      .from(uploadedFiles)
      .where(and(eq(uploadedFiles.organizationId, ctx.organizationId), eq(uploadedFiles.clientId, clientId)));
    const [deleted] = await tx
      .delete(clients)
      .where(and(eq(clients.organizationId, ctx.organizationId), eq(clients.id, clientId)))
      .returning({ id: clients.id, name: clients.businessName });
    if (!deleted) throw notFound('Client');
    await recordAudit(tx, auditFrom(ctx, 'client.deleted', 'client', clientId, { fileCount: files.length }));
    return files.map((f) => f.storageKey);
  });
  await Promise.all(storageKeys.map((k) => deleteFile(k)));
}

export async function clientHistory(orgId: string, clientId: string) {
  return db
    .select({
      id: reconciliationSessions.id,
      periodLabel: reconciliationSessions.periodLabel,
      createdAt: reconciliationSessions.createdAt,
      initialSummary: reconciliationSessions.initialSummary,
    })
    .from(reconciliationSessions)
    .where(and(eq(reconciliationSessions.organizationId, orgId), eq(reconciliationSessions.clientId, clientId)))
    .orderBy(desc(reconciliationSessions.createdAt))
    .limit(50);
}
