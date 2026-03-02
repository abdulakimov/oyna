import type { Redis } from 'ioredis';
import type { RegistryStore, RouteRecord } from './types.js';

function routeKey(subdomain: string): string {
  return `route:subdomain:${subdomain}`;
}

export class RedisRegistryStore implements RegistryStore {
  private readonly redis: Redis;

  constructor(redis: Redis) {
    this.redis = redis;
  }

  async getRoute(subdomain: string): Promise<RouteRecord | null> {
    const raw = await this.redis.get(routeKey(subdomain));
    if (!raw) {
      return null;
    }

    try {
      const parsed = JSON.parse(raw) as RouteRecord;
      if (!parsed.instanceId || !parsed.tunnelId || !parsed.subdomain || typeof parsed.updatedAt !== 'number') {
        return null;
      }

      return parsed;
    } catch {
      return null;
    }
  }

  async setRoute(subdomain: string, record: RouteRecord, ttlSeconds: number): Promise<void> {
    await this.redis.set(routeKey(subdomain), JSON.stringify(record), 'EX', ttlSeconds);
  }

  async delRoute(subdomain: string): Promise<void> {
    await this.redis.del(routeKey(subdomain));
  }

  async healthcheck(): Promise<boolean> {
    return (await this.redis.ping().catch(() => '')) === 'PONG';
  }
}
