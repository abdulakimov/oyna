import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { jwtVerify, SignJWT, type JWTPayload, type KeyLike, importPKCS8, importSPKI } from 'jose';

export type ApiKeyRecord = {
  salt: string;
  hash: string;
};

export function hashApiKey(rawKey: string): ApiKeyRecord {
  const salt = randomBytes(16);
  const derived = scryptSync(rawKey, salt, 64);
  return {
    salt: salt.toString('base64url'),
    hash: derived.toString('base64url'),
  };
}

export function verifyApiKey(rawKey: string, record: ApiKeyRecord): boolean {
  const salt = Buffer.from(record.salt, 'base64url');
  const expected = Buffer.from(record.hash, 'base64url');
  const actual = scryptSync(rawKey, salt, expected.length);

  if (actual.length !== expected.length) {
    return false;
  }

  return timingSafeEqual(actual, expected);
}

export type TunnelTokenClaims = JWTPayload & {
  tenant_id: string;
  tunnel_id: string;
  scope: string[];
};

export async function issueTunnelToken(params: {
  privateKeyPem: string;
  issuer: string;
  audience: string;
  subject: string;
  tenantId: string;
  tunnelId: string;
  scope: string[];
  expiresInSeconds: number;
  jti: string;
}): Promise<string> {
  const privateKey = await importPKCS8(params.privateKeyPem, 'RS256');

  return new SignJWT({
    tenant_id: params.tenantId,
    tunnel_id: params.tunnelId,
    scope: params.scope,
  })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuedAt()
    .setIssuer(params.issuer)
    .setAudience(params.audience)
    .setSubject(params.subject)
    .setJti(params.jti)
    .setExpirationTime(`${params.expiresInSeconds}s`)
    .sign(privateKey);
}

export async function validateTunnelToken(token: string, options: {
  publicKeyPem: string;
  issuer: string;
  audience: string;
}): Promise<TunnelTokenClaims> {
  const publicKey = await importSPKI(options.publicKeyPem, 'RS256');
  const { payload } = await jwtVerify(token, publicKey as KeyLike, {
    issuer: options.issuer,
    audience: options.audience,
  });

  if (typeof payload.tenant_id !== 'string' || typeof payload.tunnel_id !== 'string') {
    throw new Error('invalid token scope claims');
  }

  if (!Array.isArray(payload.scope) || payload.scope.some((item) => typeof item !== 'string')) {
    throw new Error('invalid token scope format');
  }

  return payload as TunnelTokenClaims;
}
