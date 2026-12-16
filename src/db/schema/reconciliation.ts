import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type {
  AlternativeCandidate,
  FieldCheck,
  ReconciliationSettings,
  ReconciliationSummary,
} from '../../engine/types.js';
import type { ColumnMapping, RowError } from '../../parsing/mapping.js';
import { user } from './auth.js';
import { clients, organizations, suppliers } from './organizations.js';

export const fileKind = pgEnum('file_kind', ['expenses', 'purchases']);
export const fileFormat = pgEnum('file_format', ['csv', 'xlsx']);
export const fileStatus = pgEnum('file_status', ['uploaded', 'processed', 'failed']);
export const sessionStatus = pgEnum('reconciliation_status', ['completed', 'failed']);
export const resultCategory = pgEnum('result_category', ['matched', 'review', 'unresolved', 'unmatched_purchase']);
export const resultStatus = pgEnum('result_status', [
  'auto_matched',
  'suggested',
  'ambiguous',
  'unmatched',
  'confirmed',
  'rejected',
  'manually_matched',
  'linked',
]);
export const matchType = pgEnum('match_type', ['exact', 'tolerance', 'fuzzy', 'manual', 'none']);
export const resolutionStatus = pgEnum('resolution_status', ['open', 'resolved']);
export const followUpType = pgEnum('follow_up_type', ['missing_invoice', 'buyer_pin', 'invoice_correction', 'supporting_documents']);
export const followUpStatus = pgEnum('follow_up_status', ['draft', 'sent', 'resolved']);
export const reportType = pgEnum('report_type', [
  'summary_pdf',
  'all_results_csv',
  'matched_csv',
  'review_csv',
  'unresolved_csv',
  'unmatched_purchases_csv',
  'followups_csv',
]);

const money = (name: string) => bigint(name, { mode: 'number' });
const ts = (name: string) => timestamp(name, { withTimezone: true });

export const uploadedFiles = pgTable(
  'uploaded_files',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id').notNull(),
    clientId: uuid('client_id').notNull(),
    kind: fileKind('kind').notNull(),
    originalFilename: text('original_filename').notNull(),
    /** Random server-generated name inside UPLOAD_DIR; null once the file has been purged. */
    storageKey: text('storage_key'),
    format: fileFormat('format').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    sha256: text('sha256').notNull(),
    status: fileStatus('status').notNull().default('uploaded'),
    headers: jsonb('headers').$type<string[]>().notNull(),
    rowCount: integer('row_count').notNull(),
    validRowCount: integer('valid_row_count'),
    errorCount: integer('error_count'),
    /** First N row-level validation errors. */
    rowErrors: jsonb('row_errors').$type<RowError[]>(),
    columnMapping: jsonb('column_mapping').$type<ColumnMapping>(),
    dateFormat: text('date_format'),
    uploadedBy: text('uploaded_by').references(() => user.id, { onDelete: 'set null' }),
    processedAt: ts('processed_at'),
    purgedAt: ts('purged_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.organizationId, t.clientId], foreignColumns: [clients.organizationId, clients.id] }).onDelete('cascade'),
    foreignKey({ columns: [t.organizationId], foreignColumns: [organizations.id] }).onDelete('cascade'),
    unique('uploaded_files_org_id_unique').on(t.organizationId, t.id),
    index('uploaded_files_client_idx').on(t.organizationId, t.clientId, t.kind, t.createdAt),
  ],
);

const recordColumns = {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  clientId: uuid('client_id').notNull(),
  fileId: uuid('file_id').notNull(),
  rowNumber: integer('row_number').notNull(),
  supplierName: text('supplier_name').notNull(),
  supplierPin: text('supplier_pin'),
  invoiceNumber: text('invoice_number'),
  invoiceDate: date('invoice_date', { mode: 'string' }).notNull(),
  amountCents: money('amount_cents').notNull(),
  vatCents: money('vat_cents'),
  supplierId: uuid('supplier_id').references(() => suppliers.id, { onDelete: 'set null' }),
  createdAt: ts('created_at').notNull().defaultNow(),
};

export const expenseRecords = pgTable(
  'expense_records',
  {
    ...recordColumns,
    description: text('description'),
    reference: text('reference'),
  },
  (t) => [
    foreignKey({ columns: [t.organizationId, t.fileId], foreignColumns: [uploadedFiles.organizationId, uploadedFiles.id] }).onDelete('cascade'),
    unique('expense_records_file_row_unique').on(t.fileId, t.rowNumber),
    index('expense_records_client_idx').on(t.organizationId, t.clientId),
  ],
);

export const purchaseRecords = pgTable(
  'purchase_records',
  {
    ...recordColumns,
    buyerPin: text('buyer_pin'),
  },
  (t) => [
    foreignKey({ columns: [t.organizationId, t.fileId], foreignColumns: [uploadedFiles.organizationId, uploadedFiles.id] }).onDelete('cascade'),
    unique('purchase_records_file_row_unique').on(t.fileId, t.rowNumber),
    index('purchase_records_client_idx').on(t.organizationId, t.clientId),
  ],
);

