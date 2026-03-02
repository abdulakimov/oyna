import { randomUUID } from 'node:crypto';
import { loadEnv, z } from '@parosat/config';
import { createDb } from '../src/db/client.js';
import { runMigrations, resolveMigrationsDir } from '../src/db/migrations.js';
import { createApiKeyRecord } from '../src/auth/api-keys.js';

const env = loadEnv(
  z.object({
    DATABASE_URL: z.string().default('postgres://postgres:postgres@localhost:5432/parosat'),
    SEED_USER_EMAIL: z.string().email().default('owner@parosat.uz'),
    SEED_USER_NAME: z.string().default('Owner'),
    SEED_PROJECT_NAME: z.string().default('Default Project'),
    SEED_PROJECT_SLUG: z.string().default('default-project'),
  }),
);

await runMigrations(env.DATABASE_URL, resolveMigrationsDir(import.meta.url));

const { db } = createDb(env.DATABASE_URL);

try {
  const userId = randomUUID();
  const existingUser = await db
    .selectFrom('users')
    .select(['id'])
    .where('email', '=', env.SEED_USER_EMAIL)
    .executeTakeFirst();

  const finalUserId = existingUser?.id ?? userId;
  if (!existingUser) {
    await db.insertInto('users').values({
      id: userId,
      email: env.SEED_USER_EMAIL,
      name: env.SEED_USER_NAME,
    }).execute();
  }

  const projectId = randomUUID();
  const existingProject = await db
    .selectFrom('projects')
    .select(['id'])
    .where('slug', '=', env.SEED_PROJECT_SLUG)
    .executeTakeFirst();

  const finalProjectId = existingProject?.id ?? projectId;
  if (!existingProject) {
    await db.insertInto('projects').values({
      id: projectId,
      user_id: finalUserId,
      name: env.SEED_PROJECT_NAME,
      slug: env.SEED_PROJECT_SLUG,
    }).execute();

    await db.insertInto('project_quotas').values({ project_id: projectId }).execute();
  }

  const apiKey = await createApiKeyRecord({
    db,
    projectId: finalProjectId,
    name: 'Seed Key',
    scopes: ['tokens:issue', 'api_keys:write'],
    expiresAt: null,
  });

  console.log('Seed complete:');
  console.log(`  user_email: ${env.SEED_USER_EMAIL}`);
  console.log(`  project_slug: ${env.SEED_PROJECT_SLUG}`);
  console.log(`  api_key_id: ${apiKey.id}`);
  console.log(`  api_key: ${apiKey.key}`);
} finally {
  await db.destroy();
}
