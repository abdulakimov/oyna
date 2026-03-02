import { Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';
import type { PgDb, TunnelMetadata, TunnelStore } from './types.js';

export function createPgTunnelStore(connectionString: string): { store: TunnelStore; db: PgDb; pool: Pool } {
  const pool = new Pool({ connectionString });
  const db: PgDb = new Kysely({
    dialect: new PostgresDialect({ pool }),
  });

  const store: TunnelStore = {
    async findTunnelById(tunnelId: string): Promise<TunnelMetadata | null> {
      const row = await db
        .selectFrom('tunnels')
        .select(['id', 'mode', 'reserved_subdomain', 'status'])
        .where('id', '=', tunnelId)
        .executeTakeFirst();

      if (!row) {
        return null;
      }

      return {
        id: row.id,
        mode: row.mode,
        reservedSubdomain: row.reserved_subdomain,
        status: row.status,
      };
    },

    async healthcheck(): Promise<boolean> {
      const row = await db
        .selectNoFrom((eb) => eb.val(1).as('ok'))
        .executeTakeFirst()
        .catch(() => null);
      return row?.ok === 1;
    },
  };

  return { store, db, pool };
}
