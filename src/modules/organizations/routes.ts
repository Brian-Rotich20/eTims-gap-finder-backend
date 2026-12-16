import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { contextOf } from '../../lib/audit.js';
import { ok } from '../../lib/response.js';
import {
  optionalEmail,
  optionalKraPin,
  optionalPhone,
  orgParams,
  reconciliationDefaultsSchema,
  uuid,
} from '../../lib/schemas.js';
import { requireAuth, requireOrg } from '../../plugins/auth.js';
import * as service from './service.js';

const role = z.enum(['owner', 'admin', 'accountant']);
const orgBody = z.object({
  name: z.string().trim().min(2).max(120),
  kraPin: optionalKraPin,
  contactEmail: optionalEmail,
  contactPhone: optionalPhone,
});

const routes: FastifyPluginAsyncZod = async (app) => {
  app.get('/me', { preHandler: requireAuth, schema: { tags: ['account'], summary: 'Current user and organization memberships' } }, async (request) => {
    const memberships = await service.listMemberships(request.user!.id);
    return ok({ user: request.user, memberships });
  });

  app.post('/orgs', { preHandler: requireAuth, schema: { tags: ['organizations'], summary: 'Create an accounting firm workspace', body: orgBody } }, async (request, reply) => {
    const org = await service.createOrganization(request.user!.id, request.ip, request.body);
    return reply.status(201).send(ok(org));
  });

  app.get('/orgs/:orgId', { preHandler: requireOrg('org:read'), schema: { tags: ['organizations'], params: orgParams } }, async (request) => {
    const org = await service.getOrganization(request.params.orgId);
    return ok({ ...org, role: request.membership!.role });
  });

  app.patch(
    '/orgs/:orgId',
    {
      preHandler: requireOrg('org:update'),
      schema: {
        tags: ['organizations'],
        params: orgParams,
        body: orgBody.partial().extend({
          fileRetentionDays: z.number().int().min(30).max(3650).optional(),
          reconciliationDefaults: reconciliationDefaultsSchema.nullable().optional(),
        }),
      },
    },
    async (request) => ok(await service.updateOrganization(contextOf(request), request.body)),
  );

  app.delete(
    '/orgs/:orgId',
    {
      preHandler: requireOrg('org:delete'),
      schema: {
        tags: ['organizations'],
        summary: 'Permanently delete the organization and all of its data',
        params: orgParams,
        body: z.object({ confirmName: z.string() }),
      },
    },
    async (request, reply) => {
      await service.deleteOrganization(contextOf(request), request.body.confirmName);
      return reply.status(204).send();
    },
  );

  // --- Members ---
  app.get('/orgs/:orgId/members', { preHandler: requireOrg('members:read'), schema: { tags: ['members'], params: orgParams } }, async (request) =>
    ok(await service.listMembers(request.params.orgId)),
  );

  app.patch(
    '/orgs/:orgId/members/:memberId',
    {
      preHandler: requireOrg('members:manage'),
      schema: { tags: ['members'], params: orgParams.extend({ memberId: uuid }), body: z.object({ role }) },
    },
    async (request) =>
      ok(await service.updateMemberRole(contextOf(request), request.membership!.role, request.params.memberId, request.body.role)),
  );

  // Members may remove themselves (leave); removing others requires members:manage, enforced in the service.
  app.delete(
    '/orgs/:orgId/members/:memberId',
    { preHandler: requireOrg('members:read'), schema: { tags: ['members'], params: orgParams.extend({ memberId: uuid }) } },
    async (request, reply) => {
      await service.removeMember(contextOf(request), request.membership!.role, request.params.memberId);
      return reply.status(204).send();
    },
  );

  // --- Invitations ---
  app.get('/orgs/:orgId/invitations', { preHandler: requireOrg('members:manage'), schema: { tags: ['members'], params: orgParams } }, async (request) =>
    ok(await service.listInvitations(request.params.orgId)),
  );

  app.post(
    '/orgs/:orgId/invitations',
    {
      preHandler: requireOrg('members:manage'),
      schema: {
        tags: ['members'],
        summary: 'Invite a staff member. Returns a one-time link to share; no email is sent in V1.',
        params: orgParams,
        body: z.object({ email: z.string().trim().email().max(254), role }),
      },
    },
    async (request, reply) => {
      const { invitation, token } = await service.createInvitation(contextOf(request), request.membership!.role, request.body.email, request.body.role);
      const base = env.APP_URL ?? env.BETTER_AUTH_URL;
      return reply.status(201).send(ok({ ...invitation, tokenHash: undefined, inviteUrl: `${base}/invite/${token}` }));
    },
  );

  app.delete(
    '/orgs/:orgId/invitations/:invitationId',
    { preHandler: requireOrg('members:manage'), schema: { tags: ['members'], params: orgParams.extend({ invitationId: uuid }) } },
    async (request, reply) => {
      await service.revokeInvitation(contextOf(request), request.params.invitationId);
      return reply.status(204).send();
    },
  );

  const tokenParams = z.object({ token: z.string().min(20).max(100) });
  app.get(
    '/invitations/:token',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } }, schema: { tags: ['members'], summary: 'Preview an invitation', params: tokenParams } },
    async (request) => ok(await service.previewInvitation(request.params.token)),
  );

  app.post(
    '/invitations/:token/accept',
    { preHandler: requireAuth, config: { rateLimit: { max: 20, timeWindow: '1 minute' } }, schema: { tags: ['members'], params: tokenParams } },
    async (request) => ok(await service.acceptInvitation(request.params.token, request.user!, request.ip)),
  );
};

export default routes;
