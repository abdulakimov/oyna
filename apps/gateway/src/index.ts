import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import selfsigned from 'selfsigned';
import { validateTunnelToken } from '@parosat/auth';
import { loadEnv, z } from '@parosat/config';
import { createLogger } from '@parosat/logger';
import { createPgTunnelStore } from './lib/tunnel-store.js';
import { RedisRegistryStore } from './lib/registry-store.js';
import { createGateway } from './lib/service.js';

async function loadTlsMaterial(params: {
  certPath?: string;
  keyPath?: string;
  certPem?: string;
  keyPem?: string;
  allowSelfSigned: boolean;
}): Promise<{ certPem: string; keyPem: string }> {
  if (params.certPem && params.keyPem) {
    return { certPem: params.certPem.replace(/\\n/g, '\n'), keyPem: params.keyPem.replace(/\\n/g, '\n') };
  }

  if (params.certPath && params.keyPath) {
    const [certPem, keyPem] = await Promise.all([
      fs.readFile(params.certPath, 'utf8'),
      fs.readFile(params.keyPath, 'utf8'),
    ]);
    return { certPem, keyPem };
  }

  if (!params.allowSelfSigned) {
    throw new Error('agent TLS cert/key are required in production');
  }

  const generated = selfsigned.generate([{ name: 'commonName', value: 'gateway.local' }], {
    keySize: 2048,
    days: 365,
  });

  return {
    certPem: generated.cert,
    keyPem: generated.private,
  };
}

const env = loadEnv(
  z.object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    GATEWAY_INSTANCE_ID: z.string().default(`gw-${randomUUID().slice(0, 8)}`),
    GATEWAY_PUBLIC_HOST: z.string().default('127.0.0.1'),
    GATEWAY_PUBLIC_PORT: z.coerce.number().int().positive().default(8080),
    GATEWAY_AGENT_HOST: z.string().default('0.0.0.0'),
    GATEWAY_AGENT_PORT: z.coerce.number().int().positive().default(9000),
    GATEWAY_EDGE_DOMAIN: z.string().default('edge.parosat.uz'),
    GATEWAY_TUNNEL_SUFFIX: z.string().default('t.parosat.uz'),
    GATEWAY_ROUTE_TTL_SECONDS: z.coerce.number().int().positive().default(45),
    GATEWAY_STREAM_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
    GATEWAY_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(10000),
    GATEWAY_HEARTBEAT_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
    REDIS_URL: z.string().default('redis://localhost:6379'),
    DATABASE_URL: z.string().default('postgres://postgres:postgres@localhost:5432/parosat'),
    JWT_ISSUER: z.string().default('api.parosat.uz'),
    JWT_AUDIENCE: z.string().default('gateway'),
    JWT_PUBLIC_KEY_PEM: z.string().min(1),
    GATEWAY_AGENT_TLS_CERT_PATH: z.string().optional(),
    GATEWAY_AGENT_TLS_KEY_PATH: z.string().optional(),
    GATEWAY_AGENT_TLS_CERT_PEM: z.string().optional(),
    GATEWAY_AGENT_TLS_KEY_PEM: z.string().optional(),
  }),
);

const logger = createLogger('gateway');

const tlsMaterial = await loadTlsMaterial({
  certPath: env.GATEWAY_AGENT_TLS_CERT_PATH,
  keyPath: env.GATEWAY_AGENT_TLS_KEY_PATH,
  certPem: env.GATEWAY_AGENT_TLS_CERT_PEM,
  keyPem: env.GATEWAY_AGENT_TLS_KEY_PEM,
  allowSelfSigned: env.NODE_ENV !== 'production',
});

const redis = new Redis(env.REDIS_URL);
const registry = new RedisRegistryStore(redis);
const { store: tunnelStore, db } = createPgTunnelStore(env.DATABASE_URL);

const started = await createGateway(
  {
    instanceId: env.GATEWAY_INSTANCE_ID,
    publicHost: env.GATEWAY_PUBLIC_HOST,
    publicPort: env.GATEWAY_PUBLIC_PORT,
    agentHost: env.GATEWAY_AGENT_HOST,
    agentPort: env.GATEWAY_AGENT_PORT,
    domainEdge: env.GATEWAY_EDGE_DOMAIN,
    domainTunnelsSuffix: env.GATEWAY_TUNNEL_SUFFIX,
    routeTtlSeconds: env.GATEWAY_ROUTE_TTL_SECONDS,
    streamTimeoutMs: env.GATEWAY_STREAM_TIMEOUT_MS,
    heartbeatIntervalMs: env.GATEWAY_HEARTBEAT_INTERVAL_MS,
    heartbeatTimeoutMs: env.GATEWAY_HEARTBEAT_TIMEOUT_MS,
    tlsCertPem: tlsMaterial.certPem,
    tlsKeyPem: tlsMaterial.keyPem,
  },
  {
    registry,
    tunnelStore,
    validateToken: async (token) => {
      const claims = await validateTunnelToken(token, {
        publicKeyPem: env.JWT_PUBLIC_KEY_PEM.replace(/\\n/g, '\n'),
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
      });

      return {
        tunnelId: claims.tunnel_id,
        subject: claims.sub ?? 'agent',
        scope: claims.scope,
      };
    },
    logger,
  },
);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    void (async () => {
      logger.info({ signal }, 'shutting down gateway');
      await Promise.allSettled([started.close(), redis.quit(), db.destroy()]);
      process.exit(0);
    })();
  });
}
