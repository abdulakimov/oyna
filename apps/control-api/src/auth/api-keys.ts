import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { hashApiKey, verifyApiKey } from '@parosat/auth';
import type { ControlDb } from '../db/client.js';

const API_KEY_PREFIX_LENGTH = 16;

export type AuthenticatedKey = {
  apiKeyId: string;
  projectId: string;
  scopes: string[];
};

export function makeRawApiKey(): string {
  return `pk_live_${randomBytes(24).toString('base64url')}`;
}

export function keyPrefix(rawKey: string): string {
  return rawKey.slice(0, API_KEY_PREFIX_LENGTH);
}

export async function createApiKeyRecord(params: {
  db: ControlDb;
  projectId: string;
  name: string;
  scopes: string[];
  expiresAt?: Date | null;
}): Promise<{ id: string; key: string; prefix: string }> {
  const key = makeRawApiKey();
  const prefix = keyPrefix(key);
  const hashed = hashApiKey(key);
  const id = randomUUID();

  await params.db
    .insertInto('api_keys')
    .values({
      id,
      project_id: params.projectId,
      name: params.name,
      key_prefix: prefix,
      key_hash: hashed.hash,
      key_salt: hashed.salt,
      scopes: params.scopes,
      expires_at: params.expiresAt ?? null,
      revoked_at: null,
      last_used_at: null,
    })
    .execute();

  return { id, key, prefix };
}

export async function verifyApiKeyHeader(db: ControlDb, rawKey: string): Promise<AuthenticatedKey | null> {
  const prefix = keyPrefix(rawKey);
  if (prefix.length < API_KEY_PREFIX_LENGTH) {
    // Run a fixed-cost hash path to reduce timing differences on malformed keys.
    verifyApiKey(rawKey.padEnd(API_KEY_PREFIX_LENGTH, '_'), {
      salt: createHash('sha256').update('invalid').digest('base64url').slice(0, 22),
      hash: createHash('sha512').update('invalid').digest('base64url'),
    });
    return null;
  }

  const candidates = await db
    .selectFrom('api_keys')
    .select(['id', 'project_id', 'key_hash', 'key_salt', 'scopes', 'revoked_at', 'expires_at'])
    .where('key_prefix', '=', prefix)
    .execute();

  const now = Date.now();
  let matched: AuthenticatedKey | null = null;

  for (const candidate of candidates) {
    const isExpired = candidate.expires_at ? new Date(candidate.expires_at).getTime() <= now : false;
    const isRevoked = candidate.revoked_at !== null;
    const valid = !isExpired && !isRevoked && verifyApiKey(rawKey, {
      hash: candidate.key_hash,
      salt: candidate.key_salt,
    });

    if (valid) {
      matched = {
        apiKeyId: candidate.id,
        projectId: candidate.project_id,
        scopes: candidate.scopes,
      };
    }
  }

  if (!matched) {
    return null;
  }

  await db
    .updateTable('api_keys')
    .set({ last_used_at: new Date() })
    .where('id', '=', matched.apiKeyId)
    .execute();

  return matched;
}
