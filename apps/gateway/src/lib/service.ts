import { once } from 'node:events';
import tls, { type TLSSocket } from 'node:tls';
import { Readable } from 'node:stream';
import type { Socket } from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import Fastify from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Counter, Histogram } from 'prom-client';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { createMetrics } from '@parosat/metrics';
import { FRAME_VERSION, FrameType, StreamMux } from '@parosat/protocol';
import type { GatewayConfig, GatewayDependencies, RouteRecord, StartedGateway } from './types.js';

type PendingHttpStream = {
  kind: 'http';
  sessionId: string;
  streamId: number;
  headerParsed: boolean;
  headerBuffer: Buffer;
  response: ServerResponse;
  timeout: NodeJS.Timeout;
  startedAt: number;
  bytesIn: number;
  bytesOut: number;
  finished: boolean;
};

type PendingWsStream = {
  kind: 'ws';
  sessionId: string;
  streamId: number;
  socket: WebSocket;
  timeout: NodeJS.Timeout;
  startedAt: number;
  bytesIn: number;
  bytesOut: number;
  finished: boolean;
};

type PendingStream = PendingHttpStream | PendingWsStream;

type AgentSession = {
  sessionId: string;
  tunnelId: string;
  subdomain: string;
  mux: StreamMux;
  socket: TLSSocket;
  lastPongAt: number;
  heartbeatTimer: NodeJS.Timeout;
  routeRefreshTimer: NodeJS.Timeout;
  closed: boolean;
};

function streamKey(sessionId: string, streamId: number): string {
  return `${sessionId}:${streamId}`;
}

function parseHost(host?: string): string {
  return (host ?? '').split(':', 1)[0]?.toLowerCase() ?? '';
}

function extractSubdomain(host: string, suffix: string): string | null {
  const loweredSuffix = suffix.toLowerCase();
  if (!host.endsWith(loweredSuffix)) {
    return null;
  }

  const prefix = host.slice(0, host.length - loweredSuffix.length);
  if (!prefix.endsWith('.') || prefix.length <= 1) {
    return null;
  }

  const subdomain = prefix.slice(0, -1);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,40}[a-z0-9])?$/.test(subdomain)) {
    return null;
  }

  return subdomain;
}

function parseResponseHeaderChunk(buffer: Buffer):
  | { done: false }
  | { done: true; header: { statusCode: number; headers: Record<string, string> }; rest: Buffer } {
  const marker = buffer.indexOf('\n\n');
  if (marker === -1) {
    return { done: false };
  }

  const head = buffer.subarray(0, marker).toString('utf8');
  const parsed = JSON.parse(head) as { statusCode: number; headers: Record<string, string> };
  if (
    typeof parsed.statusCode !== 'number'
    || parsed.statusCode < 100
    || parsed.statusCode > 599
    || typeof parsed.headers !== 'object'
    || parsed.headers === null
  ) {
    throw new Error('invalid upstream response header');
  }

  return {
    done: true,
    header: parsed,
    rest: buffer.subarray(marker + 2),
  };
}

