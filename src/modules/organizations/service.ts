import { createHash, randomBytes } from 'node:crypto';
import { and, asc, count, eq, sql } from 'drizzle-orm';
import type { Role } from '../../auth/permissions.js';
import { db } from '../../db/client.js';
import {
  invitations,
  organizationMembers,
  organizations,
  subscriptions,
  user,
  type OrgReconciliationDefaults,
} from '../../db/schema/index.js';
import { auditFrom, recordAudit, type RequestContext } from '../../lib/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { deleteOrganizationFiles } from '../../lib/storage.js';

const TRIAL_DAYS = 14;
const INVITATION_DAYS = 7;

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  return `${base || 'firm'}-${randomBytes(3).toString('hex')}`;
}

export interface CreateOrganizationInput {
  name: string;
  kraPin: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
}

export async function createOrganization(userId: string, ip: string, input: CreateOrganizationInput) {
  return db.transaction(async (tx) => {
    const [org] = await tx
      .insert(organizations)
      .values({ ...input, slug: slugify(input.name) })
      .returning();
    await tx.insert(organizationMembers).values({ organizationId: org!.id, userId, role: 'owner' });
    await tx.insert(subscriptions).values({
      organizationId: org!.id,
      plan: 'trial',
      status: 'trialing',
      trialEndsAt: new Date(Date.now() + TRIAL_DAYS * 86_400_000),
    });
    await recordAudit(tx, {
      organizationId: org!.id,
      actorUserId: userId,
      action: 'organization.created',
      entityType: 'organization',
      entityId: org!.id,
      ipAddress: ip,
    });
    return org!;
  });
}

export async function listMemberships(userId: string) {
  return db
    .select({
      organizationId: organizations.id,
      name: organizations.name,
      slug: organizations.slug,
      role: organizationMembers.role,
    })
    .from(organizationMembers)
    .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
    .where(eq(organizationMembers.userId, userId))
    .orderBy(asc(organizations.name));
}

export async function getOrganization(orgId: string) {
  const [org] = await db.select().from(organizations).where(eq(organizations.id, orgId));
  if (!org) throw notFound('Organization');
  const [subscription] = await db.select().from(subscriptions).where(eq(subscriptions.organizationId, orgId));
  return { ...org, subscription: subscription ?? null };
}

export interface UpdateOrganizationInput {
  name?: string;
  kraPin?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  fileRetentionDays?: number;
  reconciliationDefaults?: OrgReconciliationDefaults | null;
}

export async function updateOrganization(ctx: RequestContext, input: UpdateOrganizationInput) {
  return db.transaction(async (tx) => {
    const [org] = await tx
      .update(organizations)
      .set({ ...input, updatedAt: new Date() })
      .where(eq(organizations.id, ctx.organizationId))
      .returning();
    if (!org) throw notFound('Organization');
    await recordAudit(tx, auditFrom(ctx, 'organization.updated', 'organization', org.id, { fields: Object.keys(input) }));
    return org;
  });
}

/** Permanently deletes the organization, every client record, every reconciliation and every stored file. */
export async function deleteOrganization(ctx: RequestContext, confirmName: string) {
  const [org] = await db.select().from(organizations).where(eq(organizations.id, ctx.organizationId));
  if (!org) throw notFound('Organization');
  if (confirmName.trim() !== org.name) throw badRequest('Type the organization name exactly to confirm deletion.');
  await db.transaction(async (tx) => {
    // Organization-less audit entry survives the cascade, recording who deleted what.
    await recordAudit(tx, {
      organizationId: null,
      actorUserId: ctx.userId,
      action: 'organization.deleted',
      entityType: 'organization',
      entityId: org.id,
      metadata: { name: org.name },
      ipAddress: ctx.ipAddress,
    });
    await tx.delete(organizations).where(eq(organizations.id, org.id));
  });
  await deleteOrganizationFiles(org.id);
}

// --- Members ---

export async function listMembers(orgId: string) {
  return db
    .select({
      id: organizationMembers.id,
      userId: user.id,
      name: user.name,
      email: user.email,
      role: organizationMembers.role,
      joinedAt: organizationMembers.createdAt,
    })
    .from(organizationMembers)
    .innerJoin(user, eq(user.id, organizationMembers.userId))
    .where(eq(organizationMembers.organizationId, orgId))
    .orderBy(asc(user.name));
}

async function ownerCount(tx: Pick<typeof db, 'select'>, orgId: string) {
  const [row] = await tx
    .select({ n: count() })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.organizationId, orgId), eq(organizationMembers.role, 'owner')));
  return row?.n ?? 0;
}

export async function updateMemberRole(ctx: RequestContext, actorRole: Role, memberId: string, role: Role) {
  return db.transaction(async (tx) => {
    const [member] = await tx
      .select()
      .from(organizationMembers)
      .where(and(eq(organizationMembers.id, memberId), eq(organizationMembers.organizationId, ctx.organizationId)))
      .for('update');
    if (!member) throw notFound('Member');
    // Only owners can create owners or change an owner's role.
    if ((role === 'owner' || member.role === 'owner') && actorRole !== 'owner') {
      throw forbidden('Only an owner can change owner roles.');
    }
    if (member.role === 'owner' && role !== 'owner' && (await ownerCount(tx, ctx.organizationId)) <= 1) {
      throw conflict('The organization must keep at least one owner.');
    }
    const [updated] = await tx
      .update(organizationMembers)
      .set({ role })
      .where(eq(organizationMembers.id, memberId))
      .returning();
    await recordAudit(tx, auditFrom(ctx, 'member.role_changed', 'member', memberId, { from: member.role, to: role }));
    return updated!;
  });
}

