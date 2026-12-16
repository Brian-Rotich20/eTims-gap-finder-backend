import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { sql } from 'drizzle-orm';
import Fastify, { type FastifyInstance } from 'fastify';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { env } from './config/env.js';
import { db } from './db/client.js';
import auditRoutes from './modules/audit/routes.js';
import clientRoutes from './modules/clients/routes.js';
import dashboardRoutes from './modules/dashboard/routes.js';
import fileRoutes from './modules/files/routes.js';
import followUpRoutes from './modules/followups/routes.js';
import organizationRoutes from './modules/organizations/routes.js';
import reconciliationRoutes from './modules/reconciliation/routes.js';
import reportRoutes from './modules/reports/routes.js';
import supplierRoutes from './modules/suppliers/routes.js';
import authPlugin from './plugins/auth.js';
import errorHandler from './plugins/error-handler.js';

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      env.NODE_ENV === 'test'
        ? false
        : {
            level: env.LOG_LEVEL,
            // Never log credentials or session cookies.
            redact: ['req.headers.cookie', 'req.headers.authorization', 'res.headers["set-cookie"]'],
          },
    trustProxy: env.NODE_ENV === 'production',
    bodyLimit: 1024 * 1024,
    genReqId: () => crypto.randomUUID(),
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Accept empty JSON bodies (e.g. sign-out, action endpoints without payload).
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    if (text.trim() === '') return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      const error = Object.assign(new Error('The request body is not valid JSON.'), { statusCode: 400, code: 'INVALID_JSON' });
      done(error, undefined);
    }
  });

  await app.register(errorHandler);
  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, { origin: env.TRUSTED_ORIGINS, credentials: true, methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] });
  await app.register(rateLimit, { global: true, max: env.NODE_ENV === 'test' ? 10_000 : 300, timeWindow: '1 minute' });
  await app.register(multipart, {
    limits: { fileSize: env.MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: 5, fieldSize: 1024 },
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'eTIMS Expense Gap Finder API',
        version: '0.1.0',
        description:
          'Reconciles client expense ledgers against eTIMS purchase records. Authentication uses Better Auth session cookies (see /api/auth/*). ' +
          'Every organization-scoped route requires membership of that organization. Matching results are not tax or regulatory conclusions.',
      },
      components: { securitySchemes: { session: { type: 'apiKey', in: 'cookie', name: 'better-auth.session_token' } } },
      security: [{ session: [] }],
    },
    transform: jsonSchemaTransform,
  });
  if (env.NODE_ENV !== 'production') await app.register(swaggerUi, { routePrefix: '/docs' });

  await app.register(authPlugin);

  app.get('/health', { schema: { tags: ['system'], summary: 'Liveness and database check' } }, async () => {
    await db.execute(sql`select 1`);
    return { data: { status: 'ok' } };
  });

  await app.register(
    async (api) => {
      await api.register(organizationRoutes);
      await api.register(clientRoutes);
      await api.register(fileRoutes);
      await api.register(reconciliationRoutes);
      await api.register(followUpRoutes);
      await api.register(reportRoutes);
      await api.register(supplierRoutes);
      await api.register(dashboardRoutes);
      await api.register(auditRoutes);
    },
    { prefix: '/api' },
  );

  return app;
}
