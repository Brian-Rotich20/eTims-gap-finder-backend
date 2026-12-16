import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { contextOf } from '../../lib/audit.js';
import { badRequest } from '../../lib/errors.js';
import { paginationQuery } from '../../lib/pagination.js';
import { ok } from '../../lib/response.js';
import { clientParams, orgParams, uuid } from '../../lib/schemas.js';
import { requireOrg } from '../../plugins/auth.js';
import * as service from './service.js';

const fileKind = z.enum(['expenses', 'purchases']);
const fileParams = orgParams.extend({ fileId: uuid });
const mappableField = z.enum(['supplierName', 'supplierPin', 'invoiceNumber', 'invoiceDate', 'amount', 'vatAmount', 'description', 'reference', 'buyerPin']);

const routes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/orgs/:orgId/clients/:clientId/files',
    {
      preHandler: requireOrg('files:upload'),
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        tags: ['files'],
        summary: 'Upload an expense ledger or eTIMS purchase export (multipart/form-data, field "file"; .csv or .xlsx)',
        consumes: ['multipart/form-data'],
        params: clientParams,
        querystring: z.object({ kind: fileKind }),
      },
    },
    async (request, reply) => {
      if (!request.isMultipart()) throw badRequest('Send the file as multipart/form-data in a field named "file".');
      const part = await request.file();
      if (!part || part.fieldname !== 'file') throw badRequest('Send the file in a field named "file".');
      const buffer = await part.toBuffer();
      const result = await service.uploadFile(contextOf(request), request.params.clientId, request.query.kind, part.filename, buffer);
      return reply.status(201).send(ok(result));
    },
  );

  app.get(
    '/orgs/:orgId/clients/:clientId/files',
    { preHandler: requireOrg('clients:read'), schema: { tags: ['files'], params: clientParams, querystring: z.object({ kind: fileKind.optional() }) } },
    async (request) => ok(await service.listFiles(request.params.orgId, request.params.clientId, request.query.kind)),
  );

  app.get('/orgs/:orgId/files/:fileId', { preHandler: requireOrg('clients:read'), schema: { tags: ['files'], params: fileParams } }, async (request) =>
    ok(await service.getFile(request.params.orgId, request.params.fileId)),
  );

  app.get(
    '/orgs/:orgId/files/:fileId/preview',
    { preHandler: requireOrg('clients:read'), schema: { tags: ['files'], summary: 'Headers, sample rows and suggested column mapping', params: fileParams } },
    async (request) => ok(await service.previewFile(request.params.orgId, request.params.fileId)),
  );

  app.post(
    '/orgs/:orgId/files/:fileId/mapping',
    {
      preHandler: requireOrg('files:upload'),
      schema: {
        tags: ['files'],
        summary: 'Apply a column mapping, validate rows and store records',
        params: fileParams,
        body: z.object({
          mapping: z.partialRecord(mappableField, z.string().max(200).nullable()),
          dateFormat: z.enum(['auto', 'DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD']).default('auto'),
        }),
      },
    },
    async (request) => ok(await service.processFile(contextOf(request), request.params.fileId, request.body.mapping, request.body.dateFormat)),
  );

  app.get(
    '/orgs/:orgId/files/:fileId/records',
    { preHandler: requireOrg('clients:read'), schema: { tags: ['files'], params: fileParams, querystring: paginationQuery } },
    async (request) => {
      const { items, meta } = await service.listRecords(request.params.orgId, request.params.fileId, request.query);
      return ok(items, meta);
    },
  );

  app.delete('/orgs/:orgId/files/:fileId', { preHandler: requireOrg('files:delete'), schema: { tags: ['files'], params: fileParams } }, async (request, reply) => {
    await service.removeFile(contextOf(request), request.params.fileId);
    return reply.status(204).send();
  });
};

export default routes;