export async function createGateway(config: GatewayConfig, deps: GatewayDependencies): Promise<StartedGateway> {
  const logger = deps.logger;
  const metrics = createMetrics('gateway_');
  const bytesCounter = new Counter({
    name: 'gateway_stream_bytes_total',
    help: 'Total bytes passing through streams',
    labelNames: ['direction', 'mode'],
    registers: [metrics.registry],
  });
  const streamErrors = new Counter({
    name: 'gateway_stream_errors_total',
    help: 'Total stream processing errors',
    labelNames: ['reason'],
    registers: [metrics.registry],
  });
  const streamDuration = new Histogram({
    name: 'gateway_stream_duration_seconds_v2',
    help: 'Gateway stream duration',
    labelNames: ['mode'],
    buckets: [0.01, 0.05, 0.1, 0.5, 1, 3, 5, 10, 30, 60],
    registers: [metrics.registry],
  });

  const app = Fastify({
    logger: false,
    loggerInstance: logger as never,
    requestIdHeader: 'x-request-id',
    requestTimeout: config.streamTimeoutMs,
    bodyLimit: 10 * 1024 * 1024,
    trustProxy: true,
    disableRequestLogging: false,
  });
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', (_req, payload, done) => {
    done(null, payload);
  });

  const sessionsByTunnelId = new Map<string, AgentSession>();
  const sessionsBySubdomain = new Map<string, AgentSession>();
  const pendingStreams = new Map<string, PendingStream>();

  function finishPending(pending: PendingStream): void {
    if (pending.finished) {
      return;
    }

    pending.finished = true;
    clearTimeout(pending.timeout);
    streamDuration.labels(pending.kind).observe((Date.now() - pending.startedAt) / 1000);

    if (pending.bytesIn > 0) {
      bytesCounter.labels('in', pending.kind).inc(pending.bytesIn);
    }
    if (pending.bytesOut > 0) {
      bytesCounter.labels('out', pending.kind).inc(pending.bytesOut);
    }

    pendingStreams.delete(streamKey(pending.sessionId, pending.streamId));
  }

  async function closeSession(session: AgentSession, reason: string): Promise<void> {
    if (session.closed) {
      return;
    }

    session.closed = true;
    clearInterval(session.heartbeatTimer);
    clearInterval(session.routeRefreshTimer);

    sessionsByTunnelId.delete(session.tunnelId);
    sessionsBySubdomain.delete(session.subdomain);
    metrics.activeSessions.set(sessionsByTunnelId.size);

    const currentRoute = await deps.registry.getRoute(session.subdomain);
    if (currentRoute && currentRoute.instanceId === config.instanceId && currentRoute.tunnelId === session.tunnelId) {
      await deps.registry.delRoute(session.subdomain);
    }

    for (const pending of pendingStreams.values()) {
      if (pending.sessionId !== session.sessionId) {
        continue;
      }

      finishPending(pending);
      if (pending.kind === 'http') {
        if (!pending.response.headersSent) {
          pending.response.statusCode = 502;
        }
        pending.response.end(reason);
      } else if (pending.socket.readyState === pending.socket.OPEN) {
        pending.socket.close(1011, reason);
      }
    }

    if (!session.socket.destroyed) {
      session.socket.destroy();
    }

    logger.info({ tunnelId: session.tunnelId, subdomain: session.subdomain, reason }, 'agent session closed');
  }

  async function registerSession(socket: TLSSocket, mux: StreamMux, token: string): Promise<AgentSession> {
    const claims = await deps.validateToken(token);
    const tunnel = await deps.tunnelStore.findTunnelById(claims.tunnelId);
    if (!tunnel || tunnel.status !== 'active') {
      throw new Error('tunnel not active');
    }

    const existing = sessionsByTunnelId.get(tunnel.id);
    if (existing) {
      await closeSession(existing, 'replaced_by_new_connection');
    }

    const sessionId = `${tunnel.id}:${Date.now()}`;
    const now = Date.now();
    const session: AgentSession = {
      sessionId,
      tunnelId: tunnel.id,
      subdomain: tunnel.reservedSubdomain,
      mux,
      socket,
      lastPongAt: now,
      heartbeatTimer: setInterval(() => {
        if (Date.now() - session.lastPongAt > config.heartbeatTimeoutMs) {
          void closeSession(session, 'heartbeat_timeout');
          return;
        }

        void session.mux.send({
          version: FRAME_VERSION,
          type: FrameType.Ping,
          flags: 0,
          streamId: 0,
          payload: Buffer.from(String(Date.now()), 'utf8'),
        }).catch((error: unknown) => {
          logger.warn({ err: error, tunnelId: session.tunnelId }, 'failed to send heartbeat ping');
        });
      }, config.heartbeatIntervalMs),
      routeRefreshTimer: setInterval(() => {
        const record: RouteRecord = {
          instanceId: config.instanceId,
          tunnelId: tunnel.id,
          subdomain: tunnel.reservedSubdomain,
          updatedAt: Date.now(),
        };

        void deps.registry.setRoute(tunnel.reservedSubdomain, record, config.routeTtlSeconds).catch((error: unknown) => {
          logger.warn({ err: error, tunnelId: tunnel.id }, 'failed to refresh route ttl');
        });
      }, Math.max(1000, Math.floor((config.routeTtlSeconds * 1000) / 2))),
      closed: false,
    };

    sessionsByTunnelId.set(tunnel.id, session);
    sessionsBySubdomain.set(tunnel.reservedSubdomain, session);
    metrics.activeSessions.set(sessionsByTunnelId.size);

    await deps.registry.setRoute(tunnel.reservedSubdomain, {
      instanceId: config.instanceId,
      tunnelId: tunnel.id,
      subdomain: tunnel.reservedSubdomain,
      updatedAt: Date.now(),
    }, config.routeTtlSeconds);

    await session.mux.send({
      version: FRAME_VERSION,
      type: FrameType.HelloAck,
      flags: 0,
      streamId: 0,
      payload: Buffer.from(JSON.stringify({
        instanceId: config.instanceId,
        heartbeatIntervalMs: config.heartbeatIntervalMs,
      }), 'utf8'),
    });

    logger.info({ tunnelId: tunnel.id, subdomain: tunnel.reservedSubdomain }, 'agent authenticated');
    return session;
  }

  function installSessionMuxHandlers(session: AgentSession): void {
    session.mux.on('data', (streamId: number, chunk: Buffer) => {
      const pending = pendingStreams.get(streamKey(session.sessionId, streamId));
      if (!pending) {
        return;
      }

      pending.bytesIn += chunk.length;

      if (pending.kind === 'http') {
        if (!pending.headerParsed) {
          pending.headerBuffer = Buffer.concat([pending.headerBuffer, chunk]);
          try {
            const parsed = parseResponseHeaderChunk(pending.headerBuffer);
            if (!parsed.done) {
              return;
            }

            pending.headerParsed = true;
            pending.response.writeHead(parsed.header.statusCode, parsed.header.headers);
            if (parsed.rest.length > 0) {
              pending.response.write(parsed.rest);
            }
          } catch {
            streamErrors.labels('bad_response_header').inc();
            finishPending(pending);
            pending.response.statusCode = 502;
            pending.response.end('invalid upstream response header');
          }
          return;
        }

        pending.response.write(chunk);
        return;
      }

      if (pending.kind === 'ws' && pending.socket.readyState === pending.socket.OPEN) {
        pending.socket.send(chunk);
      }
    });

    session.mux.on('close', (streamId: number) => {
      const pending = pendingStreams.get(streamKey(session.sessionId, streamId));
      if (!pending) {
        return;
      }

      finishPending(pending);
      if (pending.kind === 'http') {
        pending.response.end();
      } else if (pending.socket.readyState === pending.socket.OPEN) {
        pending.socket.close();
      }
    });

    session.mux.on('error', (streamId: number, error: Error) => {
      const pending = pendingStreams.get(streamKey(session.sessionId, streamId));
      if (!pending) {
        return;
      }

      streamErrors.labels('stream_error').inc();
      finishPending(pending);
      if (pending.kind === 'http') {
        if (!pending.response.headersSent) {
          pending.response.statusCode = 502;
        }
        pending.response.end(error.message);
      } else if (pending.socket.readyState === pending.socket.OPEN) {
        pending.socket.close(1011, error.message);
      }
    });

    session.mux.on('frame', (frame) => {
      if (frame.type === FrameType.Ping) {
        void session.mux.send({
          version: FRAME_VERSION,
          type: FrameType.Pong,
          flags: 0,
          streamId: 0,
          payload: frame.payload,
        });
        return;
      }

      if (frame.type === FrameType.Pong) {
        session.lastPongAt = Date.now();
      }

      if (frame.type === FrameType.StreamHalfClose) {
        const pending = pendingStreams.get(streamKey(session.sessionId, frame.streamId));
        if (!pending) {
          return;
        }

        if (pending.kind === 'http') {
          // Upstream half-close for response body currently has no special handling.
          return;
        }
      }
    });
  }

  async function handleAgentConnection(socket: TLSSocket): Promise<void> {
    const mux = new StreamMux({
      write: (chunk) => socket.write(chunk),
      onBackpressure: async () => {
        await once(socket, 'drain');
      },
      maxFrameSize: 2 * 1024 * 1024,
    });

    let authenticatedSession: AgentSession | null = null;

    mux.on('frame', (frame) => {
      if (frame.type !== FrameType.Hello || authenticatedSession) {
        return;
      }

      const payload = JSON.parse(frame.payload.toString('utf8')) as { token?: string };
      if (!payload.token) {
        void mux.send({
          version: FRAME_VERSION,
          type: FrameType.Error,
          flags: 0,
          streamId: 0,
          payload: Buffer.from('missing token', 'utf8'),
        });
        socket.destroy();
        return;
      }

      void registerSession(socket, mux, payload.token)
        .then((session) => {
          authenticatedSession = session;
          installSessionMuxHandlers(session);
        })
        .catch((error: unknown) => {
          logger.warn({ err: error }, 'agent authentication failed');
          void mux.send({
            version: FRAME_VERSION,
            type: FrameType.Error,
            flags: 0,
            streamId: 0,
            payload: Buffer.from('auth_failed', 'utf8'),
          }).finally(() => socket.destroy());
        });
    });

    socket.on('data', (chunk) => {
      try {
        mux.ingest(chunk);
      } catch (error) {
        logger.warn({ err: error }, 'failed to decode frame from agent');
        socket.destroy();
      }
    });

    socket.on('error', (error) => {
      logger.warn({ err: error }, 'agent socket error');
    });

    socket.on('close', () => {
      if (authenticatedSession) {
        void closeSession(authenticatedSession, 'socket_closed');
      }
    });
  }

  function sessionForSubdomain(subdomain: string): AgentSession | null {
    return sessionsBySubdomain.get(subdomain) ?? null;
  }

  async function handleHttpTunnelRequest(request: FastifyRequest, reply: FastifyReply, session: AgentSession): Promise<void> {
    const streamId = await session.mux.openStream(Buffer.from(JSON.stringify({
      mode: 'http',
      method: request.method,
      path: request.url,
      headers: request.headers,
      proto: request.headers['x-forwarded-proto'] ?? 'http',
    }), 'utf8'));

    const timeout = setTimeout(() => {
      const pending = pendingStreams.get(streamKey(session.sessionId, streamId));
      if (!pending || pending.finished) {
        return;
      }

      streamErrors.labels('stream_timeout').inc();
      finishPending(pending);
      if (pending.kind === 'http') {
        pending.response.statusCode = 504;
        pending.response.end('gateway timeout');
      }

      void session.mux.closeStream(streamId);
    }, config.streamTimeoutMs);

    const pending: PendingHttpStream = {
      kind: 'http',
      sessionId: session.sessionId,
      streamId,
      headerParsed: false,
      headerBuffer: Buffer.alloc(0),
      response: reply.raw,
      timeout,
      startedAt: Date.now(),
      bytesIn: 0,
      bytesOut: 0,
      finished: false,
    };
    pendingStreams.set(streamKey(session.sessionId, streamId), pending);
    metrics.streamsOpened.labels('http').inc();

    const inbound = request.body instanceof Readable ? request.body : request.raw;

    inbound.on('data', (chunk: Buffer) => {
      pending.bytesOut += chunk.length;
      void session.mux.streamData(streamId, chunk);
    });

    inbound.on('end', () => {
      void session.mux.send({
        version: FRAME_VERSION,
        type: FrameType.StreamHalfClose,
        flags: 0,
        streamId,
        payload: Buffer.alloc(0),
      });
    });

    request.raw.on('aborted', () => {
      const live = pendingStreams.get(streamKey(session.sessionId, streamId));
      if (!live) {
        return;
      }

      streamErrors.labels('client_aborted').inc();
      finishPending(live);
      void session.mux.closeStream(streamId);
    });

    inbound.on('error', () => {
      const live = pendingStreams.get(streamKey(session.sessionId, streamId));
      if (!live) {
        return;
      }

      streamErrors.labels('request_stream_error').inc();
      finishPending(live);
      void session.mux.closeStream(streamId);
    });

    await reply.hijack();
  }

  function handleWsTunnelRequest(socket: WebSocket, request: IncomingMessage, session: AgentSession): void {
    void (async () => {
      const streamId = await session.mux.openStream(Buffer.from(JSON.stringify({
        mode: 'ws',
        path: request.url,
        headers: request.headers,
        proto: request.headers['x-forwarded-proto'] ?? 'http',
      }), 'utf8'));

      const timeout = setTimeout(() => {
        const pending = pendingStreams.get(streamKey(session.sessionId, streamId));
        if (!pending || pending.finished) {
          return;
        }

        streamErrors.labels('ws_timeout').inc();
        finishPending(pending);
        if (pending.kind === 'ws' && pending.socket.readyState === pending.socket.OPEN) {
          pending.socket.close(1011, 'gateway timeout');
        }

        void session.mux.closeStream(streamId);
      }, config.streamTimeoutMs);

      const pending: PendingWsStream = {
        kind: 'ws',
        sessionId: session.sessionId,
        streamId,
        socket,
        timeout,
        startedAt: Date.now(),
        bytesIn: 0,
        bytesOut: 0,
        finished: false,
      };
      pendingStreams.set(streamKey(session.sessionId, streamId), pending);
      metrics.streamsOpened.labels('ws').inc();

      socket.on('message', (data: RawData) => {
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data.toString(), 'utf8');
        pending.bytesOut += chunk.length;
        void session.mux.streamData(streamId, chunk);
      });

      socket.on('close', () => {
        const live = pendingStreams.get(streamKey(session.sessionId, streamId));
        if (!live) {
          return;
        }

        finishPending(live);
        void session.mux.closeStream(streamId);
      });

      socket.on('error', () => {
        const live = pendingStreams.get(streamKey(session.sessionId, streamId));
        if (!live) {
          return;
        }

        streamErrors.labels('ws_error').inc();
        finishPending(live);
        void session.mux.closeStream(streamId);
      });
    })().catch((error: unknown) => {
      logger.warn({ err: error }, 'failed to open websocket stream');
      if (socket.readyState === socket.OPEN) {
        socket.close(1011, 'stream_open_failed');
      }
    });
  }

  app.get('/healthz', async () => {
    const [redisOk, dbOk] = await Promise.all([deps.registry.healthcheck(), deps.tunnelStore.healthcheck()]);
    return {
      status: redisOk && dbOk ? 'ok' : 'degraded',
      redis: redisOk,
      postgres: dbOk,
      activeSessions: sessionsByTunnelId.size,
      pendingStreams: pendingStreams.size,
      instanceId: config.instanceId,
    };
  });

  app.get('/metrics', async (_request, reply) => {
    reply.header('content-type', metrics.registry.contentType);
    reply.send(await metrics.registry.metrics());
  });

  
  app.route({
    method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'],
    url: '/*',
    handler: async (request, reply) => {
      const host = parseHost(request.headers.host);
      if (host === config.domainEdge) {
        if (request.method !== 'GET') {
          reply.code(405).send({ error: 'method_not_allowed' });
          return;
        }

        reply.send({
          service: 'gateway',
          instanceId: config.instanceId,
          activeSessions: sessionsByTunnelId.size,
          pendingStreams: pendingStreams.size,
          forwardedProto: request.headers['x-forwarded-proto'] ?? null,
        });
        return;
      }

      const subdomain = extractSubdomain(host, config.domainTunnelsSuffix);
      if (!subdomain) {
        reply.code(404).send({ error: 'unknown_host' });
        return;
      }

      const localSession = sessionForSubdomain(subdomain);
      if (!localSession) {
        const route = await deps.registry.getRoute(subdomain);
        if (route && route.instanceId !== config.instanceId) {
          reply.code(503).send({
            error: 'tunnel_attached_to_other_gateway',
            instanceId: route.instanceId,
          });
          return;
        }

        reply.code(503).send({ error: 'no_active_tunnel' });
        return;
      }

      await handleHttpTunnelRequest(request, reply, localSession);
    },
  });
  const wss = new WebSocketServer({ noServer: true });

  const onUpgrade = (request: IncomingMessage, socket: Socket, head: Buffer): void => {
    const host = parseHost(request.headers.host);
    const subdomain = extractSubdomain(host, config.domainTunnelsSuffix);
    if (!subdomain) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const local = sessionForSubdomain(subdomain);
    if (!local) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      handleWsTunnelRequest(ws, request, local);
    });
  };
  const agentServer = tls.createServer(
    {
      cert: config.tlsCertPem,
      key: config.tlsKeyPem,
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.3',
      requestCert: false,
      rejectUnauthorized: false,
    },
    (socket) => {
      void handleAgentConnection(socket);
    },
  );

  await new Promise<void>((resolve, reject) => {
    agentServer.once('error', reject);
    agentServer.listen(config.agentPort, config.agentHost, () => {
      agentServer.off('error', reject);
      resolve();
    });
  });

  await app.listen({ host: config.publicHost, port: config.publicPort });
  app.server.on('upgrade', onUpgrade);
  logger.info({ host: config.publicHost, port: config.publicPort }, 'public ingress listening');
  logger.info({ host: config.agentHost, port: config.agentPort }, 'agent tls listener ready');

  return {
    app,
    close: async () => {
      for (const session of sessionsByTunnelId.values()) {
        await closeSession(session, 'gateway_shutdown');
      }

      await Promise.allSettled([
        new Promise<void>((resolve) => {
          app.server.off('upgrade', onUpgrade);
          wss.close();
          app.close().then(() => resolve());
        }),
        new Promise<void>((resolve) => {
          agentServer.close(() => resolve());
        }),
      ]);
    },
  };
}
