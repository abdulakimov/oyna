import { loadEnv, z } from '@parosat/config';
import { runMigrations, resolveMigrationsDir } from '../src/db/migrations.js';

const env = loadEnv(
  z.object({
    DATABASE_URL: z.string().default('postgres://postgres:postgres@localhost:5432/parosat'),
  }),
);

await runMigrations(env.DATABASE_URL, resolveMigrationsDir(import.meta.url));
console.log('Migrations applied successfully.');
