import type { FastifyRequest } from 'fastify';
import type { Tx } from '../db/client.js';
import { auditLogs } from '../db/schema/index.js';

export interface AuditEntry {
  organizationId: string | null;
  actorUserId: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  metadata?: Record<string, unknown>;
  ipAddress?: string | null;
}

/**
 * Writes an audit record. Pass the transaction that performs the change so the audit
 * entry commits or rolls back with it. Never put financial record contents in metadata.
 */
export async function recordAudit(tx: Tx, entry: AuditEntry): Promise<void> {
  await tx.insert(auditLogs).values({
    organizationId: entry.organizationId,
    actorUserId: entry.actorUserId,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId ?? null,
    metadata: entry.metadata ?? null,
    ipAddress: entry.ipAddress ?? null,
  });
}

export interface RequestContext {
  organizationId: string;
  userId: string;
  ipAddress: string;
}

/** Tenant and actor for the current request. Only valid on routes guarded by requireOrg. */
export function contextOf(request: FastifyRequest): RequestContext {
  if (!request.membership || !request.user) throw new Error('contextOf called on a route without requireOrg');
  return { organizationId: request.membership.organizationId, userId: request.user.id, ipAddress: request.ip };
}

export const auditFrom = (ctx: RequestContext, action: string, entityType: string, entityId?: string, metadata?: Record<string, unknown>): AuditEntry => ({
  organizationId: ctx.organizationId,
  actorUserId: ctx.userId,
  action,
  entityType,
  entityId,
  metadata,
  ipAddress: ctx.ipAddress,
});
