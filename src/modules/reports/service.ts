import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { clients, generatedReports, matchResults, organizations, supplierFollowUps } from '../../db/schema/index.js';
import { CATEGORY_LABELS, ISSUE_LABELS, type IssueCode } from '../../engine/index.js';
import { auditFrom, recordAudit, type RequestContext } from '../../lib/audit.js';
import { centsToDecimal, toCsv } from '../../lib/csv.js';
import { notFound } from '../../lib/errors.js';
import { assertSession, resultFilters, resultOrder } from '../reconciliation/service.js';
import { liveSummaries, notLinkedPurchase } from '../reconciliation/summary.js';
import { renderSummaryPdf } from './pdf.js';

export const REPORT_TYPES = [
  'summary_pdf',
  'all_results_csv',
  'matched_csv',
  'review_csv',
  'unresolved_csv',
  'unmatched_purchases_csv',
  'followups_csv',
] as const;
export type ReportType = (typeof REPORT_TYPES)[number];

const CATEGORY_FOR: Partial<Record<ReportType, 'matched' | 'review' | 'unresolved' | 'unmatched_purchase'>> = {
  matched_csv: 'matched',
  review_csv: 'review',
  unresolved_csv: 'unresolved',
  unmatched_purchases_csv: 'unmatched_purchase',
};

const RESULT_HEADERS = [
  'Category',
  'Status',
  'Match type',
  'Confidence %',
  'Supplier',
  'Supplier PIN',
  'Ledger row',
  'Ledger invoice no.',
  'Ledger date',
  'Ledger amount (KES)',
  'eTIMS row',
  'eTIMS invoice no.',
  'eTIMS date',
  'eTIMS amount (KES)',
  'Amount difference (KES)',
  'Issues',
  'Reason',
  'Recommended action',
  'Resolution',
  'Review note',
];

export interface ReportFile {
  filename: string;
  contentType: string;
  body: Buffer | string;
}

function fileStem(clientName: string, sessionCreated: Date) {
  const safe = clientName.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'client';
  return `${safe}-${sessionCreated.toISOString().slice(0, 10)}`;
}

