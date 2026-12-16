/**
 * Data-retention job: deletes stored source files older than each organization's fileRetentionDays.
 * Parsed records and reconciliation results are kept (they hold the snapshots that reports use);
 * delete the client or the reconciliation to remove those.
 *
 * Run daily, e.g. from cron: npm run retention:purge
 */
import { and, eq, isNotNull, lt, sql } from 'drizzle-orm';
import { db, pool } from '../db/client.js';
import { organizations, uploadedFiles } from '../db/schema/index.js';
import { recordAudit } from '../lib/audit.js';
import { deleteFile } from '../lib/storage.js';

const expired = await db
  .select({ id: uploadedFiles.id, organizationId: uploadedFiles.organizationId, storageKey: uploadedFiles.storageKey })
  .from(uploadedFiles)
  .innerJoin(organizations, eq(organizations.id, uploadedFiles.organizationId))
  .where(
    and(
      isNotNull(uploadedFiles.storageKey),
      lt(uploadedFiles.createdAt, sql`now() - make_interval(days => ${organizations.fileRetentionDays})`),
    ),
  );

let purged = 0;
for (const file of expired) {
  await deleteFile(file.storageKey);
  await db.transaction(async (tx) => {
    await tx.update(uploadedFiles).set({ storageKey: null, purgedAt: new Date() }).where(eq(uploadedFiles.id, file.id));
    await recordAudit(tx, {
      organizationId: file.organizationId,
      actorUserId: null,
      action: 'file.purged',
      entityType: 'file',
      entityId: file.id,
      metadata: { reason: 'retention_policy' },
    });
  });
  purged++;
}
console.log(`Purged ${purged} expired source file(s).`);
await pool.end();
