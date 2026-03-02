#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import net, { type Socket } from 'node:net';
import tls from 'node:tls';
import { PassThrough } from 'node:stream';
import { request as undiciRequest, fetch } from 'undici';
import { loadEnv, z } from '@parosat/config';
import { createLogger } from '@parosat/logger';
import { FRAME_VERSION, FrameType, StreamMux } from '@parosat/protocol';

type ParsedArgs = {
  command: string | undefined;
  values: Record<string, string>;
  flags: Set<string>;
};

type LoginConfig = {
  apiUrl: string;
  apiKey: string;
  savedAt: string;
};

type StreamContext =
  | {
      mode: 'http';
      logger: ReturnType<typeof createLogger>;
      requestBody: PassThrough;
      closedByGateway: boolean;
      done: boolean;
    }
  | {
      mode: 'tcp' | 'ws';
      logger: ReturnType<typeof createLogger>;
      socket: Socket;
      done: boolean;
    };

const env = loadEnv(
  z.object({
    AGENT_CONFIG_PATH: z.string().optional(),
    AGENT_CONTROL_API_URL: z.string().url().default('http://127.0.0.1:5000'),
    AGENT_RECONNECT_BASE_MS: z.coerce.number().int().positive().default(500),
    AGENT_RECONNECT_MAX_MS: z.coerce.number().int().positive().default(30000),
    AGENT_TLS_INSECURE: z.coerce.boolean().default(false),
  }),
);

const logger = createLogger('agent');

function parseArgs(argv: string[]): ParsedArgs {
  const [command, ...rest] = argv;
  const values: Record<string, string> = {};
  const flags = new Set<string>();

  for (let i = 0; i < rest.length; i += 1) {
    const item = rest[i];
    if (!item?.startsWith('--')) {
      continue;
    }

    const key = item.slice(2);
    const next = rest[i + 1];
    if (!next || next.startsWith('--')) {
      flags.add(key);
      continue;
    }

    values[key] = next;
    i += 1;
  }

  return { command, values, flags };
}

function configPath(): string {
  if (env.AGENT_CONFIG_PATH) {
    return env.AGENT_CONFIG_PATH;
  }

  return path.join(os.homedir(), '.parosat', 'agent.json');
}

async function ensureConfigDir(filePath: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
}

async function saveConfig(config: LoginConfig): Promise<void> {
  const filePath = configPath();
  await ensureConfigDir(filePath);
  await fs.writeFile(filePath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await fs.chmod(filePath, 0o600).catch(() => {
    // Best-effort on non-POSIX filesystems.
  });
}

async function loadConfig(): Promise<LoginConfig> {
  const raw = await fs.readFile(configPath(), 'utf8');
  const parsed = JSON.parse(raw) as Partial<LoginConfig>;

  if (!parsed.apiKey || !parsed.apiUrl) {
    throw new Error('invalid agent config, run `agent login` again');
  }

  return {
    apiKey: parsed.apiKey,
    apiUrl: parsed.apiUrl,
    savedAt: parsed.savedAt ?? new Date().toISOString(),
  };
}

async function promptSecret(prompt: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const result = await rl.question(prompt);
    return result.trim();
  } finally {
    rl.close();
  }
}

