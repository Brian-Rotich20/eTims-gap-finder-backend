import { and, count, desc, eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '../../db/client.js';
import { auditLogs, user } from '../../db/schema/index.js';
import { offsetFor, paginationMeta, paginationQuery } from '../../lib/pagination.js';
import { ok } from '../../lib/response.js';
import { orgParams } from '../../lib/schemas.js';
import { requireOrg } from '../../plugins/auth.js';

const routes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/orgs/:orgId/audit-logs',
    {
      preHandler: requireOrg('audit:read'),
      schema: {
        tags: ['audit'],
        params: orgParams,
        querystring: paginationQuery.extend({ entityType: z.string().regex(/^[a-z_]{2,40}$/).optional() }),
      },
    },
    async (request) => {
      const { orgId } = request.params;
      const q = request.query;
      const filters = [eq(auditLogs.organizationId, orgId)];
      if (q.entityType) filters.push(eq(auditLogs.entityType, q.entityType));
      const where = and(...filters);
      const [items, [total]] = await Promise.all([
        db
          .select({
            id: auditLogs.id,
            action: auditLogs.action,
            entityType: auditLogs.entityType,
            entityId: auditLogs.entityId,
            metadata: auditLogs.metadata,
            ipAddress: auditLogs.ipAddress,
            createdAt: auditLogs.createdAt,
            actorName: user.name,
            actorEmail: user.email,
          })
          .from(auditLogs)
          .leftJoin(user, eq(user.id, auditLogs.actorUserId))
          .where(where)
          .orderBy(desc(auditLogs.createdAt))
          .limit(q.pageSize)
          .offset(offsetFor(q)),
        db.select({ n: count() }).from(auditLogs).where(where),
      ]);
      return ok(items, paginationMeta(q.page, q.pageSize, total?.n ?? 0));
    },
  );
};

export default routes;
