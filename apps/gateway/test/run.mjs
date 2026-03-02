import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import tls from 'node:tls';
import { once } from 'node:events';
import selfsigned from 'selfsigned';
import { WebSocket } from 'ws';
import { createGateway } from '../dist/lib/service.js';
import { FRAME_VERSION, StreamMux } from '../../../packages/protocol/dist/index.js';
const FrameType = { Hello: 1, HelloAck: 2, StreamHalfClose: 12, Ping: 20, Pong: 21 };

class InMemoryRegistry {
  constructor() {
    this.routes = new Map();
  }

  async getRoute(subdomain) {
    return this.routes.get(subdomain) ?? null;
  }

  async setRoute(subdomain, record) {
    this.routes.set(subdomain, record);
  }

  async delRoute(subdomain) {
    this.routes.delete(subdomain);
  }

  async healthcheck() {
    return true;
  }
}

class InMemoryTunnelStore {
  constructor(tunnels) {
    this.tunnels = tunnels;
  }

  async findTunnelById(tunnelId) {
    return this.tunnels.get(tunnelId) ?? null;
  }

  async healthcheck() {
    return true;
  }
}

function createTestLogger() {
  const noop = () => {};
  const logger = {
    info: noop, warn: noop, error: noop, debug: noop, fatal: noop, trace: noop,
    child: () => logger,
  };
  return logger;
}

async function getFreePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('failed to get free port');
  }

  const port = address.port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function waitFor(condition, timeoutMs = 5000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (condition()) {
        resolve();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error('timeout waiting for condition'));
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

async function httpRequest({ port, path, method = 'GET', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
          headers: res.headers,
        });
      });
    });

    req.on('error', reject);
    if (body) {
      req.write(body);
    }
    req.end();
  });
}

async function createMockAgent({ host, port, token }) {
  const socket = tls.connect({ host, port, rejectUnauthorized: false, servername: 'gateway.local' });
  await once(socket, 'secureConnect');

  const mux = new StreamMux({
    write: (chunk) => socket.write(chunk),
    onBackpressure: async () => {
      await once(socket, 'drain');
    },
  });

  const streams = new Map();
  let acked = false;

  mux.on('open', (streamId, metadata) => {
    const meta = JSON.parse(metadata.toString('utf8'));
    streams.set(streamId, {
      mode: meta.mode,
      chunks: [],
    });
  });

  mux.on('data', (streamId, chunk) => {
    const stream = streams.get(streamId);
    if (!stream) {
      return;
    }

    if (stream.mode === 'ws') {
      void mux.streamData(streamId, chunk);
      return;
    }

    stream.chunks.push(chunk);
  });

  mux.on('close', (streamId) => {
    streams.delete(streamId);
  });

  mux.on('frame', (frame) => {
    if (frame.type === FrameType.HelloAck) {
      acked = true;
      return;
    }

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
      const stream = streams.get(frame.streamId);
      if (!stream || stream.mode !== 'http') {
        return;
      }

      const body = Buffer.concat(stream.chunks).toString('utf8');
      const header = Buffer.from(`${JSON.stringify({ statusCode: 200, headers: { 'content-type': 'text/plain' } })}\n\n`, 'utf8');
      const response = Buffer.from(`echo:${body}`, 'utf8');
      void mux.streamData(frame.streamId, Buffer.concat([header, response]))
        .then(() => mux.closeStream(frame.streamId));
    }
  });

  socket.on('data', (chunk) => mux.ingest(chunk));

  await mux.send({
    version: FRAME_VERSION,
    type: FrameType.Hello,
    flags: 0,
    streamId: 0,
    payload: Buffer.from(JSON.stringify({ token }), 'utf8'),
  });

  await waitFor(() => acked, 5000);

  return {
    close: async () => {
      socket.destroy();
    },
  };
}

async function testGatewayIntegration() {
  const publicPort = await getFreePort();
  const agentPort = await getFreePort();
  const tunnelId = '11111111-1111-1111-1111-111111111111';
  const subdomain = 'testtunnel';

  const generated = selfsigned.generate([{ name: 'commonName', value: 'gateway.local' }], {
    keySize: 2048,
    days: 365,
  });

  const registry = new InMemoryRegistry();
  const tunnelStore = new InMemoryTunnelStore(
    new Map([
      [
        tunnelId,
        {
          id: tunnelId,
          mode: 'http',
          reservedSubdomain: subdomain,
          status: 'active',
        },
      ],
    ]),
  );

  const gateway = await createGateway(
    {
      instanceId: 'gw-test-1',
      publicHost: '127.0.0.1',
      publicPort,
      agentHost: '127.0.0.1',
      agentPort,
      domainEdge: 'edge.parosat.uz',
      domainTunnelsSuffix: 't.parosat.uz',
      routeTtlSeconds: 30,
      streamTimeoutMs: 10000,
      heartbeatIntervalMs: 1000,
      heartbeatTimeoutMs: 5000,
      tlsCertPem: generated.cert,
      tlsKeyPem: generated.private,
    },
    {
      registry,
      tunnelStore,
      validateToken: async (token) => {
        const prefix = 'test:';
        if (!token.startsWith(prefix)) {
          throw new Error('invalid token');
        }

        return { tunnelId: token.slice(prefix.length), subject: 'agent', scope: ['http', 'ws'] };
      },
      logger: createTestLogger(),
    },
  );

  const agent = await createMockAgent({
    host: '127.0.0.1',
    port: agentPort,
    token: `test:${tunnelId}`,
  });

  const mgmt = await httpRequest({
    port: publicPort,
    path: '/',
    headers: { Host: 'edge.parosat.uz', 'x-forwarded-proto': 'https' },
  });
  assert.equal(mgmt.statusCode, 200);
  const mgmtBody = JSON.parse(mgmt.body);
  assert.equal(mgmtBody.service, 'gateway');

  const res = await httpRequest({
    port: publicPort,
    path: '/echo',
    method: 'POST',
    headers: {
      Host: `${subdomain}.t.parosat.uz`,
      'content-type': 'text/plain',
      'x-forwarded-proto': 'https',
    },
    body: 'payload',
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body, 'echo:payload');

  await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${publicPort}/socket`, {
      headers: { Host: `${subdomain}.t.parosat.uz`, 'x-forwarded-proto': 'https' },
    });

    ws.on('open', () => {
      ws.send('hello');
    });

    ws.on('message', (message) => {
      try {
        assert.equal(message.toString(), 'hello');
        ws.close();
        resolve(undefined);
      } catch (error) {
        reject(error);
      }
    });

    ws.on('error', reject);
  });

  const health = await httpRequest({
    port: publicPort,
    path: '/healthz',
    headers: { Host: 'edge.parosat.uz' },
  });
  assert.equal(health.statusCode, 200);
  const healthBody = JSON.parse(health.body);
  assert.equal(healthBody.status, 'ok');

  await agent.close();
  await gateway.close();
}

await testGatewayIntegration();
console.log('PASS gateway integration tests');
