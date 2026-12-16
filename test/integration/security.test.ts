import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/client.js';
import { clientFor, getApp, resetDb, setupReconciliationFixture, signUp } from './helpers.js';

beforeEach(resetDb);
afterAll(async () => {
  await (await getApp()).close();
  await pool.end();
});

describe('authentication', () => {
  it('rejects unauthenticated access to protected endpoints', async () => {
    const anon = clientFor('');
    expect((await anon.json('GET', '/api/me')).status).toBe(401);
    expect((await anon.json('POST', '/api/orgs', { name: 'X Firm' })).status).toBe(401);
    expect((await anon.json('GET', '/api/orgs/00000000-0000-0000-0000-000000000000/clients')).status).toBe(401);
  });

  it('creates a workspace with the creator as owner and a trial subscription', async () => {
    const owner = await signUp('owner@example.test');
    const created = await owner.json('POST', '/api/orgs', { name: 'Kamau & Co Accountants', kraPin: 'p050000001z' });
    expect(created.status).toBe(201);
    expect(created.body.data.kraPin).toBe('P050000001Z');
    const me = await owner.json('GET', '/api/me');
    expect(me.body.data.memberships).toEqual([expect.objectContaining({ name: 'Kamau & Co Accountants', role: 'owner' })]);
    const org = await owner.json('GET', `/api/orgs/${created.body.data.id}`);
    expect(org.body.data.subscription).toMatchObject({ plan: 'trial', status: 'trialing' });
  });

  it('returns a consistent validation error envelope', async () => {
    const owner = await signUp('owner@example.test');
    const res = await owner.json('POST', '/api/orgs', { name: 'A' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details[0].path).toBe('name');
  });
});

describe('tenant isolation', () => {
  it('never exposes another organization’s clients, files, reconciliations or exports', async () => {
    const a = await signUp('a@example.test');
    const b = await signUp('b@example.test');
    const fx = await setupReconciliationFixture(a);
    const run = await a.json('POST', `/api/orgs/${fx.orgId}/clients/${fx.clientId}/reconciliations`, {
      expenseFileId: fx.expenseFileId,
      purchaseFileId: fx.purchaseFileId,
    });
    expect(run.status).toBe(201);
    const sessionId = run.body.data.id;

    const probes = [
      `/api/orgs/${fx.orgId}`,
      `/api/orgs/${fx.orgId}/clients`,
      `/api/orgs/${fx.orgId}/clients/${fx.clientId}`,
      `/api/orgs/${fx.orgId}/files/${fx.expenseFileId}/preview`,
      `/api/orgs/${fx.orgId}/reconciliations/${sessionId}`,
      `/api/orgs/${fx.orgId}/reconciliations/${sessionId}/results`,
      `/api/orgs/${fx.orgId}/reconciliations/${sessionId}/exports/all_results_csv`,
      `/api/orgs/${fx.orgId}/dashboard`,
    ];
    for (const url of probes) {
      const res = await b.request('GET', url);
      expect(res.statusCode, url).toBe(404);
      expect(res.body).not.toContain('Acme');
    }

    // B's own organization cannot reference A's records by ID.
    const bOrg = (await b.json('POST', '/api/orgs', { name: 'Other Firm' })).body.data.id;
    const bClient = (await b.json('POST', `/api/orgs/${bOrg}/clients`, { businessName: 'Beta Ltd', kraPin: 'P052222222B' })).body.data.id;
    expect((await b.json('GET', `/api/orgs/${bOrg}/files/${fx.expenseFileId}`)).status).toBe(404);
    expect((await b.json('GET', `/api/orgs/${bOrg}/reconciliations/${sessionId}`)).status).toBe(404);
    expect((await b.json('GET', `/api/orgs/${bOrg}/clients/${fx.clientId}`)).status).toBe(404);
    const crossRun = await b.json('POST', `/api/orgs/${bOrg}/clients/${bClient}/reconciliations`, {
      expenseFileId: fx.expenseFileId,
      purchaseFileId: fx.purchaseFileId,
    });
    expect(crossRun.status).toBe(404);
    expect((await b.json('DELETE', `/api/orgs/${bOrg}/files/${fx.expenseFileId}`)).status).toBe(404);
    expect((await a.json('GET', `/api/orgs/${fx.orgId}/files/${fx.expenseFileId}`)).status).toBe(200);
  });
});

describe('roles and invitations', () => {
  it('lets an invited accountant work but not administer', async () => {
    const owner = await signUp('owner@example.test');
    const orgId = (await owner.json('POST', '/api/orgs', { name: 'Firm One' })).body.data.id;
    const client = (await owner.json('POST', `/api/orgs/${orgId}/clients`, { businessName: 'Acme', kraPin: 'P051111111A' })).body.data;

    const invite = await owner.json('POST', `/api/orgs/${orgId}/invitations`, { email: 'Staff@Example.test', role: 'accountant' });
    expect(invite.status).toBe(201);
    expect(invite.body.data.tokenHash).toBeUndefined();
    const token = invite.body.data.inviteUrl.split('/invite/')[1];

    const stranger = await signUp('stranger@example.test');
    expect((await stranger.json('POST', `/api/invitations/${token}/accept`)).status).toBe(403);

    const staff = await signUp('staff@example.test');
    expect((await staff.json('GET', `/api/invitations/${token}`)).body.data.organizationName).toBe('Firm One');
    expect((await staff.json('POST', `/api/invitations/${token}/accept`)).status).toBe(200);
    expect((await staff.json('POST', `/api/invitations/${token}/accept`)).status).toBe(404);

    expect((await staff.json('GET', `/api/orgs/${orgId}/clients`)).body.data).toHaveLength(1);
    expect((await staff.json('POST', `/api/orgs/${orgId}/clients`, { businessName: 'Beta', kraPin: 'P052222222B' })).status).toBe(201);
    expect((await staff.json('DELETE', `/api/orgs/${orgId}/clients/${client.id}`)).status).toBe(403);
    expect((await staff.json('POST', `/api/orgs/${orgId}/invitations`, { email: 'x@example.test', role: 'admin' })).status).toBe(403);
    expect((await staff.json('PATCH', `/api/orgs/${orgId}`, { name: 'Renamed' })).status).toBe(403);
    expect((await staff.json('GET', `/api/orgs/${orgId}/audit-logs`)).status).toBe(403);
  });

  it('protects the last owner and owner-only actions', async () => {
    const owner = await signUp('owner@example.test');
    const orgId = (await owner.json('POST', '/api/orgs', { name: 'Firm One' })).body.data.id;
    const members = (await owner.json('GET', `/api/orgs/${orgId}/members`)).body.data;
    expect((await owner.json('PATCH', `/api/orgs/${orgId}/members/${members[0].id}`, { role: 'admin' })).status).toBe(409);
    expect((await owner.json('DELETE', `/api/orgs/${orgId}/members/${members[0].id}`)).status).toBe(409);

    const token = (await owner.json('POST', `/api/orgs/${orgId}/invitations`, { email: 'admin@example.test', role: 'admin' })).body.data.inviteUrl.split('/invite/')[1];
    const admin = await signUp('admin@example.test');
    await admin.json('POST', `/api/invitations/${token}/accept`);
    expect((await admin.json('PATCH', `/api/orgs/${orgId}/members/${members[0].id}`, { role: 'accountant' })).status).toBe(403);
    expect((await admin.json('DELETE', `/api/orgs/${orgId}`, { confirmName: 'Firm One' })).status).toBe(403);
    expect((await owner.json('DELETE', `/api/orgs/${orgId}`, { confirmName: 'wrong' })).status).toBe(400);
    expect((await owner.json('DELETE', `/api/orgs/${orgId}`, { confirmName: 'Firm One' })).status).toBe(204);
    expect((await owner.json('GET', `/api/orgs/${orgId}`)).status).toBe(404);
  });

  it('enforces plan seat limits on invitations', async () => {
    const owner = await signUp('owner@example.test');
    const orgId = (await owner.json('POST', '/api/orgs', { name: 'Firm One' })).body.data.id;
    expect((await owner.json('POST', `/api/orgs/${orgId}/invitations`, { email: 'a@example.test', role: 'accountant' })).status).toBe(201);
    expect((await owner.json('POST', `/api/orgs/${orgId}/invitations`, { email: 'b@example.test', role: 'accountant' })).status).toBe(201);
    const third = await owner.json('POST', `/api/orgs/${orgId}/invitations`, { email: 'c@example.test', role: 'accountant' });
    expect(third.status).toBe(409);
    expect(third.body.error.message).toMatch(/3 staff seats/);
  });
});

describe('client validation', () => {
  it('validates KRA PIN format and uniqueness per organization', async () => {
    const owner = await signUp('owner@example.test');
    const orgId = (await owner.json('POST', '/api/orgs', { name: 'Firm One' })).body.data.id;
    expect((await owner.json('POST', `/api/orgs/${orgId}/clients`, { businessName: 'Acme', kraPin: '12345' })).status).toBe(400);
    expect((await owner.json('POST', `/api/orgs/${orgId}/clients`, { businessName: 'Acme', kraPin: 'P051111111A' })).status).toBe(201);
    const dup = await owner.json('POST', `/api/orgs/${orgId}/clients`, { businessName: 'Acme 2', kraPin: 'p051111111a' });
    expect(dup.status).toBe(409);
  });
});
