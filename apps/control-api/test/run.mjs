import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Kysely, PostgresDialect } from 'kysely';
import { newDb } from 'pg-mem';
import { createApiKeyRecord, verifyApiKeyHeader } from '../dist/auth/api-keys.js';

async function createTestDb() {
  const mem = newDb({ autoCreateForeignKeyIndices: true });
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();
  const migrationPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations/001_init.sql');
  const sql = await fs.readFile(migrationPath, 'utf8');
  await pool.query(sql);

  return new Kysely({
    dialect: new PostgresDialect({ pool }),
  });
}

async function testApiKeyCreateVerify() {
  const db = await createTestDb();
  try {
    const userId = randomUUID();
    const projectId = randomUUID();

    await db.insertInto('users').values({ id: userId, email: 'auth@parosat.uz', name: 'Auth User' }).execute();
    await db.insertInto('projects').values({ id: projectId, user_id: userId, name: 'Auth Project', slug: 'auth-project' }).execute();

    const created = await createApiKeyRecord({
      db,
      projectId,
      name: 'Primary key',
      scopes: ['tokens:issue', 'api_keys:write'],
    });

    const verified = await verifyApiKeyHeader(db, created.key);
    assert.ok(verified);
    assert.equal(verified.projectId, projectId);
    assert.ok(verified.scopes.includes('tokens:issue'));

    const updated = await db.selectFrom('api_keys').select(['last_used_at']).where('id', '=', created.id).executeTakeFirst();
    assert.ok(updated?.last_used_at);
  } finally {
    await db.destroy();
  }
}

async function testApiKeyRejectRevoked() {
  const db = await createTestDb();
  try {
    const userId = randomUUID();
    const projectId = randomUUID();

    await db.insertInto('users').values({ id: userId, email: 'revoked@parosat.uz', name: 'Revoked User' }).execute();
    await db.insertInto('projects').values({ id: projectId, user_id: userId, name: 'Revoked Project', slug: 'revoked-project' }).execute();

    const created = await createApiKeyRecord({
      db,
      projectId,
      name: 'Revoked key',
      scopes: ['tokens:issue'],
    });

    await db.updateTable('api_keys').set({ revoked_at: new Date() }).where('id', '=', created.id).execute();

    const revoked = await verifyApiKeyHeader(db, created.key);
    assert.equal(revoked, null);

    const invalid = await verifyApiKeyHeader(db, `${created.key}invalid`);
    assert.equal(invalid, null);
  } finally {
    await db.destroy();
  }
}

async function testDbAccess() {
  const db = await createTestDb();
  try {
    const userId = randomUUID();
    const projectId = randomUUID();

    await db.insertInto('users').values({ id: userId, email: 'dbtest@parosat.uz', name: 'DB Test' }).execute();
    await db.insertInto('projects').values({ id: projectId, user_id: userId, name: 'DB Project', slug: 'db-project' }).execute();
    await db.insertInto('project_quotas').values({
      project_id: projectId,
      max_tunnels: 50,
      max_requests_per_minute: 2000,
      max_concurrent_streams: 500,
    }).execute();

    const row = await db
      .selectFrom('projects as p')
      .innerJoin('project_quotas as q', 'q.project_id', 'p.id')
      .select(['p.slug', 'q.max_tunnels', 'q.max_requests_per_minute'])
      .where('p.id', '=', projectId)
      .executeTakeFirst();

    assert.equal(row?.slug, 'db-project');
    assert.equal(row?.max_tunnels, 50);
    assert.equal(row?.max_requests_per_minute, 2000);
  } finally {
    await db.destroy();
  }
}

const tests = [
  ['api key create + verify', testApiKeyCreateVerify],
  ['api key reject revoked/invalid', testApiKeyRejectRevoked],
  ['db access baseline', testDbAccess],
];

for (const [name, fn] of tests) {
  await fn();
  console.log(`PASS ${name}`);
}

console.log(`All ${tests.length} tests passed.`);
