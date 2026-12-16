import { and, eq, inArray } from 'drizzle-orm';
import type { Tx } from '../../db/client.js';
import { db } from '../../db/client.js';
import { matchResults } from '../../db/schema/index.js';
import {
  followUpFor,
  hasBlockingIssue,
  isPlausibleKraPin,
  manualMatchOutcome,
  normalizePin,
  recommendAction,
  type IssueCode,
} from '../../engine/index.js';
import { auditFrom, recordAudit, type RequestContext } from '../../lib/audit.js';
import { conflict, notFound } from '../../lib/errors.js';
import { assertSession, toExpenseInput, toPurchaseInput } from './service.js';

type ResultRow = typeof matchResults.$inferSelect;

const LINKED_STATUSES = new Set(['auto_matched', 'suggested', 'confirmed', 'manually_matched']);

async function lockResult(tx: Tx, ctx: RequestContext, sessionId: string, resultId: string): Promise<ResultRow> {
  const [row] = await tx
    .select()
    .from(matchResults)
    .where(and(eq(matchResults.organizationId, ctx.organizationId), eq(matchResults.sessionId, sessionId), eq(matchResults.id, resultId)))
    .for('update');
  if (!row) throw notFound('Result');
  return row;
}

const reviewed = (ctx: RequestContext, note: string | null) => ({
  reviewedBy: ctx.userId,
  reviewedAt: new Date(),
  updatedAt: new Date(),
  ...(note != null ? { reviewNote: note } : {}),
});

/** Confirms a suggested (or auto) match. Blocking document issues keep it in review until resolved. */
async function confirmRow(tx: Tx, ctx: RequestContext, row: ResultRow, note: string | null) {
  if (row.isPurchaseOnly || !row.purchaseRecordId || !['suggested', 'auto_matched'].includes(row.status)) {
    throw conflict('Only suggested matches can be confirmed.');
  }
  const issues = row.issues as IssueCode[];
  const category = hasBlockingIssue(issues) ? 'review' : 'matched';
  const [updated] = await tx
    .update(matchResults)
    .set({
      status: 'confirmed',
      category,
      recommendedAction: category === 'matched' ? 'No action needed.' : recommendAction(category, issues),
      followUpType: followUpFor(category, issues),
      ...reviewed(ctx, note),
    })
    .where(eq(matchResults.id, row.id))
    .returning();
  await recordAudit(tx, auditFrom(ctx, 'result.confirmed', 'match_result', row.id, { sessionId: row.sessionId, confidence: row.confidence }));
  return updated!;
}

export async function confirmMatch(ctx: RequestContext, sessionId: string, resultId: string, note: string | null) {
  return db.transaction(async (tx) => confirmRow(tx, ctx, await lockResult(tx, ctx, sessionId, resultId), note));
}

export async function bulkConfirm(ctx: RequestContext, sessionId: string, resultIds: string[], note: string | null) {
  await assertSession(ctx.organizationId, sessionId);
  return db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(matchResults)
      .where(
        and(
          eq(matchResults.organizationId, ctx.organizationId),
          eq(matchResults.sessionId, sessionId),
          inArray(matchResults.id, resultIds),
          eq(matchResults.status, 'suggested'),
        ),
      )
      .for('update');
    for (const row of rows) await confirmRow(tx, ctx, row, note);
    return { confirmed: rows.length, skipped: resultIds.length - rows.length };
  });
}

function unmatchedIssues(row: ResultRow): IssueCode[] {
  const snap = row.expenseSnapshot!;
  const pin = normalizePin(snap.supplierPin);
  const issues: IssueCode[] = ['NOT_FOUND_IN_ETIMS'];
  if (pin == null) issues.push('MISSING_SUPPLIER_PIN', 'POSSIBLE_NON_ETIMS');
  else if (!isPlausibleKraPin(pin)) issues.push('INVALID_SUPPLIER_PIN');
  if (snap.invoiceNumber == null) issues.push('MISSING_INVOICE_NUMBER');
  if ((row.issues as IssueCode[]).includes('DUPLICATE_EXPENSE')) issues.push('DUPLICATE_EXPENSE');
  return issues;
}

/** Releases the purchase linked to `row` back to the unmatched pool of the session. */
async function releasePurchase(tx: Tx, ctx: RequestContext, row: ResultRow) {
  if (!row.purchaseRecordId || !row.purchaseSnapshot) return;
  const [existing] = await tx
    .select({ id: matchResults.id })
    .from(matchResults)
    .where(and(eq(matchResults.sessionId, row.sessionId), eq(matchResults.isPurchaseOnly, true), eq(matchResults.purchaseRecordId, row.purchaseRecordId)))
    .for('update');
  if (existing) {
    await tx.update(matchResults).set({ status: 'unmatched', updatedAt: new Date() }).where(eq(matchResults.id, existing.id));
    return;
  }
  const issues = (row.issues as IssueCode[]).includes('DUPLICATE_PURCHASE') ? ['PURCHASE_NOT_IN_LEDGER', 'DUPLICATE_PURCHASE'] : ['PURCHASE_NOT_IN_LEDGER'];
  await tx.insert(matchResults).values({
    organizationId: ctx.organizationId,
    sessionId: row.sessionId,
    purchaseRecordId: row.purchaseRecordId,
    isPurchaseOnly: true,
    purchaseSnapshot: row.purchaseSnapshot,
    supplierName: row.purchaseSnapshot.supplierName,
    supplierPin: row.purchaseSnapshot.supplierPin,
    supplierId: row.supplierId,
    category: 'unmatched_purchase',
    status: 'unmatched',
    matchType: 'none',
    confidence: 0,
    checks: [],
    issues,
    explanation: 'This eTIMS purchase record has no corresponding entry in the expense ledger. A suggested match to it was rejected by a reviewer.',
    recommendedAction: recommendAction('unmatched_purchase', issues as IssueCode[]),
    followUpType: null,
    alternatives: [],
  });
}

