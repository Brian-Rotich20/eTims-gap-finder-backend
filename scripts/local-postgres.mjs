// Development fallback for machines without Docker: runs a real PostgreSQL 16 server from npm binaries
// with the same credentials and port as docker-compose.yml, so .env needs no changes.
// Usage: npm run db:local   (Ctrl+C to stop; data persists in ./.pgdata)
import EmbeddedPostgres from 'embedded-postgres';
import { existsSync } from 'node:fs';

const dataDir = './.pgdata';
const pg = new EmbeddedPostgres({
  databaseDir: dataDir,
  user: 'etims',
  password: 'etims_dev_password',
  port: Number(process.env.LOCAL_PG_PORT ?? 5433),
  persistent: true,
  onLog: () => {},
});

const fresh = !existsSync(dataDir);
if (fresh) await pg.initialise();
await pg.start();
for (const name of ['etims', 'etims_test']) {
  try {
    await pg.createDatabase(name);
  } catch {
    // Already exists.
  }
}
console.log(`PostgreSQL running on localhost:${process.env.LOCAL_PG_PORT ?? 5433} (databases: etims, etims_test). Ctrl+C to stop.`);

const stop = async () => {
  await pg.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
