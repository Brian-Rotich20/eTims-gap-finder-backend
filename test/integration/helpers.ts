import { readFileSync } from 'node:fs';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../../src/app.js';
import { db } from '../../src/db/client.js';

export const ORIGIN = 'http://localhost:3000';
export const SAMPLES = path.resolve(import.meta.dirname, '../../samples');
export const sample = (name: string) => readFileSync(path.join(SAMPLES, name));

let app: FastifyInstance | null = null;
export async function getApp(): Promise<FastifyInstance> {
  if (!app) {
    app = await buildApp();
    await app.ready();
  }
  return app;
}

const TABLES = [
  'generated_reports',
  'supplier_follow_ups',
  'match_results',
  'reconciliation_sessions',
  'expense_records',
  'purchase_records',
  'uploaded_files',
  'suppliers',
  'clients',
  'invitations',
  'subscriptions',
  'audit_logs',
  'organization_members',
  'organizations',
  'session',
  'account',
  'verification',
  '"user"',
];

export async function resetDb(): Promise<void> {
  await db.execute(sql.raw(`truncate ${TABLES.join(', ')} restart identity cascade`));
}

export interface Client {
  cookie: string;
  email: string;
  request: (method: string, url: string, body?: unknown) => Promise<LightMyRequestResponse>;
  json: <T = any>(method: string, url: string, body?: unknown) => Promise<{ status: number; body: T }>;
  upload: (url: string, filename: string, content: Buffer) => Promise<{ status: number; body: any }>;
}

function cookieFrom(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.map((c) => c.split(';')[0]).join('; ');
}

export async function signUp(email: string, name = 'Test User'): Promise<Client> {
  const a = await getApp();
  const res = await a.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    payload: { email, password: 'CorrectHorse12', name },
  });
  if (res.statusCode !== 200) throw new Error(`sign-up failed: ${res.statusCode} ${res.body}`);
  return clientFor(cookieFrom(res), email);
}

export function clientFor(cookie: string, email = ''): Client {
  const request = async (method: string, url: string, body?: unknown) => {
    const a = await getApp();
    return a.inject({
      method: method as 'GET',
      url,
      headers: { origin: ORIGIN, cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
  };
  return {
    cookie,
    email,
    request,
    json: async (method, url, body) => {
      const res = await request(method, url, body);
      return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
    },
    upload: async (url, filename, content) => {
      const a = await getApp();
      const boundary = '----etimstest' + Math.random().toString(16).slice(2);
      const payload = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        content,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const res = await a.inject({
        method: 'POST',
        url,
        headers: { origin: ORIGIN, cookie, 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload,
      });
      return { status: res.statusCode, body: JSON.parse(res.body) };
    },
  };
}

/** Creates an organization and client, uploads and maps both sample files. */
export async function setupReconciliationFixture(owner: Client) {
  const org = await owner.json('POST', '/api/orgs', { name: 'Demo Accountants LLP' });
  const orgId = org.body.data.id as string;
  const client = await owner.json('POST', `/api/orgs/${orgId}/clients`, { businessName: 'Acme Kenya Ltd', kraPin: 'P051111111A' });
  const clientId = client.body.data.id as string;
  const exp = await owner.upload(`/api/orgs/${orgId}/clients/${clientId}/files?kind=expenses`, 'ledger.csv', sample('expense-ledger-sample.csv'));
  const pur = await owner.upload(`/api/orgs/${orgId}/clients/${clientId}/files?kind=purchases`, 'etims.csv', sample('etims-purchases-sample.csv'));
  const expenseFileId = exp.body.data.file.id as string;
  const purchaseFileId = pur.body.data.file.id as string;
  await owner.json('POST', `/api/orgs/${orgId}/files/${expenseFileId}/mapping`, { mapping: exp.body.data.preview.suggestedMapping, dateFormat: 'DD/MM/YYYY' });
  await owner.json('POST', `/api/orgs/${orgId}/files/${purchaseFileId}/mapping`, { mapping: pur.body.data.preview.suggestedMapping });
  return { orgId, clientId, expenseFileId, purchaseFileId };
}
