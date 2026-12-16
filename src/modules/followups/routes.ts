import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { contextOf } from '../../lib/audit.js';
import { ok } from '../../lib/response.js';
import { sessionParams, uuid } from '../../lib/schemas.js';
import { requireOrg } from '../../plugins/auth.js';
import * as service from './service.js';

const followUpParams = sessionParams.extend({ followUpId: uuid });

const routes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/orgs/:orgId/reconciliations/:sessionId/follow-ups/generate',
    {
      preHandler: requireOrg('suppliers:write'),
      schema: { tags: ['follow-ups'], summary: 'Regenerate draft supplier follow-up messages (never sent automatically)', params: sessionParams },
    },
    async (request) => ok(await service.generateFollowUps(contextOf(request), request.params.sessionId)),
  );

  app.get(
    '/orgs/:orgId/reconciliations/:sessionId/follow-ups',
    { preHandler: requireOrg('reconciliation:read'), schema: { tags: ['follow-ups'], params: sessionParams } },
    async (request) => ok(await service.listFollowUps(request.params.orgId, request.params.sessionId)),
  );

  app.get(
    '/orgs/:orgId/reconciliations/:sessionId/follow-ups/:followUpId/items',
    { preHandler: requireOrg('reconciliation:read'), schema: { tags: ['follow-ups'], params: followUpParams } },
    async (request) => ok(await service.followUpItems(request.params.orgId, request.params.sessionId, request.params.followUpId)),
  );

  app.patch(
    '/orgs/:orgId/reconciliations/:sessionId/follow-ups/:followUpId',
    {
      preHandler: requireOrg('suppliers:write'),
      schema: {
        tags: ['follow-ups'],
        summary: 'Edit a message or record that it was sent / resolved',
        params: followUpParams,
        body: z
          .object({
            status: z.enum(['draft', 'sent', 'resolved']),
            whatsappMessage: z.string().trim().min(1).max(5000),
            emailSubject: z.string().trim().min(1).max(200),
            emailBody: z.string().trim().min(1).max(10000),
          })
          .partial(),
      },
    },
    async (request) => ok(await service.updateFollowUp(contextOf(request), request.params.sessionId, request.params.followUpId, request.body)),
  );
};

export default routes;
