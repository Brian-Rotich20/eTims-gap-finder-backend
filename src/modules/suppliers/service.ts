import { and, asc, count, eq, ilike, inArray, isNull, or, sql } from 'drizzle-orm';
import { db, type Tx } from '../../db/client.js';
import { suppliers } from '../../db/schema/index.js';
import { isPlausibleKraPin, normalizePin, normalizeSupplierName } from '../../engine/index.js';
import { auditFrom, recordAudit, type RequestContext } from '../../lib/audit.js';
import { notFound } from '../../lib/errors.js';
import { offsetFor, paginationMeta, type PaginationQuery } from '../../lib/pagination.js';

/** Suppliers are identified by a well-formed PIN when one exists, otherwise by normalised name. */
export function supplierKey(name: string, pin: string | null): string {
  const p = normalizePin(pin);
  return p && isPlausibleKraPin(p) ? `pin:${p}` : `name:${normalizeSupplierName(name)}`;
}

/**
 * Ensures a supplier row exists for every distinct supplier in `records` and returns key → supplier ID.
 * Safe under concurrency: inserts use ON CONFLICT DO NOTHING and the rows are re-read afterwards.
 */
export async function resolveSupplierIds(
  tx: Tx,
  organizationId: string,
  records: readonly { supplierName: string; supplierPin: string | null }[],
): Promise<Map<string, string>> {
  const byPin = new Map<string, string>();
  const byName = new Map<string, string>();
  for (const r of records) {
    const key = supplierKey(r.supplierName, r.supplierPin);
    if (key.startsWith('pin:')) {
      if (!byPin.has(key.slice(4))) byPin.set(key.slice(4), r.supplierName);
    } else if (key.length > 5 && !byName.has(key.slice(5))) {
      byName.set(key.slice(5), r.supplierName);
    }
  }
  const result = new Map<string, string>();
  const pins = [...byPin.keys()];
  const names = [...byName.keys()];

  for (let i = 0; i < pins.length; i += 1000) {
    const chunk = pins.slice(i, i + 1000);
    await tx
      .insert(suppliers)
      .values(chunk.map((pin) => ({ organizationId, kraPin: pin, name: byPin.get(pin)!, normalizedName: normalizeSupplierName(byPin.get(pin)!) })))
      .onConflictDoNothing({ target: [suppliers.organizationId, suppliers.kraPin], where: sql`${suppliers.kraPin} is not null` });
    const rows = await tx
      .select({ id: suppliers.id, kraPin: suppliers.kraPin })
      .from(suppliers)
      .where(and(eq(suppliers.organizationId, organizationId), inArray(suppliers.kraPin, chunk)));
    for (const row of rows) result.set(`pin:${row.kraPin}`, row.id);
  }
  for (let i = 0; i < names.length; i += 1000) {
    const chunk = names.slice(i, i + 1000);
    await tx
      .insert(suppliers)
      .values(chunk.map((n) => ({ organizationId, kraPin: null, name: byName.get(n)!, normalizedName: n })))
      .onConflictDoNothing({ target: [suppliers.organizationId, suppliers.normalizedName], where: sql`${suppliers.kraPin} is null` });
    const rows = await tx
      .select({ id: suppliers.id, normalizedName: suppliers.normalizedName })
      .from(suppliers)
      .where(and(eq(suppliers.organizationId, organizationId), isNull(suppliers.kraPin), inArray(suppliers.normalizedName, chunk)));
    for (const row of rows) result.set(`name:${row.normalizedName}`, row.id);
  }
  return result;
}

export async function listSuppliers(orgId: string, q: PaginationQuery & { search?: string }) {
  const filters = [eq(suppliers.organizationId, orgId)];
  if (q.search) {
    const term = `%${q.search.replace(/[%_\\]/g, '\\$&')}%`;
    filters.push(or(ilike(suppliers.name, term), ilike(suppliers.kraPin, term))!);
  }
  const where = and(...filters);
  const [items, [total]] = await Promise.all([
    db.select().from(suppliers).where(where).orderBy(asc(suppliers.name)).limit(q.pageSize).offset(offsetFor(q)),
    db.select({ n: count() }).from(suppliers).where(where),
  ]);
  return { items, meta: paginationMeta(q.page, q.pageSize, total?.n ?? 0) };
}

export async function updateSupplier(
  ctx: RequestContext,
  supplierId: string,
  input: { contactName?: string | null; email?: string | null; phone?: string | null },
) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(suppliers)
      .set({ ...input, updatedAt: new Date() })
      .where(and(eq(suppliers.organizationId, ctx.organizationId), eq(suppliers.id, supplierId)))
      .returning();
    if (!row) throw notFound('Supplier');
    await recordAudit(tx, auditFrom(ctx, 'supplier.updated', 'supplier', supplierId, { fields: Object.keys(input) }));
    return row;
  });
}
