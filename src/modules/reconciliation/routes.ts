import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { contextOf } from '../../lib/audit.js';
import { paginationQuery } from '../../lib/pagination.js';
import { ok } from '../../lib/response.js';
import { clientParams, optionalText, orgParams, sessionParams, uuid } from '../../lib/schemas.js';
import { requireOrg } from '../../plugins/auth.js';
import * as review from './review.js';
import * as service from './service.js';

const resultParams = sessionParams.extend({ resultId: uuid });
const note = optionalText(1000);
const category = z.enum(['matched', 'review', 'unresolved', 'unmatched_purchase']);

export const resultQuery = z.object({
  category: category.optional(),
  status: z.enum(['auto_matched', 'suggested', 'ambiguous', 'unmatched', 'confirmed', 'rejected', 'manually_matched']).optional(),
  issue: z.string().regex(/^[A-Z_]{3,40}$/).optional(),
  resolution: z.enum(['open', 'resolved']).optional(),
  followUpType: z.enum(['missing_invoice', 'buyer_pin', 'invoice_correction', 'supporting_documents']).optional(),
  search: z.string().trim().max(100).optional(),
  sort: z.enum(service.RESULT_SORTS).default('row'),
});

const routes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/orgs/:orgId/clients/:clientId/reconciliations',
    {
      preHandler: requireOrg('reconciliation:run'),
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: {
        tags: ['reconciliation'],
        summary: 'Run a reconciliation of a processed expense file against a processed eTIMS purchase file',
        params: clientParams,
        body: z.object({
          expenseFileId: uuid,
          purchaseFileId: uuid,
          periodLabel: optionalText(60),
          settings: z
            .object({
              dateToleranceDays: z.number().int().min(0).max(90),
              amountToleranceCents: z.number().int().min(0).max(10_000_000),
              amountTolerancePercent: z.number().min(0).max(10),
              nameSimilarityThreshold: z.number().min(0.5).max(1),
            })
            .partial()
            .optional(),
        }),
      },
    },
    async (request, reply) => {
      const session = await service.runReconciliation(contextOf(request), request.params.clientId, request.body);
      return reply.status(201).send(ok(session));
    },
  );

  app.get(
    '/orgs/:orgId/reconciliations',
    {
      preHandler: requireOrg('reconciliation:read'),
      schema: { tags: ['reconciliation'], params: orgParams, querystring: paginationQuery.extend({ clientId: uuid.optional() }) },
    },
    async (request) => {
      const { items, meta } = await service.listSessions(request.params.orgId, request.query);
      return ok(items, meta);
    },
  );

  app.get(
    '/orgs/:orgId/reconciliations/:sessionId',
    { preHandler: requireOrg('reconciliation:read'), schema: { tags: ['reconciliation'], summary: 'Session with live summary', params: sessionParams } },
    async (request) => ok(await service.getSession(request.params.orgId, request.params.sessionId)),
  );

  app.delete(
    '/orgs/:orgId/reconciliations/:sessionId',
    { preHandler: requireOrg('reconciliation:delete'), schema: { tags: ['reconciliation'], params: sessionParams } },
    async (request, reply) => {
      await service.deleteSession(contextOf(request), request.params.sessionId);
      return reply.status(204).send();
    },
  );

  app.get(
    '/orgs/:orgId/reconciliations/:sessionId/results',
    {
      preHandler: requireOrg('reconciliation:read'),
      schema: { tags: ['reconciliation'], params: sessionParams, querystring: paginationQuery.extend(resultQuery.shape) },
    },
    async (request) => {
      const { items, meta } = await service.listResults(request.params.orgId, request.params.sessionId, request.query);
      return ok(items, meta);
    },
  );

  app.get(
    '/orgs/:orgId/reconciliations/:sessionId/results/:resultId',
    { preHandler: requireOrg('reconciliation:read'), schema: { tags: ['reconciliation'], params: resultParams } },
    async (request) => ok(await service.getResult(request.params.orgId, request.params.sessionId, request.params.resultId)),
  );

  app.get(
    '/orgs/:orgId/reconciliations/:sessionId/available-purchases',
    {
      preHandler: requireOrg('reconciliation:read'),
      schema: {
        tags: ['reconciliation'],
        summary: 'Unlinked eTIMS records available for manual matching',
        params: sessionParams,
        querystring: paginationQuery.extend({ search: z.string().trim().max(100).optional() }),
      },
    },
    async (request) => {
      const { items, meta } = await service.availablePurchases(request.params.orgId, request.params.sessionId, request.query);
      return ok(items, meta);
    },
  );

  /** Generic so each route keeps full type inference for its own body schema. */
  const reviewOpts = <B extends z.ZodTypeAny>(summary: string, body: B) => ({
    preHandler: requireOrg('reconciliation:review'),
    schema: { tags: ['review'], summary, params: resultParams, body },
  });
  const noteBody = z.object({ note });

  app.post('/orgs/:orgId/reconciliations/:sessionId/results/:resultId/confirm', reviewOpts('Confirm a suggested match', noteBody), async (request) => {
    const { sessionId, resultId } = request.params;
    return ok(await review.confirmMatch(contextOf(request), sessionId, resultId, request.body.note));
  });

  app.post('/orgs/:orgId/reconciliations/:sessionId/results/:resultId/reject', reviewOpts('Reject a suggested or confirmed match', noteBody), async (request) => {
    const { sessionId, resultId } = request.params;
    return ok(await review.rejectMatch(contextOf(request), sessionId, resultId, request.body.note));
  });

  app.post(
    '/orgs/:orgId/reconciliations/:sessionId/results/:resultId/match',
    reviewOpts('Manually match an expense to an unlinked eTIMS record', z.object({ purchaseRecordId: uuid, note })),
    async (request) => {
      const { sessionId, resultId } = request.params;
      return ok(await review.manualMatch(contextOf(request), sessionId, resultId, request.body.purchaseRecordId, request.body.note));
    },
  );

  const resolutionBody = z
    .object({ resolution: z.enum(['open', 'resolved']), note })
    .refine((b) => b.resolution === 'open' || (b.note != null && b.note.length > 0), { message: 'Add a note explaining how the item was resolved.', path: ['note'] });
  app.post(
    '/orgs/:orgId/reconciliations/:sessionId/results/:resultId/resolution',
    reviewOpts('Mark an item as resolved after investigation, or re-open it', resolutionBody),
    async (request) => {
      const { sessionId, resultId } = request.params;
      return ok(await review.setResolution(contextOf(request), sessionId, resultId, request.body.resolution, request.body.note));
    },
  );

  app.post(
    '/orgs/:orgId/reconciliations/:sessionId/results/bulk-confirm',
    {
      preHandler: requireOrg('reconciliation:review'),
      schema: { tags: ['review'], summary: 'Confirm several suggested matches', params: sessionParams, body: z.object({ resultIds: z.array(uuid).min(1).max(500), note }) },
    },
    async (request) => ok(await review.bulkConfirm(contextOf(request), request.params.sessionId, request.body.resultIds, request.body.note)),
  );
};

export default routes;
