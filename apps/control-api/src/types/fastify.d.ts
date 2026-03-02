import 'fastify';
import type { RequestAuth } from '../auth/authorization.js';

declare module 'fastify' {
  interface FastifyRequest {
    auth?: RequestAuth;
  }
}
