import pino, { type LoggerOptions } from 'pino';

export function createLogger(service: string, options: LoggerOptions = {}): pino.Logger {
  return pino({
    level: process.env.LOG_LEVEL ?? 'info',
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    ...options,
  });
}

export type { Logger } from 'pino';
