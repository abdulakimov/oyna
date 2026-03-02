import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import { Redis } from 'ioredis';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { issueTunnelToken } from '@parosat/auth';
import { loadEnv, z } from '@parosat/config';
import { createLogger } from '@parosat/logger';
import { createMetrics } from '@parosat/metrics';
import { createDb } from './db/client.js';
import { createApiKeyRecord, verifyApiKeyHeader } from './auth/api-keys.js';
import { ensureScope } from './auth/authorization.js';

const env = loadEnv(
  z.object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    CONTROL_API_HOST: z.string().default('127.0.0.1'),
    CONTROL_API_PORT: z.coerce.number().int().positive().default(5000),
    DATABASE_URL: z.string().default('postgres://postgres:postgres@localhost:5432/parosat'),
    REDIS_URL: z.string().default('redis://localhost:6379'),
    JWT_ISSUER: z.string().default('api.parosat.uz'),
    JWT_AUDIENCE: z.string().default('gateway'),
    JWT_PRIVATE_KEY_PEM: z.string().min(1),
    TOKEN_TTL_SECONDS: z.coerce.number().int().positive().max(3600).default(60),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),
    REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(15000),
    CONNECTION_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
    KEEP_ALIVE_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
    BODY_LIMIT_BYTES: z.coerce.number().int().positive().default(1048576),
  }),
);

const logger = createLogger('control-api');
const metrics = createMetrics('control_api_');
const app = Fastify({
  logger,
  requestIdHeader: 'x-request-id',
  requestTimeout: env.REQUEST_TIMEOUT_MS,
  connectionTimeout: env.CONNECTION_TIMEOUT_MS,
  keepAliveTimeout: env.KEEP_ALIVE_TIMEOUT_MS,
  bodyLimit: env.BODY_LIMIT_BYTES,
  trustProxy: true,
  disableRequestLogging: false,
});

const { db } = createDb(env.DATABASE_URL);
const redis = new Redis(env.REDIS_URL);

const CreateProjectSchema = z.object({
  name: z.string().min(1).max(120),
  slug: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/),
});

const CreateApiKeySchema = z.object({
  projectId: z.string().uuid().optional(),
  name: z.string().min(1).max(120).default('API Key'),
  scopes: z.array(z.string().min(1)).min(1).optional(),
  expiresAt: z.coerce.date().optional(),
});

const CreateTunnelSchema = z.object({
  mode: z.enum(['http', 'tcp']),
  reservedSubdomain: z
    .string()
    .regex(/^[a-z0-9](?:[a-z0-9-]{1,40}[a-z0-9])?$/)
    .optional(),
  status: z.enum(['provisioning', 'active', 'paused', 'deleted']).optional(),
});

const CreateTokenSchema = z.object({
  tenantId: z.string().min(1),
  tunnelId: z.string().min(1),
  agentId: z.string().min(1),
  scope: z.array(z.enum(['http', 'ws', 'tcp'])).min(1).max(3),
});

const ListTunnelsQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(100).default(50),
  cursor: z.string().uuid().optional(),
});

function parseInput<T>(schema: z.ZodSchema<T>, payload: unknown): T {
  return schema.parse(payload);
}

function safeSlugSuffix(): string {
  return randomUUID().replace(/-/g, '').slice(0, 8);
}

function isPublicRoute(url: string): boolean {
  const baseUrl = url.split('?', 1)[0] ?? url;
  return baseUrl === '/healthz' || baseUrl === '/metrics' || baseUrl === '/openapi.json';
}

function mapPgError(error: unknown): { code: number; message: string } | null {
  if (typeof error !== 'object' || error === null) {
    return null;
  }

  const code = Reflect.get(error, 'code');
  if (code === '23505') {
    return { code: 409, message: 'resource already exists' };
  }

  if (code === '23503') {
    return { code: 400, message: 'invalid reference' };
  }

  return null;
}

await app.register(swagger, {
  openapi: {
    info: {
      title: 'Parosat Control API',
      version: '1.0.0',
    },
    servers: [{ url: 'https://api.parosat.uz' }],
    components: {
      securitySchemes: {
        apiKeyAuth: {
          type: 'apiKey',
          in: 'header',
          name: 'x-api-key',
        },
      },
    },
  },
});

app.addHook('onRequest', async (request, reply) => {
  if (isPublicRoute(request.url)) {
    return;
  }

  const provided = request.headers['x-api-key'];
  const rawKey = Array.isArray(provided) ? provided[0] : provided;

  if (!rawKey) {
    reply.code(401).send({ error: 'missing api key' });
    return;
  }

  const verified = await verifyApiKeyHeader(db, rawKey);
  if (!verified) {
    reply.code(401).send({ error: 'invalid api key' });
    return;
  }

  request.auth = { apiKey: verified };
});

