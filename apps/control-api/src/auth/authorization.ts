import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthenticatedKey } from './api-keys.js';

export type RequestAuth = {
  apiKey: AuthenticatedKey;
};

export function ensureScope(request: FastifyRequest, reply: FastifyReply, scope: string): boolean {
  const auth = request.auth;
  if (!auth || !auth.apiKey.scopes.includes(scope)) {
    reply.code(403).send({ error: `missing required scope: ${scope}` });
    return false;
  }

  return true;
}
