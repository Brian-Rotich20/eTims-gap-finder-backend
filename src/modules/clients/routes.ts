import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { contextOf } from '../../lib/audit.js';
import { paginationQuery } from '../../lib/pagination.js';
import { ok } from '../../lib/response.js';
import { clientParams, kraPin, optionalEmail, optionalPhone, optionalText, orgParams } from '../../lib/schemas.js';
import { requireOrg } from '../../plugins/auth.js';
import * as service from './service.js';

const clientBody = z.object({
  businessName: z.string().trim().min(2).max(200),
  kraPin,
  contactName: optionalText(120),
  contactEmail: optionalEmail,
  contactPhone: optionalPhone,
  taxProfile: optionalText(200),
  vatRatePercent: z.number().min(0).max(100).nullish().transform((v) => v ?? null),
  notes: optionalText(2000),
});

const routes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/orgs/:orgId/clients',
    {
      preHandler: requireOrg('clients:read'),
      schema: {
        tags: ['clients'],
        params: orgParams,
        querystring: paginationQuery.extend({
          search: z.string().trim().max(100).optional(),
          archived: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
        }),
      },
    },
    async (request) => {
      const { items, meta } = await service.listClients(request.params.orgId, request.query);
      return ok(items, meta);
    },
  );

  app.post(
    '/orgs/:orgId/clients',
    { preHandler: requireOrg('clients:write'), schema: { tags: ['clients'], params: orgParams, body: clientBody } },
    async (request, reply) => reply.status(201).send(ok(await service.createClient(contextOf(request), request.body))),
  );

  app.get('/orgs/:orgId/clients/:clientId', { preHandler: requireOrg('clients:read'), schema: { tags: ['clients'], params: clientParams } }, async (request) => {
    const { orgId, clientId } = request.params;
    const [client, history] = await Promise.all([service.getClient(orgId, clientId), service.clientHistory(orgId, clientId)]);
    return ok({ ...client, reconciliations: history });
  });

  app.patch(
    '/orgs/:orgId/clients/:clientId',
    {
      preHandler: requireOrg('clients:write'),
      schema: { tags: ['clients'], params: clientParams, body: clientBody.partial().extend({ archived: z.boolean().optional() }) },
    },
    async (request) => ok(await service.updateClient(contextOf(request), request.params.clientId, request.body)),
  );

  app.delete(
    '/orgs/:orgId/clients/:clientId',
    {
      preHandler: requireOrg('clients:delete'),
      schema: { tags: ['clients'], summary: 'Permanently delete a client and all of its files and reconciliations', params: clientParams },
    },
    async (request, reply) => {
      await service.deleteClient(contextOf(request), request.params.clientId);
      return reply.status(204).send();
    },
  );
};

export default routes;
