import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { contextOf } from '../../lib/audit.js';
import { ok } from '../../lib/response.js';
import { sessionParams } from '../../lib/schemas.js';
import { requireOrg } from '../../plugins/auth.js';
import * as service from './service.js';

const routes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/orgs/:orgId/reconciliations/:sessionId/exports/:type',
    {
      preHandler: requireOrg('reports:export'),
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        tags: ['reports'],
        summary: 'Download a report. CSV cells are protected against spreadsheet formula injection.',
        params: sessionParams.extend({ type: z.enum(service.REPORT_TYPES) }),
      },
    },
    async (request, reply) => {
      const file = await service.generateReport({ ...contextOf(request), userName: request.user!.name }, request.params.sessionId, request.params.type);
      return reply
        .header('content-type', file.contentType)
        .header('content-disposition', `attachment; filename="${file.filename}"`)
        .header('cache-control', 'no-store')
        .send(file.body);
    },
  );

  app.get(
    '/orgs/:orgId/reconciliations/:sessionId/exports',
    { preHandler: requireOrg('reconciliation:read'), schema: { tags: ['reports'], summary: 'Export history', params: sessionParams } },
    async (request) => ok(await service.listReports(request.params.orgId, request.params.sessionId)),
  );
};

export default routes;
