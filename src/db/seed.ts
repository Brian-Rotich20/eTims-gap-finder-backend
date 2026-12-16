/**
 * Creates a demo workspace from the anonymised sample files in /samples.
 * Sign in afterwards with demo@example.test / DemoPassword123
 *
 * Usage: npm run db:seed   (safe to re-run: exits if the demo user already exists)
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { auth } from '../auth/auth.js';
import { suggestMapping } from '../parsing/mapping.js';
import { createClient } from '../modules/clients/service.js';
import { processFile, uploadFile } from '../modules/files/service.js';
import { createOrganization } from '../modules/organizations/service.js';
import { runReconciliation } from '../modules/reconciliation/service.js';
import { db, pool } from './client.js';
import { user } from './schema/index.js';

const EMAIL = 'demo@example.test';
const PASSWORD = 'DemoPassword123';
const samples = path.resolve(import.meta.dirname, '../../samples');

const [existing] = await db.select({ id: user.id }).from(user).where(eq(user.email, EMAIL));
if (existing) {
  console.log(`Demo user ${EMAIL} already exists; nothing to do.`);
  await pool.end();
  process.exit(0);
}

const { user: demo } = await auth.api.signUpEmail({ body: { email: EMAIL, password: PASSWORD, name: 'Demo Accountant' } });
const org = await createOrganization(demo.id, '127.0.0.1', {
  name: 'Demo Accountants LLP',
  kraPin: 'P050000001Z',
  contactEmail: 'office@demo-accountants.example',
  contactPhone: null,
});
const ctx = { organizationId: org.id, userId: demo.id, ipAddress: '127.0.0.1' };

const acme = await createClient(ctx, {
  businessName: 'Acme Kenya Ltd',
  kraPin: 'P051111111A',
  contactName: 'Finance Desk',
  contactEmail: 'finance@acme.example',
  contactPhone: '+254700000001',
  taxProfile: 'VAT registered, monthly returns',
  vatRatePercent: 16,
  notes: 'Sample client created from anonymised data.',
});
await createClient(ctx, {
  businessName: 'Baobab Clinics Ltd',
  kraPin: 'P052222222B',
  contactName: null,
  contactEmail: null,
  contactPhone: null,
  taxProfile: null,
  vatRatePercent: null,
  notes: null,
});

async function load(kind: 'expenses' | 'purchases', file: string, dateFormat: 'DD/MM/YYYY' | 'auto') {
  const { file: uploaded, preview } = await uploadFile(ctx, acme.id, kind, file, readFileSync(path.join(samples, file)));
  await processFile(ctx, uploaded.id, preview.suggestedMapping ?? suggestMapping(preview.headers, kind), dateFormat);
  return uploaded.id;
}
const expenseFileId = await load('expenses', 'expense-ledger-sample.csv', 'DD/MM/YYYY');
const purchaseFileId = await load('purchases', 'etims-purchases-sample.csv', 'auto');
const session = await runReconciliation(ctx, acme.id, { expenseFileId, purchaseFileId, periodLabel: 'September 2026' });

console.log(`Seeded demo workspace. Sign in as ${EMAIL} / ${PASSWORD}. Reconciliation ${session.id}.`);
await pool.end();