export const reconciliationSessions = pgTable(
  'reconciliation_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id').notNull(),
    clientId: uuid('client_id').notNull(),
    /** Source files. Set to null if a file is later deleted; the session's results remain intact. */
    expenseFileId: uuid('expense_file_id').references(() => uploadedFiles.id, { onDelete: 'set null' }),
    purchaseFileId: uuid('purchase_file_id').references(() => uploadedFiles.id, { onDelete: 'set null' }),
    periodLabel: text('period_label'),
    settings: jsonb('settings').$type<ReconciliationSettings>().notNull(),
    status: sessionStatus('status').notNull(),
    /** Summary as produced by the engine at run time. Live counts are derived from match results. */
    initialSummary: jsonb('initial_summary').$type<ReconciliationSummary>().notNull(),
    engineVersion: text('engine_version').notNull(),
    durationMs: integer('duration_ms').notNull(),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.organizationId, t.clientId], foreignColumns: [clients.organizationId, clients.id] }).onDelete('cascade'),
    unique('reconciliation_sessions_org_id_unique').on(t.organizationId, t.id),
    index('reconciliation_sessions_client_idx').on(t.organizationId, t.clientId, t.createdAt),
  ],
);

/** Point-in-time copy of a source record, so results survive deletion of the uploaded file. */
export interface RecordSnapshot {
  rowNumber: number;
  supplierName: string;
  supplierPin: string | null;
  invoiceNumber: string | null;
  invoiceDate: string;
  amountCents: number;
  buyerPin?: string | null;
  description?: string | null;
}

export const matchResults = pgTable(
  'match_results',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id').notNull(),
    sessionId: uuid('session_id').notNull(),
    expenseRecordId: uuid('expense_record_id').references(() => expenseRecords.id, { onDelete: 'set null' }),
    purchaseRecordId: uuid('purchase_record_id').references(() => purchaseRecords.id, { onDelete: 'set null' }),
    /** Distinguishes ledger rows from purchase-only rows even after source records are deleted. */
    isPurchaseOnly: boolean('is_purchase_only').notNull().default(false),
    expenseSnapshot: jsonb('expense_snapshot').$type<RecordSnapshot>(),
    purchaseSnapshot: jsonb('purchase_snapshot').$type<RecordSnapshot>(),
    supplierName: text('supplier_name').notNull(),
    supplierPin: text('supplier_pin'),
    supplierId: uuid('supplier_id').references(() => suppliers.id, { onDelete: 'set null' }),
    category: resultCategory('category').notNull(),
    status: resultStatus('status').notNull(),
    matchType: matchType('match_type').notNull(),
    confidence: integer('confidence').notNull(),
    checks: jsonb('checks').$type<FieldCheck[]>().notNull(),
    issues: text('issues').array().notNull(),
    explanation: text('explanation').notNull(),
    recommendedAction: text('recommended_action').notNull(),
    followUpType: followUpType('follow_up_type'),
    alternatives: jsonb('alternatives').$type<AlternativeCandidate[]>().notNull(),
    amountDifferenceCents: money('amount_difference_cents'),
    dateDifferenceDays: integer('date_difference_days'),
    resolution: resolutionStatus('resolution').notNull().default('open'),
    reviewNote: text('review_note'),
    reviewedBy: text('reviewed_by').references(() => user.id, { onDelete: 'set null' }),
    reviewedAt: ts('reviewed_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.organizationId, t.sessionId],
      foreignColumns: [reconciliationSessions.organizationId, reconciliationSessions.id],
    }).onDelete('cascade'),
    index('match_results_session_category_idx').on(t.sessionId, t.category),
    index('match_results_org_idx').on(t.organizationId),
    // One result row per expense per session.
    uniqueIndex('match_results_session_expense_unique')
      .on(t.sessionId, t.expenseRecordId)
      .where(sql`${t.isPurchaseOnly} = false and ${t.expenseRecordId} is not null`),
    // A purchase is linked to at most one expense per session.
    uniqueIndex('match_results_session_linked_purchase_unique')
      .on(t.sessionId, t.purchaseRecordId)
      .where(sql`${t.isPurchaseOnly} = false and ${t.purchaseRecordId} is not null`),
    // At most one purchase-only row per purchase per session.
    uniqueIndex('match_results_session_purchase_only_unique')
      .on(t.sessionId, t.purchaseRecordId)
      .where(sql`${t.isPurchaseOnly} = true and ${t.purchaseRecordId} is not null`),
  ],
);

export const supplierFollowUps = pgTable(
  'supplier_follow_ups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id').notNull(),
    sessionId: uuid('session_id').notNull(),
    supplierId: uuid('supplier_id').references(() => suppliers.id, { onDelete: 'set null' }),
    supplierName: text('supplier_name').notNull(),
    supplierPin: text('supplier_pin'),
    type: followUpType('type').notNull(),
    status: followUpStatus('status').notNull().default('draft'),
    matchResultIds: uuid('match_result_ids').array().notNull(),
    totalAmountCents: money('total_amount_cents').notNull(),
    whatsappMessage: text('whatsapp_message').notNull(),
    emailSubject: text('email_subject').notNull(),
    emailBody: text('email_body').notNull(),
    markedSentAt: ts('marked_sent_at'),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.organizationId, t.sessionId],
      foreignColumns: [reconciliationSessions.organizationId, reconciliationSessions.id],
    }).onDelete('cascade'),
    index('supplier_follow_ups_session_idx').on(t.sessionId),
  ],
);

export const generatedReports = pgTable(
  'generated_reports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id').notNull(),
    sessionId: uuid('session_id').notNull(),
    type: reportType('type').notNull(),
    rowCount: integer('row_count').notNull(),
    generatedBy: text('generated_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.organizationId, t.sessionId],
      foreignColumns: [reconciliationSessions.organizationId, reconciliationSessions.id],
    }).onDelete('cascade'),
    index('generated_reports_session_idx').on(t.sessionId),
  ],
);
