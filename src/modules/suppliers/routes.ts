import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { contextOf } from '../../lib/audit.js';
import { paginationQuery } from '../../lib/pagination.js';
import { ok } from '../../lib/response.js';
import { optionalEmail, optionalPhone, optionalText, orgParams, uuid } from '../../lib/schemas.js';
import { requireOrg } from '../../plugins/auth.js';
import * as service from './service.js';

const routes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/orgs/:orgId/suppliers',
    {
      preHandler: requireOrg('clients:read'),
      schema: { tags: ['suppliers'], params: orgParams, querystring: paginationQuery.extend({ search: z.string().trim().max(100).optional() }) },
    },
    async (request) => {
      const { items, meta } = await service.listSuppliers(request.params.orgId, request.query);
      return ok(items, meta);
    },
  );

  app.patch(
    '/orgs/:orgId/suppliers/:supplierId',
    {
      preHandler: requireOrg('suppliers:write'),
      schema: {
        tags: ['suppliers'],
        summary: 'Update supplier contact details used for follow-ups',
        params: orgParams.extend({ supplierId: uuid }),
        body: z.object({ contactName: optionalText(120), email: optionalEmail, phone: optionalPhone }).partial(),
      },
    },
    async (request) => ok(await service.updateSupplier(contextOf(request), request.params.supplierId, request.body)),
  );
};

export default routes;
