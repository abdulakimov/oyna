import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';

export async function runMigrations(connectionString: string, migrationsDir: string): Promise<void> {
  const pool = new Pool({ connectionString });

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
    `);

    const entries = await fs.readdir(migrationsDir);
    const files = entries.filter((name) => name.endsWith('.sql')).sort();

    for (const file of files) {
      const alreadyApplied = await pool.query('SELECT id FROM schema_migrations WHERE id = $1', [file]);
      if (alreadyApplied.rowCount && alreadyApplied.rowCount > 0) {
        continue;
      }

      const migrationSql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
      await pool.query('BEGIN');
      try {
        await pool.query(migrationSql);
        await pool.query('INSERT INTO schema_migrations(id) VALUES ($1)', [file]);
        await pool.query('COMMIT');
      } catch (error) {
        await pool.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    await pool.end();
  }
}

export function resolveMigrationsDir(metaUrl: string): string {
  const file = fileURLToPath(metaUrl);
  return path.resolve(path.dirname(file), '../../migrations');
}