await app.register(rateLimit, {
  global: true,
  hook: 'preHandler',
  max: env.RATE_LIMIT_MAX,
  timeWindow: env.RATE_LIMIT_WINDOW_MS,
  skipOnError: false,
  keyGenerator: (request) => request.auth?.apiKey.apiKeyId ?? request.ip,
  allowList: (request) => isPublicRoute(request.url),
  errorResponseBuilder: (_request, context) => ({
    code: 429,
    error: 'Too Many Requests',
    message: `Rate limit exceeded, retry in ${context.after}`,
    retryAfter: context.after,
  }),
});

app.setErrorHandler((error, request, reply) => {
  if (error instanceof z.ZodError) {
    reply.code(400).send({
      error: 'validation_error',
      issues: error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
    return;
  }

  const mapped = mapPgError(error);
  if (mapped) {
    reply.code(mapped.code).send({ error: mapped.message });
    return;
  }

  request.log.error({ err: error }, 'request failed');
  const statusCode = typeof (error as { statusCode?: unknown }).statusCode === 'number'
    ? (error as { statusCode: number }).statusCode
    : 500;

  reply.code(statusCode >= 400 && statusCode < 600 ? statusCode : 500).send({
    error: statusCode >= 500 ? 'internal_server_error' : 'request_failed',
  });
});

app.get('/healthz', {
  schema: {
    tags: ['system'],
    response: {
      200: {
        type: 'object',
        properties: {
          status: { type: 'string' },
          postgres: { type: 'boolean' },
          redis: { type: 'boolean' },
        },
      },
    },
  },
}, async () => {
  const [pgResult, redisResult] = await Promise.all([db.selectNoFrom((eb) => eb.val(1).as('ok')).executeTakeFirst(), redis.ping()]);

  return {
    status: 'ok',
    postgres: pgResult?.ok === 1,
    redis: redisResult === 'PONG',
  };
});

app.get('/metrics', {
  schema: { tags: ['system'] },
}, async (_request, reply) => {
  reply.header('content-type', metrics.registry.contentType);
  reply.send(await metrics.registry.metrics());
});

app.get('/openapi.json', {
  schema: { tags: ['system'] },
}, async () => app.swagger());

app.post('/v1/projects', {
  schema: {
    tags: ['projects'],
    security: [{ apiKeyAuth: [] }],
    body: zodToJsonSchema(CreateProjectSchema, 'CreateProject'),
  },
}, async (request, reply) => {
  if (!ensureScope(request, reply, 'projects:write')) {
    return;
  }

  const body = parseInput(CreateProjectSchema, request.body);
  const auth = request.auth;
  if (!auth) {
    reply.code(401).send({ error: 'unauthorized' });
    return;
  }

  const callerProject = await db
    .selectFrom('projects')
    .select(['user_id'])
    .where('id', '=', auth.apiKey.projectId)
    .executeTakeFirst();

  if (!callerProject) {
    reply.code(403).send({ error: 'caller project not found' });
    return;
  }

  const id = randomUUID();
  await db.insertInto('projects').values({
    id,
    user_id: callerProject.user_id,
    name: body.name ?? 'API Key',
    slug: body.slug,
  }).execute();

  await db.insertInto('project_quotas').values({ project_id: id }).execute();

  await db.insertInto('audit_events').values({
    project_id: auth.apiKey.projectId,
    actor_api_key_id: auth.apiKey.apiKeyId,
    actor_user_id: null,
    action: 'project.created',
    resource_type: 'project',
    resource_id: id,
    metadata: { slug: body.slug },
  }).execute();

  reply.code(201).send({ id, name: body.name ?? 'API Key', slug: body.slug });
});

app.post('/v1/api-keys', {
  schema: {
    tags: ['api-keys'],
    security: [{ apiKeyAuth: [] }],
    body: zodToJsonSchema(CreateApiKeySchema, 'CreateApiKey'),
  },
}, async (request, reply) => {
  if (!ensureScope(request, reply, 'api_keys:write')) {
    return;
  }

  const body = parseInput(CreateApiKeySchema, request.body);
  const auth = request.auth;
  if (!auth) {
    reply.code(401).send({ error: 'unauthorized' });
    return;
  }

  const projectId = body.projectId ?? auth.apiKey.projectId;
  if (projectId !== auth.apiKey.projectId && !auth.apiKey.scopes.includes('admin:all')) {
    reply.code(403).send({ error: 'cannot create key outside your project' });
    return;
  }

  const created = await createApiKeyRecord({
    db,
    projectId,
    name: body.name ?? 'API Key',
    scopes: body.scopes ?? ['tokens:issue'],
    expiresAt: body.expiresAt ?? null,
  });

  await db.insertInto('audit_events').values({
    project_id: projectId,
    actor_api_key_id: auth.apiKey.apiKeyId,
    actor_user_id: null,
    action: 'api_key.created',
    resource_type: 'api_key',
    resource_id: created.id,
    metadata: { scopes: body.scopes ?? ['tokens:issue'], prefix: created.prefix },
  }).execute();

  reply.code(201).send({ id: created.id, prefix: created.prefix, key: created.key });
});

app.post('/v1/tunnels', {
  schema: {
    tags: ['tunnels'],
    security: [{ apiKeyAuth: [] }],
    body: zodToJsonSchema(CreateTunnelSchema, 'CreateTunnel'),
  },
}, async (request, reply) => {
  if (!ensureScope(request, reply, 'tunnels:write')) {
    return;
  }

  const body = parseInput(CreateTunnelSchema, request.body);
  const auth = request.auth;
  if (!auth) {
    reply.code(401).send({ error: 'unauthorized' });
    return;
  }

  const id = randomUUID();
  const reservedSubdomain = body.reservedSubdomain ?? `t-${safeSlugSuffix()}`;

  await db.insertInto('tunnels').values({
    id,
    project_id: auth.apiKey.projectId,
    mode: body.mode,
    reserved_subdomain: reservedSubdomain,
    status: body.status ?? 'active',
  }).execute();

  await db.insertInto('audit_events').values({
    project_id: auth.apiKey.projectId,
    actor_api_key_id: auth.apiKey.apiKeyId,
    actor_user_id: null,
    action: 'tunnel.created',
    resource_type: 'tunnel',
    resource_id: id,
    metadata: { mode: body.mode, reservedSubdomain },
  }).execute();

  reply.code(201).send({
    id,
    mode: body.mode,
    status: body.status ?? 'active',
    reservedSubdomain,
  });
});

app.get('/v1/tunnels', {
  schema: {
    tags: ['tunnels'],
    security: [{ apiKeyAuth: [] }],
    querystring: zodToJsonSchema(ListTunnelsQuerySchema, 'ListTunnelsQuery'),
  },
}, async (request) => {
  if (!request.auth) {
    return { items: [], nextCursor: null };
  }

  const query = parseInput(ListTunnelsQuerySchema, request.query);
  const limit = query.limit ?? 50;

  let qb = db
    .selectFrom('tunnels')
    .select(['id', 'mode', 'reserved_subdomain', 'status', 'created_at', 'updated_at'])
    .where('project_id', '=', request.auth.apiKey.projectId)
    .orderBy('id', 'asc')
    .limit(limit + 1);

  if (query.cursor) {
    qb = qb.where('id', '>', query.cursor);
  }

  const rows = await qb.execute();
  const hasNext = rows.length > limit;
  const items = hasNext ? rows.slice(0, limit) : rows;

  return {
    items: items.map((item) => ({
      id: item.id,
      mode: item.mode,
      reservedSubdomain: item.reserved_subdomain,
      status: item.status,
      createdAt: item.created_at,
      updatedAt: item.updated_at,
    })),
    nextCursor: hasNext ? items.at(-1)?.id ?? null : null,
  };
});

app.post('/v1/tokens/tunnel', {
  schema: {
    tags: ['tokens'],
    security: [{ apiKeyAuth: [] }],
    body: zodToJsonSchema(CreateTokenSchema, 'CreateToken'),
  },
}, async (request, reply) => {
  if (!ensureScope(request, reply, 'tokens:issue')) {
    return;
  }

  const body = parseInput(CreateTokenSchema, request.body);
  const jti = randomUUID();
  const token = await issueTunnelToken({
    privateKeyPem: env.JWT_PRIVATE_KEY_PEM.replace(/\\n/g, '\n'),
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    subject: body.agentId,
    tenantId: body.tenantId,
    tunnelId: body.tunnelId,
    scope: body.scope,
    expiresInSeconds: env.TOKEN_TTL_SECONDS,
    jti,
  });

  await redis.set(`token:jti:${jti}`, 'issued', 'EX', env.TOKEN_TTL_SECONDS);
  metrics.streamsOpened.labels('token_issue').inc();

  reply.send({ token, expiresIn: env.TOKEN_TTL_SECONDS, jti });
});

async function start(): Promise<void> {
  await app.listen({ host: env.CONTROL_API_HOST, port: env.CONTROL_API_PORT });
  logger.info({ host: env.CONTROL_API_HOST, port: env.CONTROL_API_PORT }, 'control-api listening');
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    logger.info({ signal }, 'shutting down');
    await Promise.allSettled([app.close(), redis.quit(), db.destroy()]);
    process.exit(0);
  });
}

start().catch((error: unknown) => {
  logger.error({ err: error }, 'failed to start control-api');
  process.exit(1);
});
