# Parosat Tunnel Platform Monorepo

## Requirements
- Node.js 20+
- pnpm 10+
- Docker (for local Postgres/Redis)

## Quick start
```bash
pnpm install
docker compose up -d
pnpm --filter @parosat/control-api db:migrate
pnpm --filter @parosat/control-api db:seed
pnpm build
pnpm --filter @parosat/control-api test
```

## Apps
- `apps/control-api` (Fastify control plane)
- `apps/gateway` (Fastify edge + raw net/tls agent transport)
- `apps/agent` (Node CLI tunnel agent)

## Packages
- `packages/protocol` binary framing + stream multiplexing
- `packages/config` zod env loader
- `packages/logger` pino logger helper
- `packages/metrics` prom-client helper factory
- `packages/auth` API key hashing + JWT tunnel token helpers

## Control API DB
- SQL migrations: `apps/control-api/migrations`
- Migration runner: `pnpm --filter @parosat/control-api db:migrate`
- Seed script: `pnpm --filter @parosat/control-api db:seed`
- Seed creates a default user/project and prints an API key once.