function parseHostPort(value: string): { host: string; port: number } {
  const [host, portString] = value.split(':', 2);
  const port = Number(portString);

  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid host:port value: ${value}`);
  }

  return { host, port };
}

function jitterDelay(ms: number): number {
  const spread = Math.floor(ms * 0.2);
  return ms + Math.floor(Math.random() * (spread + 1));
}

async function loginCommand(args: ParsedArgs): Promise<void> {
  const apiUrl = args.values['api-url'] ?? env.AGENT_CONTROL_API_URL;
  const apiKey = args.values['api-key'] ?? (await promptSecret('API key: '));

  if (!apiKey || apiKey.length < 12) {
    throw new Error('api key is missing or too short');
  }

  await saveConfig({
    apiUrl,
    apiKey,
    savedAt: new Date().toISOString(),
  });

  logger.info({ configPath: configPath(), apiUrl }, 'agent login saved');
}

async function fetchTunnelToken(params: {
  apiUrl: string;
  apiKey: string;
  tunnelId: string;
  agentId: string;
}): Promise<string> {
  const response = await fetch(`${params.apiUrl.replace(/\/$/, '')}/v1/tokens/tunnel`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': params.apiKey,
    },
    body: JSON.stringify({
      tenantId: params.tunnelId,
      tunnelId: params.tunnelId,
      agentId: params.agentId,
      scope: ['http', 'tcp', 'ws'],
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`failed to fetch tunnel token: ${response.status} ${body}`);
  }

  const json = (await response.json()) as { token?: string };
  if (!json.token) {
    throw new Error('control-api returned empty token');
  }

  return json.token;
}

function establishTlsSocket(server: { host: string; port: number }): tls.TLSSocket {
  return tls.connect({
    host: server.host,
    port: server.port,
    servername: server.host,
    rejectUnauthorized: !env.AGENT_TLS_INSECURE,
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.3',
  });
}

async function handleHttpStream(params: {
  streamId: number;
  mux: StreamMux;
  metadata: Record<string, unknown>;
  upstream: { host: string; port: number };
  streamMap: Map<number, StreamContext>;
  tunnelId: string;
}): Promise<void> {
  const method = typeof params.metadata.method === 'string' ? params.metadata.method : 'GET';
  const reqPath = typeof params.metadata.path === 'string' ? params.metadata.path : '/';
  const headers = (typeof params.metadata.headers === 'object' && params.metadata.headers !== null)
    ? params.metadata.headers as Record<string, string>
    : undefined;

  const streamLogger = logger.child({ tunnelId: params.tunnelId, streamId: params.streamId, mode: 'http' });

  const url = new URL(reqPath, `http://${params.upstream.host}:${params.upstream.port}`).toString();
  const requestBody = new PassThrough();

  params.streamMap.set(params.streamId, {
    mode: 'http',
    logger: streamLogger,
    requestBody,
    closedByGateway: false,
    done: false,
  });

  const hasBody = !['GET', 'HEAD'].includes(method.toUpperCase());
  const upstreamResponse = await undiciRequest(url, {
    method,
    headers,
    body: hasBody ? requestBody : undefined,
  });

  await params.mux.streamData(
    params.streamId,
    Buffer.from(
      `${JSON.stringify({ statusCode: upstreamResponse.statusCode, headers: upstreamResponse.headers })}\n\n`,
      'utf8',
    ),
  );

  for await (const chunk of upstreamResponse.body) {
    await params.mux.streamData(params.streamId, Buffer.from(chunk));
  }

  await params.mux.closeStream(params.streamId);

  const context = params.streamMap.get(params.streamId);
  if (context && context.mode === 'http') {
    context.done = true;
  }

  params.streamMap.delete(params.streamId);
  streamLogger.info({ path: reqPath, method }, 'http stream completed');
}

async function handleTcpStream(params: {
  streamId: number;
  mux: StreamMux;
  upstream: { host: string; port: number };
  streamMap: Map<number, StreamContext>;
  tunnelId: string;
  mode: 'tcp' | 'ws';
}): Promise<void> {
  const streamLogger = logger.child({ tunnelId: params.tunnelId, streamId: params.streamId, mode: params.mode });

  const socket = net.connect({
    host: params.upstream.host,
    port: params.upstream.port,
  });

  params.streamMap.set(params.streamId, {
    mode: params.mode,
    logger: streamLogger,
    socket,
    done: false,
  });

  socket.on('data', (chunk) => {
    void params.mux.streamData(params.streamId, chunk);
  });

  socket.on('close', () => {
    void params.mux.closeStream(params.streamId);
    params.streamMap.delete(params.streamId);
    streamLogger.info('tcp stream closed');
  });

  socket.on('error', (error) => {
    streamLogger.warn({ err: error }, 'tcp upstream error');
    params.streamMap.delete(params.streamId);
    void params.mux.send({
      version: FRAME_VERSION,
      type: FrameType.Error,
      flags: 0,
      streamId: params.streamId,
      payload: Buffer.from(error.message, 'utf8'),
    });
    void params.mux.closeStream(params.streamId);
  });

  await once(socket, 'connect');
  streamLogger.info({ upstream: `${params.upstream.host}:${params.upstream.port}` }, 'tcp stream connected');
}

