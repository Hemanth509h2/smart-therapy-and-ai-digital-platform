import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/**
 * Request ids: every response carries an `X-Request-Id` header, and server
 * logs written while handling the request (logError, the request log line)
 * include the same id, so a user's "request id" from a support ticket finds
 * the matching log lines. An incoming X-Request-Id (from Caddy, a load
 * balancer or the frontend) is kept when it looks like an id; anything else
 * is replaced, so a client can't inject text into the logs.
 */

const VALID_ID = /^[A-Za-z0-9._:-]{8,128}$/;
const store = new AsyncLocalStorage<{ requestId: string }>();

/** Express middleware: assigns the id and sets the response header. Mount first. */
export function assignRequestId(req: Request, res: Response, next: NextFunction) {
  const incoming = req.get('x-request-id');
  const id = incoming && VALID_ID.test(incoming) ? incoming : randomUUID();
  res.locals.requestId = id;
  res.set('X-Request-Id', id);
  next();
}

/**
 * Express middleware: runs the rest of the request inside an async context
 * holding its id, so currentRequestId() works anywhere below it. Mount after
 * the body parsers: they resume the chain from stream events, which would
 * drop a context started earlier.
 */
export function requestContext(_req: Request, res: Response, next: NextFunction) {
  const requestId = typeof res.locals.requestId === 'string' ? res.locals.requestId : randomUUID();
  store.run({ requestId }, next);
}

/** The id of the request being handled, or undefined outside one. */
export function currentRequestId(): string | undefined {
  return store.getStore()?.requestId;
}

/** The id assigned to this response (works even outside the async context). */
export function requestIdOf(res: Response): string | undefined {
  return typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined;
}
