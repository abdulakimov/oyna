import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

export type PlatformMetrics = {
  registry: Registry;
  activeSessions: Gauge<string>;
  streamsOpened: Counter<string>;
  streamDurationSeconds: Histogram<string>;
};

export function createMetrics(prefix = 'parosat_'): PlatformMetrics {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry, prefix });

  const activeSessions = new Gauge({
    name: `${prefix}active_sessions`,
    help: 'Current active agent sessions',
    registers: [registry],
  });

  const streamsOpened = new Counter({
    name: `${prefix}streams_opened_total`,
    help: 'Total opened streams',
    labelNames: ['mode'],
    registers: [registry],
  });

  const streamDurationSeconds = new Histogram({
    name: `${prefix}stream_duration_seconds`,
    help: 'Stream lifetime in seconds',
    labelNames: ['mode'],
    buckets: [0.05, 0.1, 0.5, 1, 3, 5, 10, 30, 60],
    registers: [registry],
  });

  return { registry, activeSessions, streamsOpened, streamDurationSeconds };
}
