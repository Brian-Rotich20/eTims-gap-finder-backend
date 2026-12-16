import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { matchResults } from '../../db/schema/index.js';

export interface LiveSummary {
  matched: number;
  review: number;
  unresolved: number;
  unmatchedPurchases: number;
  /** Items in the category whose resolution is still open. */
  openReview: number;
  openUnresolved: number;
  matchedAmountCents: number;
  reviewAmountCents: number;
  unresolvedAmountCents: number;
  unmatchedPurchaseAmountCents: number;
  totalExpenses: number;
  totalExpenseAmountCents: number;
}

const empty = (): LiveSummary => ({
  matched: 0,
  review: 0,
  unresolved: 0,
  unmatchedPurchases: 0,
  openReview: 0,
  openUnresolved: 0,
  matchedAmountCents: 0,
  reviewAmountCents: 0,
  unresolvedAmountCents: 0,
  unmatchedPurchaseAmountCents: 0,
  totalExpenses: 0,
  totalExpenseAmountCents: 0,
});

/** Rows that represent a purchase already linked to an expense by a reviewer; they are excluded from counts. */
export const notLinkedPurchase = sql`not (${matchResults.isPurchaseOnly} and ${matchResults.status} = 'linked')`;

/**
 * Current counts per session, derived from match results so reviewer decisions are reflected.
 * Amounts use the expense amount for ledger rows and the purchase amount for purchase-only rows.
 */
export async function liveSummaries(orgId: string, sessionIds: readonly string[]): Promise<Map<string, LiveSummary>> {
  const out = new Map<string, LiveSummary>(sessionIds.map((id) => [id, empty()]));
  if (sessionIds.length === 0) return out;
  const amount = sql<string>`coalesce(sum(case when ${matchResults.isPurchaseOnly}
      then (${matchResults.purchaseSnapshot}->>'amountCents')::bigint
      else (${matchResults.expenseSnapshot}->>'amountCents')::bigint end), 0)`;
  const rows = await db
    .select({
      sessionId: matchResults.sessionId,
      category: matchResults.category,
      n: sql<number>`count(*)::int`,
      open: sql<number>`count(*) filter (where ${matchResults.resolution} = 'open')::int`,
      amount,
    })
    .from(matchResults)
    .where(and(eq(matchResults.organizationId, orgId), inArray(matchResults.sessionId, [...sessionIds]), notLinkedPurchase))
    .groupBy(matchResults.sessionId, matchResults.category);

  for (const row of rows) {
    const s = out.get(row.sessionId)!;
    const cents = Number(row.amount);
    switch (row.category) {
      case 'matched':
        s.matched = row.n;
        s.matchedAmountCents = cents;
        break;
      case 'review':
        s.review = row.n;
        s.openReview = row.open;
        s.reviewAmountCents = cents;
        break;
      case 'unresolved':
        s.unresolved = row.n;
        s.openUnresolved = row.open;
        s.unresolvedAmountCents = cents;
        break;
      case 'unmatched_purchase':
        s.unmatchedPurchases = row.n;
        s.unmatchedPurchaseAmountCents = cents;
        break;
    }
  }
  for (const s of out.values()) {
    s.totalExpenses = s.matched + s.review + s.unresolved;
    s.totalExpenseAmountCents = s.matchedAmountCents + s.reviewAmountCents + s.unresolvedAmountCents;
  }
  return out;
}
