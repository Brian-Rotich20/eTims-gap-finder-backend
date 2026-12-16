import { and, asc, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { clients, matchResults, organizations, supplierFollowUps, suppliers } from '../../db/schema/index.js';
import type { FollowUpType } from '../../engine/index.js';
import { auditFrom, recordAudit, type RequestContext } from '../../lib/audit.js';
import { notFound } from '../../lib/errors.js';
import { assertSession } from '../reconciliation/service.js';
import { notLinkedPurchase } from '../reconciliation/summary.js';
import { buildMessages, type FollowUpItem } from './templates.js';

const MAX_ITEMS_PER_MESSAGE = 30;

/**
 * Regenerates draft follow-ups for a session: one per supplier and request type, covering every open
 * result that needs one. Follow-ups already marked sent or resolved are kept and their items are skipped.
 */
export async function generateFollowUps(ctx: RequestContext, sessionId: string) {
  const session = await assertSession(ctx.organizationId, sessionId);
  const [meta] = await db
    .select({ firmName: organizations.name, clientName: clients.businessName, clientPin: clients.kraPin })
    .from(clients)
    .innerJoin(organizations, eq(organizations.id, clients.organizationId))
    .where(and(eq(clients.organizationId, ctx.organizationId), eq(clients.id, session.clientId)));
  if (!meta) throw notFound('Client');

  return db.transaction(async (tx) => {
    await tx
      .delete(supplierFollowUps)
      .where(and(eq(supplierFollowUps.organizationId, ctx.organizationId), eq(supplierFollowUps.sessionId, sessionId), eq(supplierFollowUps.status, 'draft')));
    const kept = await tx
      .select({ ids: supplierFollowUps.matchResultIds })
      .from(supplierFollowUps)
      .where(and(eq(supplierFollowUps.sessionId, sessionId), ne(supplierFollowUps.status, 'draft')));
    const covered = new Set(kept.flatMap((k) => k.ids));

    const rows = await tx
      .select()
      .from(matchResults)
      .where(
        and(
          eq(matchResults.organizationId, ctx.organizationId),
          eq(matchResults.sessionId, sessionId),
          isNotNull(matchResults.followUpType),
          eq(matchResults.resolution, 'open'),
          notLinkedPurchase,
        ),
      )
      .orderBy(asc(matchResults.supplierName));

    const groups = new Map<string, typeof rows>();
    for (const row of rows) {
      if (covered.has(row.id) || !row.expenseSnapshot) continue;
      const supplier = row.supplierId ?? `${row.supplierPin ?? ''}|${row.supplierName.toLowerCase()}`;
      const key = `${supplier}|${row.followUpType}`;
      const list = groups.get(key);
      if (list) list.push(row);
      else groups.set(key, [row]);
    }

    const created = [];
    for (const group of groups.values()) {
      for (let i = 0; i < group.length; i += MAX_ITEMS_PER_MESSAGE) {
        const chunk = group.slice(i, i + MAX_ITEMS_PER_MESSAGE);
        const first = chunk[0]!;
        const type = first.followUpType as FollowUpType;
        const items: FollowUpItem[] = chunk.map((r) => ({
          invoiceNumber: r.expenseSnapshot!.invoiceNumber,
          invoiceDate: r.expenseSnapshot!.invoiceDate,
          amountCents: r.expenseSnapshot!.amountCents,
          etimsInvoiceNumber: r.purchaseSnapshot?.invoiceNumber ?? null,
          etimsInvoiceDate: r.purchaseSnapshot?.invoiceDate ?? null,
          etimsAmountCents: r.purchaseSnapshot?.amountCents ?? null,
          etimsBuyerPin: r.purchaseSnapshot?.buyerPin ?? null,
        }));
        const messages = buildMessages({ type, supplierName: first.supplierName, clientName: meta.clientName, clientPin: meta.clientPin, firmName: meta.firmName, items });
        const [row] = await tx
          .insert(supplierFollowUps)
          .values({
            organizationId: ctx.organizationId,
            sessionId,
            supplierId: first.supplierId,
            supplierName: first.supplierName,
            supplierPin: first.supplierPin,
            type,
            matchResultIds: chunk.map((r) => r.id),
            totalAmountCents: items.reduce((s, it) => s + it.amountCents, 0),
            ...messages,
            createdBy: ctx.userId,
          })
          .returning();
        created.push(row!);
      }
    }
    await recordAudit(tx, auditFrom(ctx, 'followups.generated', 'reconciliation', sessionId, { count: created.length }));
    return { generated: created.length };
  });
}

export async function listFollowUps(orgId: string, sessionId: string) {
  await assertSession(orgId, sessionId);
  return db
    .select({
      followUp: supplierFollowUps,
      supplierEmail: suppliers.email,
      supplierPhone: suppliers.phone,
      supplierContactName: suppliers.contactName,
    })
    .from(supplierFollowUps)
    .leftJoin(suppliers, eq(suppliers.id, supplierFollowUps.supplierId))
    .where(and(eq(supplierFollowUps.organizationId, orgId), eq(supplierFollowUps.sessionId, sessionId)))
    .orderBy(asc(supplierFollowUps.supplierName), asc(supplierFollowUps.type))
    .then((rows) =>
      rows.map((r) => ({
        ...r.followUp,
        itemCount: r.followUp.matchResultIds.length,
        supplierEmail: r.supplierEmail,
        supplierPhone: r.supplierPhone,
        supplierContactName: r.supplierContactName,
      })),
    );
}

export async function updateFollowUp(
  ctx: RequestContext,
  sessionId: string,
  followUpId: string,
  input: { status?: 'draft' | 'sent' | 'resolved'; whatsappMessage?: string; emailSubject?: string; emailBody?: string },
) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(supplierFollowUps)
      .set({
        ...input,
        ...(input.status === 'sent' ? { markedSentAt: new Date() } : input.status === 'draft' ? { markedSentAt: null } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(supplierFollowUps.organizationId, ctx.organizationId), eq(supplierFollowUps.sessionId, sessionId), eq(supplierFollowUps.id, followUpId)))
      .returning();
    if (!row) throw notFound('Follow-up');
    await recordAudit(tx, auditFrom(ctx, 'followup.updated', 'follow_up', followUpId, { fields: Object.keys(input), status: input.status }));
    return row;
  });
}

/** Results referenced by a follow-up, for display alongside the message. */
export async function followUpItems(orgId: string, sessionId: string, followUpId: string) {
  const [fu] = await db
    .select({ ids: supplierFollowUps.matchResultIds })
    .from(supplierFollowUps)
    .where(and(eq(supplierFollowUps.organizationId, orgId), eq(supplierFollowUps.sessionId, sessionId), eq(supplierFollowUps.id, followUpId)));
  if (!fu) throw notFound('Follow-up');
  if (fu.ids.length === 0) return [];
  return db
    .select()
    .from(matchResults)
    .where(and(eq(matchResults.organizationId, orgId), inArray(matchResults.id, fu.ids)))
    .orderBy(sql`(${matchResults.expenseSnapshot}->>'rowNumber')::int`);
}
