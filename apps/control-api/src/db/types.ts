import type { ColumnType, Generated, Insertable, Selectable, Updateable } from 'kysely';

export type Timestamp = ColumnType<Date, Date | string | undefined, Date | string | undefined>;

export interface UsersTable {
  id: string;
  email: string;
  name: string;
  created_at: Generated<Timestamp>;
}

export interface ProjectsTable {
  id: string;
  user_id: string;
  name: string;
  slug: string;
  created_at: Generated<Timestamp>;
}

export interface ApiKeysTable {
  id: string;
  project_id: string;
  name: string;
  key_prefix: string;
  key_hash: string;
  key_salt: string;
  scopes: string[];
  last_used_at: Timestamp | null;
  expires_at: Timestamp | null;
  revoked_at: Timestamp | null;
  created_at: Generated<Timestamp>;
}

export interface TunnelsTable {
  id: string;
  project_id: string;
  mode: 'http' | 'tcp';
  reserved_subdomain: string;
  status: 'provisioning' | 'active' | 'paused' | 'deleted';
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface AuditEventsTable {
  id: Generated<number>;
  project_id: string | null;
  actor_user_id: string | null;
  actor_api_key_id: string | null;
  action: string;
  resource_type: string;
  resource_id: string;
  metadata: Record<string, unknown>;
  created_at: Generated<Timestamp>;
}

export interface ProjectQuotasTable {
  project_id: string;
  max_tunnels: Generated<number>;
  max_requests_per_minute: Generated<number>;
  max_concurrent_streams: Generated<number>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface Database {
  users: UsersTable;
  projects: ProjectsTable;
  api_keys: ApiKeysTable;
  tunnels: TunnelsTable;
  audit_events: AuditEventsTable;
  project_quotas: ProjectQuotasTable;
}

export type User = Selectable<UsersTable>;
export type NewUser = Insertable<UsersTable>;
export type UserUpdate = Updateable<UsersTable>;

export type Project = Selectable<ProjectsTable>;
export type NewProject = Insertable<ProjectsTable>;

export type ApiKey = Selectable<ApiKeysTable>;
export type NewApiKey = Insertable<ApiKeysTable>;

export type Tunnel = Selectable<TunnelsTable>;
export type NewTunnel = Insertable<TunnelsTable>;