export async function generateReport(ctx: RequestContext & { userName: string }, sessionId: string, type: ReportType): Promise<ReportFile> {
  const session = await assertSession(ctx.organizationId, sessionId);
  const [meta] = await db
    .select({ firmName: organizations.name, clientName: clients.businessName, clientPin: clients.kraPin })
    .from(clients)
    .innerJoin(organizations, eq(organizations.id, clients.organizationId))
    .where(and(eq(clients.organizationId, ctx.organizationId), eq(clients.id, session.clientId)));
  if (!meta) throw notFound('Client');
  const stem = fileStem(meta.clientName, session.createdAt);

  let file: ReportFile;
  let rowCount: number;

  if (type === 'summary_pdf') {
    const summary = (await liveSummaries(ctx.organizationId, [sessionId])).get(sessionId)!;
    const base = and(eq(matchResults.organizationId, ctx.organizationId), eq(matchResults.sessionId, sessionId), notLinkedPurchase);
    const issueRows = await db
      .select({ issue: sql<string>`unnest(${matchResults.issues})`.as('issue'), n: sql<number>`count(*)::int` })
      .from(matchResults)
      .where(and(base, sql`${matchResults.category} <> 'matched'`))
      .groupBy(sql`1`)
      .orderBy(sql`2 desc`);
    const top = await db
      .select()
      .from(matchResults)
      .where(and(base, eq(matchResults.resolution, 'open'), sql`${matchResults.category} in ('review', 'unresolved')`))
      .orderBy(sql`(${matchResults.expenseSnapshot}->>'amountCents')::bigint desc nulls last`)
      .limit(15);
    const body = await renderSummaryPdf({
      firmName: meta.firmName,
      clientName: meta.clientName,
      clientPin: meta.clientPin,
      periodLabel: session.periodLabel,
      createdAt: session.createdAt,
      generatedBy: ctx.userName,
      summary,
      issueCounts: issueRows.map((r) => ({ issue: r.issue, count: r.n })),
      topItems: top.map((r) => ({
        category: r.category,
        supplierName: r.supplierName,
        invoiceNumber: r.expenseSnapshot?.invoiceNumber ?? null,
        amountCents: r.expenseSnapshot?.amountCents ?? 0,
        recommendedAction: r.recommendedAction,
      })),
      settings: session.settings,
    });
    file = { filename: `${stem}-summary.pdf`, contentType: 'application/pdf', body };
    rowCount = 1;
  } else if (type === 'followups_csv') {
    const rows = await db
      .select()
      .from(supplierFollowUps)
      .where(and(eq(supplierFollowUps.organizationId, ctx.organizationId), eq(supplierFollowUps.sessionId, sessionId)))
      .orderBy(asc(supplierFollowUps.supplierName));
    const csv = toCsv(
      ['Supplier', 'Supplier PIN', 'Request type', 'Status', 'Invoices', 'Total (KES)', 'Email subject', 'Email body', 'WhatsApp message', 'Marked sent at'],
      rows.map((r) => [
        r.supplierName,
        r.supplierPin,
        r.type.replace(/_/g, ' '),
        r.status,
        r.matchResultIds.length,
        centsToDecimal(r.totalAmountCents),
        r.emailSubject,
        r.emailBody,
        r.whatsappMessage,
        r.markedSentAt?.toISOString() ?? '',
      ]),
    );
    file = { filename: `${stem}-supplier-follow-ups.csv`, contentType: 'text/csv; charset=utf-8', body: csv };
    rowCount = rows.length;
  } else {
    const category = CATEGORY_FOR[type];
    const rows = await db
      .select()
      .from(matchResults)
      .where(resultFilters(ctx.organizationId, sessionId, { category }))
      .orderBy(...resultOrder('row'));
    const csv = toCsv(
      RESULT_HEADERS,
      rows.map((r) => [
        CATEGORY_LABELS[r.category],
        r.status.replace(/_/g, ' '),
        r.matchType,
        r.confidence,
        r.supplierName,
        r.supplierPin,
        r.expenseSnapshot?.rowNumber,
        r.expenseSnapshot?.invoiceNumber,
        r.expenseSnapshot?.invoiceDate,
        centsToDecimal(r.expenseSnapshot?.amountCents),
        r.purchaseSnapshot?.rowNumber,
        r.purchaseSnapshot?.invoiceNumber,
        r.purchaseSnapshot?.invoiceDate,
        centsToDecimal(r.purchaseSnapshot?.amountCents),
        centsToDecimal(r.amountDifferenceCents),
        r.issues.map((i) => ISSUE_LABELS[i as IssueCode] ?? i).join('; '),
        r.explanation,
        r.recommendedAction,
        r.resolution,
        r.reviewNote,
      ]),
    );
    file = { filename: `${stem}-${type.replace(/_csv$/, '').replace(/_/g, '-')}.csv`, contentType: 'text/csv; charset=utf-8', body: csv };
    rowCount = rows.length;
  }

  await db.transaction(async (tx) => {
    await tx.insert(generatedReports).values({ organizationId: ctx.organizationId, sessionId, type, rowCount, generatedBy: ctx.userId });
    await recordAudit(tx, auditFrom(ctx, 'report.exported', 'reconciliation', sessionId, { type, rowCount }));
  });
  return file;
}

export async function listReports(orgId: string, sessionId: string) {
  await assertSession(orgId, sessionId);
  return db
    .select()
    .from(generatedReports)
    .where(and(eq(generatedReports.organizationId, orgId), eq(generatedReports.sessionId, sessionId)))
    .orderBy(desc(generatedReports.createdAt))
    .limit(50);
}
