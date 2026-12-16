import { fromNodeHeaders } from 'better-auth/node';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { auth } from '../auth/auth.js';
import { can, type Permission, type Role } from '../auth/permissions.js';
import { db } from '../db/client.js';
import { organizationMembers } from '../db/schema/index.js';
import { forbidden, notFound, unauthorized } from '../lib/errors.js';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
}

export interface Membership {
  organizationId: string;
  role: Role;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser | null;
    membership: Membership | null;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** preHandler: requires a valid Better Auth session. */
export async function requireAuth(request: FastifyRequest): Promise<void> {
  const result = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
  if (!result) throw unauthorized();
  request.user = { id: result.user.id, email: result.user.email, name: result.user.name };
}

/**
 * preHandler factory: requires membership of the organization in `:orgId` and the given permission.
 * Non-members get 404 rather than 403, so organization IDs cannot be probed.
 */
export function requireOrg(permission: Permission) {
  return async function orgGuard(request: FastifyRequest): Promise<void> {
    if (!request.user) await requireAuth(request);
    const orgId = (request.params as { orgId?: string }).orgId;
    if (!orgId || !UUID.test(orgId)) throw notFound('Organization');
    const [member] = await db
      .select({ role: organizationMembers.role })
      .from(organizationMembers)
      .where(and(eq(organizationMembers.organizationId, orgId), eq(organizationMembers.userId, request.user!.id)))
      .limit(1);
    if (!member) throw notFound('Organization');
    if (!can(member.role, permission)) throw forbidden();
    request.membership = { organizationId: orgId, role: member.role };
  };
}

export default fp(async function authPlugin(app: FastifyInstance) {
  app.decorateRequest('user', null);
  app.decorateRequest('membership', null);

  // Better Auth serves its own endpoints. Fastify's parsed body is re-serialised into a Fetch Request.
  app.route({
    method: ['GET', 'POST'],
    url: '/api/auth/*',
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: { hide: true },
    async handler(request, reply) {
      const url = new URL(request.url, `${request.protocol}://${request.host}`);
      const headers = fromNodeHeaders(request.headers);
      const body = request.method === 'POST' && request.body != null ? JSON.stringify(request.body) : undefined;
      const response = await auth.handler(new Request(url, { method: request.method, headers, body }));
      reply.status(response.status);
      response.headers.forEach((value, key) => {
        if (key.toLowerCase() !== 'set-cookie') reply.header(key, value);
      });
      const cookies = response.headers.getSetCookie();
      if (cookies.length > 0) reply.header('set-cookie', cookies);
      return reply.send(response.body ? await response.text() : null);
    },
  });
});
