import type { Kysely } from 'kysely';

export type TunnelMode = 'http' | 'tcp';

export type TunnelMetadata = {
  id: string;
  mode: TunnelMode;
  reservedSubdomain: string;
  status: 'provisioning' | 'active' | 'paused' | 'deleted';
};

export type RouteRecord = {
  instanceId: string;
  tunnelId: string;
  subdomain: string;
  updatedAt: number;
};

export type TokenClaims = {
  tunnelId: string;
  subject: string;
  scope: string[];
};

export interface TunnelStore {
  findTunnelById(tunnelId: string): Promise<TunnelMetadata | null>;
  healthcheck(): Promise<boolean>;
}

export interface RegistryStore {
  getRoute(subdomain: string): Promise<RouteRecord | null>;
  setRoute(subdomain: string, record: RouteRecord, ttlSeconds: number): Promise<void>;
  delRoute(subdomain: string): Promise<void>;
  healthcheck(): Promise<boolean>;
}

export type ValidateTokenFn = (token: string) => Promise<TokenClaims>;

export type GatewayConfig = {
  instanceId: string;
  publicHost: string;
  publicPort: number;
  agentHost: string;
  agentPort: number;
  domainEdge: string;
  domainTunnelsSuffix: string;
  routeTtlSeconds: number;
  streamTimeoutMs: number;
  heartbeatIntervalMs: number;
  heartbeatTimeoutMs: number;
  tlsCertPem: string;
  tlsKeyPem: string;
};

export type GatewayDependencies = {
  registry: RegistryStore;
  tunnelStore: TunnelStore;
  validateToken: ValidateTokenFn;
  logger: {
    info: (obj: unknown, msg?: string) => void;
    warn: (obj: unknown, msg?: string) => void;
    error: (obj: unknown, msg?: string) => void;
    child?: (bindings: Record<string, unknown>) => GatewayDependencies['logger'];
  };
};

export type StartedGateway = {
  app: unknown;
  close: () => Promise<void>;
};

export type PgDb = Kysely<{
  tunnels: {
    id: string;
    mode: 'http' | 'tcp';
    reserved_subdomain: string;
    status: 'provisioning' | 'active' | 'paused' | 'deleted';
  };
}>;