export async function removeMember(ctx: RequestContext, actorRole: Role, memberId: string) {
  await db.transaction(async (tx) => {
    const [member] = await tx
      .select()
      .from(organizationMembers)
      .where(and(eq(organizationMembers.id, memberId), eq(organizationMembers.organizationId, ctx.organizationId)))
      .for('update');
    if (!member) throw notFound('Member');
    const isSelf = member.userId === ctx.userId;
    if (member.role === 'owner' && actorRole !== 'owner') throw forbidden('Only an owner can remove an owner.');
    if (!isSelf && actorRole === 'accountant') throw forbidden();
    if (member.role === 'owner' && (await ownerCount(tx, ctx.organizationId)) <= 1) {
      throw conflict('The organization must keep at least one owner.');
    }
    await tx.delete(organizationMembers).where(eq(organizationMembers.id, memberId));
    await recordAudit(tx, auditFrom(ctx, isSelf ? 'member.left' : 'member.removed', 'member', memberId));
  });
}

// --- Invitations ---

export async function listInvitations(orgId: string) {
  return db
    .select({
      id: invitations.id,
      email: invitations.email,
      role: invitations.role,
      status: invitations.status,
      expiresAt: invitations.expiresAt,
      createdAt: invitations.createdAt,
    })
    .from(invitations)
    .where(and(eq(invitations.organizationId, orgId), eq(invitations.status, 'pending')))
    .orderBy(asc(invitations.createdAt));
}

/** Creates an invitation and returns the raw token once. V1 does not send email: the inviter shares the link. */
export async function createInvitation(ctx: RequestContext, actorRole: Role, email: string, role: Role) {
  if (role === 'owner' && actorRole !== 'owner') throw forbidden('Only an owner can invite another owner.');
  return db.transaction(async (tx) => {
    const [sub] = await tx.select().from(subscriptions).where(eq(subscriptions.organizationId, ctx.organizationId)).for('update');
    const [members] = await tx.select({ n: count() }).from(organizationMembers).where(eq(organizationMembers.organizationId, ctx.organizationId));
    const [pending] = await tx
      .select({ n: count() })
      .from(invitations)
      .where(and(eq(invitations.organizationId, ctx.organizationId), eq(invitations.status, 'pending')));
    if (sub && (members?.n ?? 0) + (pending?.n ?? 0) >= sub.seatLimit) {
      throw conflict(`Your plan allows ${sub.seatLimit} staff seats. Remove a member or revoke an invitation first.`);
    }
    const [existingMember] = await tx
      .select({ id: organizationMembers.id })
      .from(organizationMembers)
      .innerJoin(user, eq(user.id, organizationMembers.userId))
      .where(and(eq(organizationMembers.organizationId, ctx.organizationId), sql`lower(${user.email}) = ${email.toLowerCase()}`));
    if (existingMember) throw conflict('This person is already a member of the organization.');

    const token = randomBytes(32).toString('base64url');
    const [invitation] = await tx
      .insert(invitations)
      .values({
        organizationId: ctx.organizationId,
        email: email.toLowerCase(),
        role,
        tokenHash: hashToken(token),
        invitedBy: ctx.userId,
        expiresAt: new Date(Date.now() + INVITATION_DAYS * 86_400_000),
      })
      .onConflictDoNothing()
      .returning();
    if (!invitation) throw conflict('There is already a pending invitation for this email address.');
    await recordAudit(tx, auditFrom(ctx, 'invitation.created', 'invitation', invitation.id, { role }));
    return { invitation, token };
  });
}

export async function revokeInvitation(ctx: RequestContext, invitationId: string) {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .update(invitations)
      .set({ status: 'revoked' })
      .where(
        and(eq(invitations.id, invitationId), eq(invitations.organizationId, ctx.organizationId), eq(invitations.status, 'pending')),
      )
      .returning({ id: invitations.id });
    if (!row) throw notFound('Invitation');
    await recordAudit(tx, auditFrom(ctx, 'invitation.revoked', 'invitation', invitationId));
  });
}

async function findPendingInvitation(token: string) {
  const [row] = await db
    .select({ invitation: invitations, organizationName: organizations.name })
    .from(invitations)
    .innerJoin(organizations, eq(organizations.id, invitations.organizationId))
    .where(and(eq(invitations.tokenHash, hashToken(token)), eq(invitations.status, 'pending')));
  if (!row || row.invitation.expiresAt < new Date()) throw notFound('Invitation');
  return row;
}

export async function previewInvitation(token: string) {
  const { invitation, organizationName } = await findPendingInvitation(token);
  return { organizationName, email: invitation.email, role: invitation.role, expiresAt: invitation.expiresAt };
}

export async function acceptInvitation(token: string, actor: { id: string; email: string }, ip: string) {
  const { invitation } = await findPendingInvitation(token);
  if (invitation.email.toLowerCase() !== actor.email.toLowerCase()) {
    throw forbidden('This invitation was sent to a different email address. Sign in with that address to accept it.');
  }
  return db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(invitations)
      .set({ status: 'accepted', acceptedAt: new Date() })
      .where(and(eq(invitations.id, invitation.id), eq(invitations.status, 'pending')))
      .returning({ id: invitations.id });
    if (!claimed) throw notFound('Invitation');
    await tx
      .insert(organizationMembers)
      .values({ organizationId: invitation.organizationId, userId: actor.id, role: invitation.role })
      .onConflictDoNothing();
    await recordAudit(tx, {
      organizationId: invitation.organizationId,
      actorUserId: actor.id,
      action: 'invitation.accepted',
      entityType: 'invitation',
      entityId: invitation.id,
      ipAddress: ip,
    });
    return { organizationId: invitation.organizationId };
  });
}
