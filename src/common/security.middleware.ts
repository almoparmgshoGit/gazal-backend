import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/** Routes that take multipart bodies (uploads). Everything else is JSON only. */
const MULTIPART_PATHS = [/^\/api\/v1\/files\/?$/];

/**
 * Runs before routing:
 * - request id (validated if the client sent one) on every response, refused requests included;
 * - only known HTTP methods (TRACE/CONNECT/custom verbs are refused: method tampering);
 * - `Content-Type` must be JSON on requests with a body, multipart only on upload routes (415);
 * - API responses are never cached by browsers or shared caches (web cache deception/poisoning).
 */
export function securityMiddleware(req: Request, res: Response, next: NextFunction) {
  const incoming = req.header('x-request-id');
  res.setHeader('X-Request-Id', incoming && /^[\w.-]{8,64}$/.test(incoming) ? incoming : randomUUID());
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');

  if (!ALLOWED_METHODS.has(req.method)) {
    res.status(405).json({ statusCode: 405, message: 'Method not allowed' });
    return;
  }

  const hasBody = Number(req.header('content-length') ?? 0) > 0 || req.header('transfer-encoding') !== undefined;
  if (BODY_METHODS.has(req.method) && hasBody) {
    const type = (req.header('content-type') ?? '').toLowerCase();
    const multipartAllowed = MULTIPART_PATHS.some((p) => p.test(req.path));
    const ok =
      type.startsWith('application/json') || (multipartAllowed && type.startsWith('multipart/form-data'));
    if (!ok) {
      res.status(415).json({ statusCode: 415, message: 'Unsupported content type' });
      return;
    }
  }
  next();
}

/** JSON reviver that drops prototype-polluting keys before any code sees the body. */
export function safeJsonReviver(key: string, value: unknown) {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
  return value;
}
