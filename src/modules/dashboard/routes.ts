import { and, count, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { db } from '../../db/client.js';
import { clients, reconciliationSessions } from '../../db/schema/index.js';
import { ok } from '../../lib/response.js';
import { orgParams } from '../../lib/schemas.js';
import { requireOrg } from '../../plugins/auth.js';
import { liveSummaries } from '../reconciliation/summary.js';

/**
 * Totals are taken from each client's most recent reconciliation, so re-running a reconciliation
 * does not double-count the same expenses.
 */
async function dashboard(orgId: string) {
  const [activeClients] = await db
    .select({ n: count() })
    .from(clients)
    .where(and(eq(clients.organizationId, orgId), isNull(clients.archivedAt)));

  const latest = await db
    .selectDistinctOn([reconciliationSessions.clientId], {
      id: reconciliationSessions.id,
      clientId: reconciliationSessions.clientId,
      createdAt: reconciliationSessions.createdAt,
      periodLabel: reconciliationSessions.periodLabel,
    })
    .from(reconciliationSessions)
    .where(eq(reconciliationSessions.organizationId, orgId))
    .orderBy(reconciliationSessions.clientId, desc(reconciliationSessions.createdAt));

  const recent = await db
    .select({
      id: reconciliationSessions.id,
      clientId: reconciliationSessions.clientId,
      clientName: clients.businessName,
      periodLabel: reconciliationSessions.periodLabel,
      createdAt: reconciliationSessions.createdAt,
    })
    .from(reconciliationSessions)
    .innerJoin(clients, eq(clients.id, reconciliationSessions.clientId))
    .where(eq(reconciliationSessions.organizationId, orgId))
    .orderBy(desc(reconciliationSessions.createdAt))
    .limit(8);

  const summaries = await liveSummaries(orgId, [...new Set([...latest.map((l) => l.id), ...recent.map((r) => r.id)])]);

  const totals = {
    totalClients: activeClients?.n ?? 0,
    reconciledClients: latest.length,
    expensesProcessed: 0,
    expensesAmountCents: 0,
    matched: 0,
    matchedAmountCents: 0,
    review: 0,
    reviewAmountCents: 0,
    unresolved: 0,
    unresolvedAmountCents: 0,
    openItems: 0,
    unmatchedValueCents: 0,
  };
  for (const l of latest) {
    const s = summaries.get(l.id)!;
    totals.expensesProcessed += s.totalExpenses;
    totals.expensesAmountCents += s.totalExpenseAmountCents;
    totals.matched += s.matched;
    totals.matchedAmountCents += s.matchedAmountCents;
    totals.review += s.review;
    totals.reviewAmountCents += s.reviewAmountCents;
    totals.unresolved += s.unresolved;
    totals.unresolvedAmountCents += s.unresolvedAmountCents;
    totals.openItems += s.openReview + s.openUnresolved;
    totals.unmatchedValueCents += s.reviewAmountCents + s.unresolvedAmountCents;
  }

  const clientIds = latest.map((l) => l.clientId);
  const names =
    clientIds.length === 0
      ? []
      : await db
          .select({ id: clients.id, name: clients.businessName, kraPin: clients.kraPin })
          .from(clients)
          .where(and(eq(clients.organizationId, orgId), inArray(clients.id, clientIds)));
  const nameById = new Map(names.map((n) => [n.id, n]));
  const clientActivity = latest
    .map((l) => {
      const s = summaries.get(l.id)!;
      return {
        clientId: l.clientId,
        clientName: nameById.get(l.clientId)?.name ?? '',
        kraPin: nameById.get(l.clientId)?.kraPin ?? '',
        lastSessionId: l.id,
        lastReconciledAt: l.createdAt,
        periodLabel: l.periodLabel,
        openItems: s.openReview + s.openUnresolved,
        unmatchedValueCents: s.reviewAmountCents + s.unresolvedAmountCents,
        matchRate: s.totalExpenses > 0 ? s.matched / s.totalExpenses : null,
      };
    })
    .sort((a, b) => b.openItems - a.openItems || b.unmatchedValueCents - a.unmatchedValueCents)
    .slice(0, 10);

  const [neverReconciled] = await db
    .select({ n: count() })
    .from(clients)
    .where(
      and(
        eq(clients.organizationId, orgId),
        isNull(clients.archivedAt),
        sql`not exists (select 1 from reconciliation_sessions s where s.client_id = ${clients.id})`,
      ),
    );

  return {
    totals: { ...totals, clientsNeverReconciled: neverReconciled?.n ?? 0 },
    recentReconciliations: recent.map((r) => ({ ...r, summary: summaries.get(r.id)! })),
    clientActivity,
  };
}

const routes: FastifyPluginAsyncZod = async (app) => {
  app.get('/orgs/:orgId/dashboard', { preHandler: requireOrg('reconciliation:read'), schema: { tags: ['dashboard'], params: orgParams } }, async (request) =>
    ok(await dashboard(request.params.orgId)),
  );
};

export default routes;
