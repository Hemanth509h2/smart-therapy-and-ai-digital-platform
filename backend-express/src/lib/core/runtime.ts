import { AsyncLocalStorage } from 'node:async_hooks';

// Where the backend is running, and per-request state for Cloudflare Workers.
//
// On Node (Docker, Vercel, local dev) one process serves many requests, so
// database clients are created once and shared. On Cloudflare Workers a socket
// opened while handling one request can't be used by another, so worker.ts
// runs every request inside runInRequestScope(): the database clients (see
// db.ts) are created for that request and closed after it, and work started
// with background() is kept alive until it finishes.

/** True when running on Cloudflare Workers. */
export function isWorkers(): boolean {
  return typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
}

const emulatorRefusals = new Set<string>();

/**
 * A Firebase emulator address from the environment, or undefined. Production
 * (NODE_ENV=production, Vercel or Workers) never uses one: talking to an
 * emulator means accepting unsigned sign-in tokens, so a stray variable would
 * let anyone sign in as anyone. Same rule as AUTH_DISABLED (apiAuth.ts).
 */
export function emulatorHostFor(name: 'FIREBASE_AUTH_EMULATOR_HOST' | 'FIRESTORE_EMULATOR_HOST'): string | undefined {
  const host = process.env[name];
  if (!host) return undefined;
  if (process.env.NODE_ENV === 'production' || process.env.VERCEL || isWorkers()) {
    if (!emulatorRefusals.has(name)) {
      emulatorRefusals.add(name);
      console.error(`[firebase] ${name} is ignored in production. Remove it from the environment.`);
    }
    return undefined;
  }
  return host;
}

export interface RequestScope {
  /** Lazily created per-request values (the Prisma clients). */
  values: Map<string, unknown>;
  /** Work that must finish even after the response is sent. */
  pending: Promise<unknown>[];
}

const storage = new AsyncLocalStorage<RequestScope>();

/** The current request's scope on Workers; undefined on Node. */
export function requestScope(): RequestScope | undefined {
  return storage.getStore();
}

/** Runs fn with a fresh request scope (worker.ts calls this for every request and cron run). */
export function runInRequestScope<T>(scope: RequestScope, fn: () => T): T {
  return storage.run(scope, fn);
}

/**
 * Lets a promise finish after the response is sent. On Workers it is handed to
 * the request's waitUntil (through worker.ts); on Node it simply runs on.
 * Never rejects.
 */
export function background(promise: Promise<unknown>): void {
  const settled = promise.catch(() => {});
  requestScope()?.pending.push(settled);
}
