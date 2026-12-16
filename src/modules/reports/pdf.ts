import PDFDocument from 'pdfkit';
import { CATEGORY_LABELS, formatKes, ISSUE_LABELS, type IssueCode } from '../../engine/index.js';
import type { LiveSummary } from '../reconciliation/summary.js';

export interface PdfInput {
  firmName: string;
  clientName: string;
  clientPin: string;
  periodLabel: string | null;
  createdAt: Date;
  generatedBy: string;
  summary: LiveSummary;
  issueCounts: { issue: string; count: number }[];
  topItems: {
    category: string;
    supplierName: string;
    invoiceNumber: string | null;
    amountCents: number;
    recommendedAction: string;
  }[];
  settings: { dateToleranceDays: number; amountToleranceCents: number; amountTolerancePercent: number };
}

const INK = '#111827';
const MUTED = '#6b7280';
const RULE = '#e5e7eb';

/** One- or two-page reconciliation summary. Uses the PDF standard fonts, so no font files are bundled. */
export function renderSummaryPdf(input: PdfInput): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: `Reconciliation summary – ${input.clientName}`, Author: input.firmName } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = doc.page.margins.left;
    const width = doc.page.width - left - doc.page.margins.right;
    const rule = () => {
      doc.moveDown(0.5);
      doc.strokeColor(RULE).lineWidth(0.5).moveTo(left, doc.y).lineTo(left + width, doc.y).stroke();
      doc.moveDown(0.5);
    };

    doc.fillColor(MUTED).font('Helvetica').fontSize(9).text(input.firmName.toUpperCase(), { characterSpacing: 0.5 });
    doc.moveDown(0.3);
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(18).text('eTIMS expense reconciliation summary');
    doc.moveDown(0.3);
    doc.font('Helvetica').fontSize(10).fillColor(INK).text(`${input.clientName}  ·  KRA PIN ${input.clientPin}`);
    doc
      .fillColor(MUTED)
      .text(`${input.periodLabel ? `Period: ${input.periodLabel}  ·  ` : ''}Reconciled ${input.createdAt.toISOString().slice(0, 10)}  ·  Generated ${new Date().toISOString().slice(0, 10)} by ${input.generatedBy}`);
    rule();

    const s = input.summary;
    const rows: [string, number, number][] = [
      [CATEGORY_LABELS.matched, s.matched, s.matchedAmountCents],
      [CATEGORY_LABELS.review, s.review, s.reviewAmountCents],
      [CATEGORY_LABELS.unresolved, s.unresolved, s.unresolvedAmountCents],
      ['Total ledger expenses', s.totalExpenses, s.totalExpenseAmountCents],
      [CATEGORY_LABELS.unmatched_purchase, s.unmatchedPurchases, s.unmatchedPurchaseAmountCents],
    ];
    doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text('Summary');
    doc.moveDown(0.4);
    const col1 = left;
    const col2 = left + width * 0.6;
    const col3 = left + width * 0.72;
    doc.font('Helvetica').fontSize(8).fillColor(MUTED);
    let y = doc.y;
    doc.text('CATEGORY', col1, y).text('RECORDS', col2, y, { width: width * 0.1, align: 'right' }).text('VALUE', col3, y, { width: width * 0.28, align: 'right' });
    doc.moveDown(0.4);
    rows.forEach(([label, n, cents], i) => {
      y = doc.y;
      const bold = i === 3;
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(10).fillColor(INK);
      doc.text(label, col1, y, { width: width * 0.58 });
      doc.text(String(n), col2, y, { width: width * 0.1, align: 'right' });
      doc.text(formatKes(cents), col3, y, { width: width * 0.28, align: 'right' });
      doc.moveDown(0.35);
    });
    doc.x = left;
    doc.moveDown(0.3);
    doc
      .font('Helvetica')
      .fontSize(8)
      .fillColor(MUTED)
      .text(
        `Open items: ${s.openReview} in review, ${s.openUnresolved} unresolved. Tolerances: date ±${input.settings.dateToleranceDays} days, amount ${formatKes(input.settings.amountToleranceCents)}${input.settings.amountTolerancePercent ? ` or ${input.settings.amountTolerancePercent}%` : ''}.`,
        left,
        doc.y,
        { width },
      );
    rule();

    if (input.issueCounts.length > 0) {
      doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text('Issues found', left);
      doc.moveDown(0.4);
      for (const { issue, count } of input.issueCounts) {
        y = doc.y;
        doc.font('Helvetica').fontSize(10).fillColor(INK).text(ISSUE_LABELS[issue as IssueCode] ?? issue, left, y, { width: width * 0.8 });
        doc.text(String(count), left + width * 0.8, y, { width: width * 0.2, align: 'right' });
        doc.moveDown(0.25);
      }
      doc.x = left;
      rule();
    }

    if (input.topItems.length > 0) {
      doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text('Largest open items', left);
      doc.moveDown(0.4);
      for (const item of input.topItems) {
        if (doc.y > doc.page.height - 120) doc.addPage();
        y = doc.y;
        doc.font('Helvetica-Bold').fontSize(9.5).fillColor(INK).text(`${item.supplierName}  ·  ${item.invoiceNumber ?? 'no invoice no.'}`, left, y, { width: width * 0.72 });
        doc.font('Helvetica').text(formatKes(item.amountCents), left + width * 0.72, y, { width: width * 0.28, align: 'right' });
        doc.fontSize(8.5).fillColor(MUTED).text(`${CATEGORY_LABELS[item.category as keyof typeof CATEGORY_LABELS] ?? item.category} – ${item.recommendedAction}`, left, doc.y, { width });
        doc.moveDown(0.4);
      }
      rule();
    }

    doc
      .font('Helvetica')
      .fontSize(7.5)
      .fillColor(MUTED)
      .text(
        'This report compares the client\'s expense ledger with eTIMS purchase records supplied to the firm. It shows matching results only. ' +
          'An unmatched or at-risk expense is not a determination that the expense is disallowed or non-compliant; tax treatment must be assessed by a qualified professional ' +
          'against current KRA requirements. Supplier PIN checks verify format only, not registration status.',
        left,
        doc.y,
        { width },
      );
    doc.end();
  });
}
