import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { user } from './auth.js';

export const memberRole = pgEnum('member_role', ['owner', 'admin', 'accountant']);
export const invitationStatus = pgEnum('invitation_status', ['pending', 'accepted', 'revoked']);
export const subscriptionPlan = pgEnum('subscription_plan', ['trial', 'starter', 'professional']);
export const subscriptionStatus = pgEnum('subscription_status', ['trialing', 'active', 'past_due', 'cancelled']);

/** Defaults applied to new reconciliations in this organization. Same shape as engine settings minus clientPin. */
export interface OrgReconciliationDefaults {
  dateToleranceDays: number;
  amountToleranceCents: number;
  amountTolerancePercent: number;
  nameSimilarityThreshold: number;
}

export const organizations = pgTable('organizations', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  kraPin: text('kra_pin'),
  contactEmail: text('contact_email'),
  contactPhone: text('contact_phone'),
  /** Uploaded source files older than this are eligible for purge. Results are kept. */
  fileRetentionDays: integer('file_retention_days').notNull().default(365),
  reconciliationDefaults: jsonb('reconciliation_defaults').$type<OrgReconciliationDefaults>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const organizationMembers = pgTable(
  'organization_members',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    role: memberRole('role').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('org_member_unique').on(t.organizationId, t.userId), index('org_members_user_idx').on(t.userId)],
);

export const invitations = pgTable(
  'invitations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: memberRole('role').notNull(),
    /** SHA-256 of the invitation token. The raw token is shown once and never stored. */
    tokenHash: text('token_hash').notNull().unique(),
    status: invitationStatus('status').notNull().default('pending'),
    invitedBy: text('invited_by').references(() => user.id, { onDelete: 'set null' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('invitations_org_idx').on(t.organizationId),
    uniqueIndex('invitations_pending_email_unique')
      .on(t.organizationId, sql`lower(${t.email})`)
      .where(sql`${t.status} = 'pending'`),
  ],
);

export const subscriptions = pgTable('subscriptions', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id')
    .notNull()
    .unique()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  plan: subscriptionPlan('plan').notNull().default('trial'),
  status: subscriptionStatus('status').notNull().default('trialing'),
  seatLimit: integer('seat_limit').notNull().default(3),
  clientLimit: integer('client_limit').notNull().default(10),
  trialEndsAt: timestamp('trial_ends_at', { withTimezone: true }),
  currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
  /** Billing provider is not integrated in V1. These columns exist so one can be added without a migration. */
  provider: text('provider'),
  providerReference: text('provider_reference'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const clients = pgTable(
  'clients',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    businessName: text('business_name').notNull(),
    kraPin: text('kra_pin').notNull(),
    contactName: text('contact_name'),
    contactEmail: text('contact_email'),
    contactPhone: text('contact_phone'),
    /** Free-text tax profile and rate, configured by the accountant. The product applies no tax rules from it. */
    taxProfile: text('tax_profile'),
    vatRatePercent: numeric('vat_rate_percent', { precision: 5, scale: 2 }),
    notes: text('notes'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('clients_org_pin_unique').on(t.organizationId, t.kraPin),
    // Target for composite foreign keys that pin child rows to the client's organization.
    unique('clients_org_id_unique').on(t.organizationId, t.id),
    index('clients_org_name_idx').on(t.organizationId, t.businessName),
  ],
);

export const suppliers = pgTable(
  'suppliers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    kraPin: text('kra_pin'),
    name: text('name').notNull(),
    normalizedName: text('normalized_name').notNull(),
    contactName: text('contact_name'),
    email: text('email'),
    phone: text('phone'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('suppliers_org_pin_unique').on(t.organizationId, t.kraPin).where(sql`${t.kraPin} is not null`),
    uniqueIndex('suppliers_org_name_unique').on(t.organizationId, t.normalizedName).where(sql`${t.kraPin} is null`),
  ],
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id').references(() => organizations.id, { onDelete: 'cascade' }),
    actorUserId: text('actor_user_id').references(() => user.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    ipAddress: text('ip_address'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('audit_logs_org_created_idx').on(t.organizationId, t.createdAt)],
);
