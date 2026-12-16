import { formatKes, type FollowUpType } from '../../engine/index.js';

export interface FollowUpItem {
  invoiceNumber: string | null;
  invoiceDate: string;
  amountCents: number;
  etimsInvoiceNumber: string | null;
  etimsInvoiceDate: string | null;
  etimsAmountCents: number | null;
  etimsBuyerPin: string | null;
}

export interface FollowUpContext {
  type: FollowUpType;
  supplierName: string;
  clientName: string;
  clientPin: string;
  firmName: string;
  items: FollowUpItem[];
}

const REQUEST: Record<FollowUpType, { subject: string; ask: string }> = {
  missing_invoice: {
    subject: 'Request for eTIMS invoices',
    ask: 'We could not find the following invoices among the eTIMS purchase records for our client. Kindly confirm whether they were transmitted through eTIMS and, if not, issue them through eTIMS or share the eTIMS invoice details.',
  },
  buyer_pin: {
    subject: 'Request to correct buyer PIN on eTIMS invoices',
    ask: "The following eTIMS invoices do not show our client's KRA PIN as the buyer PIN. Kindly issue corrected invoices (or a credit note and replacement invoice) showing the correct buyer PIN.",
  },
  invoice_correction: {
    subject: 'Request to review eTIMS invoice details',
    ask: "The details of the following invoices differ between our client's records and eTIMS. Kindly review them and issue a corrected invoice or credit note if the eTIMS record is wrong.",
  },
  supporting_documents: {
    subject: 'Request for supplier PIN and invoice documents',
    ask: "We need supporting documents for the following purchases. Kindly share your KRA PIN and the eTIMS invoice (or confirm that the supply was not invoiced through eTIMS, with the reason).",
  },
};

function itemLine(item: FollowUpItem, type: FollowUpType): string {
  const base = `Invoice ${item.invoiceNumber ?? '(number not recorded)'} dated ${item.invoiceDate}, ${formatKes(item.amountCents)}`;
  if (type === 'buyer_pin' && item.etimsBuyerPin) return `${base} (buyer PIN on eTIMS: ${item.etimsBuyerPin})`;
  if (type === 'invoice_correction' && item.etimsInvoiceNumber != null) {
    const etimsDate = item.etimsInvoiceDate ? ` dated ${item.etimsInvoiceDate}` : '';
    const etimsAmount = item.etimsAmountCents != null ? `, ${formatKes(item.etimsAmountCents)}` : '';
    return `${base} (eTIMS shows invoice ${item.etimsInvoiceNumber}${etimsDate}${etimsAmount})`;
  }
  return base;
}

/** Ready-to-copy messages. Nothing is sent automatically in V1. */
export function buildMessages(ctx: FollowUpContext) {
  const { subject, ask } = REQUEST[ctx.type];
  const lines = ctx.items.map((i) => `- ${itemLine(i, ctx.type)}`);
  const pinLine = `Buyer: ${ctx.clientName}, KRA PIN ${ctx.clientPin}`;

  const whatsappMessage = [
    `Hello ${ctx.supplierName},`,
    '',
    `This is ${ctx.firmName}, writing on behalf of our client ${ctx.clientName} (KRA PIN ${ctx.clientPin}).`,
    ask,
    '',
    ...lines,
    '',
    'Thank you.',
  ].join('\n');

  const emailSubject = `${subject} – ${ctx.clientName}`;
  const emailBody = [
    `Dear ${ctx.supplierName},`,
    '',
    `We are writing on behalf of our client, ${ctx.clientName}.`,
    '',
    ask,
    '',
    ...lines,
    '',
    pinLine,
    '',
    'Please reply to this email with the documents or corrections. Let us know if any of these invoices should not be attributed to our client.',
    '',
    'Kind regards,',
    ctx.firmName,
  ].join('\n');

  return { whatsappMessage, emailSubject, emailBody };
}
