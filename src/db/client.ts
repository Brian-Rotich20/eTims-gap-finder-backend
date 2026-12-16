import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { env } from '../config/env.js';
import * as schema from './schema/index.js';

export const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 10 });

export const db = drizzle(pool, { schema, casing: 'snake_case' });

export type Database = NodePgDatabase<typeof schema>;
/** Either the root database handle or a transaction. Services accept this so callers can compose transactions. */
export type Tx = Database | Parameters<Parameters<Database['transaction']>[0]>[0];
