import { Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';
import type { Database } from './types.js';

export type ControlDb = Kysely<Database>;

export function createDb(connectionString: string): { db: ControlDb; pool: Pool } {
  const pool = new Pool({ connectionString });
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
  });

  return { db, pool };
}