export async function rejectMatch(ctx: RequestContext, sessionId: string, resultId: string, note: string | null) {
  return db.transaction(async (tx) => {
    const row = await lockResult(tx, ctx, sessionId, resultId);
    if (row.isPurchaseOnly || !row.purchaseRecordId || !LINKED_STATUSES.has(row.status)) {
      throw conflict('Only matched or suggested results can be rejected.');
    }
    // Unlink first so the purchase-only row does not collide with the unique link index.
    const [cleared] = await tx
      .update(matchResults)
      .set({ purchaseRecordId: null, purchaseSnapshot: null })
      .where(eq(matchResults.id, row.id))
      .returning();
    await releasePurchase(tx, ctx, row);
    const issues = unmatchedIssues(row);
    const [updated] = await tx
      .update(matchResults)
      .set({
        status: 'rejected',
        category: 'unresolved',
        matchType: 'none',
        confidence: 0,
        checks: [],
        issues,
        explanation: `A suggested match to eTIMS invoice ${row.purchaseSnapshot?.invoiceNumber ?? '(no number)'} was rejected by a reviewer. No other eTIMS record has been linked.`,
        recommendedAction: 'Select the correct eTIMS record manually, or follow up with the supplier if none exists.',
        followUpType: followUpFor('unresolved', issues),
        amountDifferenceCents: null,
        dateDifferenceDays: null,
        resolution: 'open',
        ...reviewed(ctx, note),
      })
      .where(eq(matchResults.id, cleared!.id))
      .returning();
    await recordAudit(tx, auditFrom(ctx, 'result.rejected', 'match_result', row.id, { sessionId }));
    return updated!;
  });
}

export async function manualMatch(ctx: RequestContext, sessionId: string, resultId: string, purchaseRecordId: string, note: string | null) {
  const session = await assertSession(ctx.organizationId, sessionId);
  return db.transaction(async (tx) => {
    const row = await lockResult(tx, ctx, sessionId, resultId);
    if (row.isPurchaseOnly || !row.expenseSnapshot) throw conflict('Select a ledger expense to match.');
    if (row.purchaseRecordId) throw conflict('This expense is already linked to an eTIMS record. Reject the current match first.');
    const [purchaseRow] = await tx
      .select()
      .from(matchResults)
      .where(
        and(
          eq(matchResults.organizationId, ctx.organizationId),
          eq(matchResults.sessionId, sessionId),
          eq(matchResults.isPurchaseOnly, true),
          eq(matchResults.purchaseRecordId, purchaseRecordId),
        ),
      )
      .for('update');
    if (!purchaseRow || !purchaseRow.purchaseSnapshot) throw notFound('eTIMS record');
    if (purchaseRow.status !== 'unmatched') throw conflict('This eTIMS record is already matched to another expense.');

    const outcome = manualMatchOutcome(
      toExpenseInput(row.expenseRecordId ?? row.id, row.expenseSnapshot),
      toPurchaseInput(purchaseRecordId, purchaseRow.purchaseSnapshot),
      session.settings,
      {
        duplicateExpense: (row.issues as IssueCode[]).includes('DUPLICATE_EXPENSE'),
        duplicatePurchase: (purchaseRow.issues as IssueCode[]).includes('DUPLICATE_PURCHASE'),
      },
    );
    await tx.update(matchResults).set({ status: 'linked', updatedAt: new Date() }).where(eq(matchResults.id, purchaseRow.id));
    const [updated] = await tx
      .update(matchResults)
      .set({
        purchaseRecordId,
        purchaseSnapshot: purchaseRow.purchaseSnapshot,
        category: outcome.category,
        status: 'manually_matched',
        matchType: 'manual',
        confidence: outcome.confidence,
        checks: outcome.checks,
        issues: outcome.issues,
        explanation: outcome.explanation,
        recommendedAction: outcome.recommendedAction,
        followUpType: outcome.followUpType,
        alternatives: [],
        amountDifferenceCents: outcome.amountDifferenceCents,
        dateDifferenceDays: outcome.dateDifferenceDays,
        resolution: 'open',
        ...reviewed(ctx, note),
      })
      .where(eq(matchResults.id, row.id))
      .returning();
    await recordAudit(tx, auditFrom(ctx, 'result.manually_matched', 'match_result', row.id, { sessionId, fieldAgreement: outcome.confidence }));
    return updated!;
  });
}

/** Marks an item as investigated (with a required note) or re-opens it. Does not change the matching outcome. */
export async function setResolution(ctx: RequestContext, sessionId: string, resultId: string, resolution: 'open' | 'resolved', note: string | null) {
  return db.transaction(async (tx) => {
    const row = await lockResult(tx, ctx, sessionId, resultId);
    const [updated] = await tx
      .update(matchResults)
      .set({ resolution, ...reviewed(ctx, note) })
      .where(eq(matchResults.id, row.id))
      .returning();
    await recordAudit(tx, auditFrom(ctx, resolution === 'resolved' ? 'result.resolved' : 'result.reopened', 'match_result', row.id, { sessionId }));
    return updated!;
  });
}