async function runAgentSession(params: {
  tunnelId: string;
  server: { host: string; port: number };
  upstream: { host: string; port: number };
  apiUrl: string;
  apiKey: string;
  agentId: string;
}): Promise<void> {
  const token = await fetchTunnelToken({
    apiUrl: params.apiUrl,
    apiKey: params.apiKey,
    tunnelId: params.tunnelId,
    agentId: params.agentId,
  });

  const socket = establishTlsSocket(params.server);
  await once(socket, 'secureConnect');

  const mux = new StreamMux({
    write: (chunk) => socket.write(chunk),
    onBackpressure: async () => {
      await once(socket, 'drain');
    },
    maxFrameSize: 2 * 1024 * 1024,
  });

  const streamMap = new Map<number, StreamContext>();
  const sessionLogger = logger.child({ tunnelId: params.tunnelId, server: `${params.server.host}:${params.server.port}` });

  socket.on('data', (chunk) => {
    try {
      mux.ingest(chunk);
    } catch (error) {
      sessionLogger.warn({ err: error }, 'failed to decode frame');
      socket.destroy();
    }
  });

  socket.on('error', (error) => {
    sessionLogger.warn({ err: error }, 'gateway socket error');
  });

  await mux.send({
    version: FRAME_VERSION,
    type: FrameType.Hello,
    flags: 0,
    streamId: 0,
    payload: Buffer.from(JSON.stringify({ token }), 'utf8'),
  });

  mux.on('open', (streamId, metadataBuf) => {
    void (async () => {
      const metadata = JSON.parse(metadataBuf.toString('utf8')) as Record<string, unknown>;
      const mode = typeof metadata.mode === 'string' ? metadata.mode : 'http';

      if (mode === 'http') {
        await handleHttpStream({
          streamId,
          mux,
          metadata,
          upstream: params.upstream,
          streamMap,
          tunnelId: params.tunnelId,
        });
        return;
      }

      if (mode === 'tcp' || mode === 'ws') {
        await handleTcpStream({
          streamId,
          mux,
          upstream: params.upstream,
          streamMap,
          tunnelId: params.tunnelId,
          mode,
        });
        return;
      }

      await mux.send({
        version: FRAME_VERSION,
        type: FrameType.Error,
        flags: 0,
        streamId,
        payload: Buffer.from(`unsupported mode: ${mode}`, 'utf8'),
      });
      await mux.closeStream(streamId);
    })().catch((error: unknown) => {
      const streamLogger = logger.child({ tunnelId: params.tunnelId, streamId });
      streamLogger.error({ err: error }, 'stream handler failed');
      void mux.send({
        version: FRAME_VERSION,
        type: FrameType.Error,
        flags: 0,
        streamId,
        payload: Buffer.from((error as Error).message ?? 'stream_failed', 'utf8'),
      });
      void mux.closeStream(streamId);
    });
  });

  mux.on('data', (streamId, chunk) => {
    const stream = streamMap.get(streamId);
    if (!stream) {
      return;
    }

    if (stream.mode === 'http') {
      stream.requestBody.write(chunk);
      return;
    }

    stream.socket.write(chunk);
  });

  mux.on('close', (streamId) => {
    const stream = streamMap.get(streamId);
    if (!stream) {
      return;
    }

    if (stream.mode === 'http') {
      stream.closedByGateway = true;
      stream.requestBody.end();
    } else {
      stream.socket.end();
    }

    streamMap.delete(streamId);
  });

  mux.on('frame', (frame) => {
    if (frame.type === FrameType.Ping) {
      void mux.send({
        version: FRAME_VERSION,
        type: FrameType.Pong,
        flags: 0,
        streamId: 0,
        payload: frame.payload,
      });
      return;
    }

    if (frame.type === FrameType.StreamHalfClose) {
      const stream = streamMap.get(frame.streamId);
      if (!stream) {
        return;
      }

      if (stream.mode === 'http') {
        stream.closedByGateway = true;
        stream.requestBody.end();
      } else {
        stream.socket.end();
      }
      return;
    }

    if (frame.type === FrameType.HelloAck) {
      sessionLogger.info('session established');
    }
  });

  await Promise.race([once(socket, 'close'), once(socket, 'error')]);

  for (const stream of streamMap.values()) {
    if (stream.mode === 'http') {
      stream.requestBody.end();
    } else {
      stream.socket.destroy();
    }
  }

  streamMap.clear();
}

async function startCommand(args: ParsedArgs): Promise<void> {
  const tunnelId = args.values.tunnel;
  const serverRaw = args.values.server;
  const upstreamRaw = args.values.upstream;

  if (!tunnelId || !serverRaw || !upstreamRaw) {
    throw new Error('usage: agent start --tunnel <id> --server <host:port> --upstream <host:port>');
  }

  const server = parseHostPort(serverRaw);
  const upstream = parseHostPort(upstreamRaw);

  const cfg = await loadConfig();
  const apiUrl = args.values['api-url'] ?? cfg.apiUrl;
  const apiKey = cfg.apiKey;
  const agentId = `${os.hostname()}-${randomUUID().slice(0, 8)}`;

  let delay = env.AGENT_RECONNECT_BASE_MS;

  for (;;) {
    try {
      await runAgentSession({
        tunnelId,
        server,
        upstream,
        apiUrl,
        apiKey,
        agentId,
      });
      delay = env.AGENT_RECONNECT_BASE_MS;
    } catch (error) {
      logger.error({ err: error, tunnelId }, 'agent session failed');
    }

    const sleepMs = jitterDelay(delay);
    logger.warn({ retryInMs: sleepMs, tunnelId }, 'reconnecting to gateway');
    await new Promise((resolve) => setTimeout(resolve, sleepMs));
    delay = Math.min(delay * 2, env.AGENT_RECONNECT_MAX_MS);
  }
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));

  switch (parsed.command) {
    case 'login':
      await loginCommand(parsed);
      return;
    case 'start':
      await startCommand(parsed);
      return;
    default:
      console.log('Usage:');
      console.log('  agent login --api-url <url> --api-key <key>');
      console.log('  agent start --tunnel <id> --server <host:port> --upstream <host:port> [--api-url <url>]');
      process.exit(parsed.command ? 1 : 0);
  }
}

main().catch((error: unknown) => {
  logger.error({ err: error }, 'agent terminated');
  process.exit(1);
});
