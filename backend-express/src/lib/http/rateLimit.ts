import { createHash } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { appDb } from '@/lib/core/db';
import { redisKey, redisPipeline } from '@/lib/core/redis';
import { safeErrorSummary } from '@/lib/http/apiError';

/**
 * Fixed-window rate limiting, shared across server instances.
 *
 * Route limits (rejectIfLimited / limitByIp) count in Upstash Redis when it
 * is configured (lib/core/redis.ts), else in the app database's
 * RateLimitBucket table, so every server instance sees the same total. When
 * Redis can't answer, the count falls back to the database. Each hit is one atomic INSERT ... ON CONFLICT DO UPDATE. The key is
 * stored only as a SHA-256 hash, so the table holds no uids or IP addresses.
 * Old buckets are deleted by the daily cleanup job.
 *
 * An in-memory count per instance runs alongside: it answers at once when
 * this instance alone is already over the limit, and it is the fallback when
 * the database is slow or unreachable. A database error never blocks a
 * request on its own (the limit then holds per instance only).
 *
 * `hit()` is the in-memory counter on its own, used where a per-instance
 * count is enough (e.g. throttling admin alert emails).
 *
 * Keys are the signed-in uid when the route has one, otherwise the client IP.
 * `req.ip` honours `trust proxy` (set in app.ts): on Vercel and behind Caddy
 * that is the address the proxy saw, not a header the client made up.
 */

interface Window {
  start: number;
  count: number;
}

const buckets = new Map<string, Map<string, Window>>();
let lastSweep = Date.now();

export interface LimitOptions {
  /** Bucket name, e.g. 'support'. Each name counts separately. */
  name: string;
  /** Requests allowed per window. */
  limit: number;
  /** Window length in milliseconds. */
  windowMs: number;
}

export interface LimitResult {
  limited: boolean;
  retryAfterSeconds: number;
}

/** Counts one hit for `key` in this instance's memory and says whether it is over the limit. */
export function hit(opts: LimitOptions, key: string, now = Date.now()): LimitResult {
  sweep(now);
  let bucket = buckets.get(opts.name);
  if (!bucket) buckets.set(opts.name, (bucket = new Map()));
  const w = bucket.get(key);
  if (!w || now - w.start >= opts.windowMs) {
    bucket.set(key, { start: now, count: 1 });
    return { limited: opts.limit < 1, retryAfterSeconds: Math.ceil(opts.windowMs / 1000) };
  }
  w.count++;
  return {
    limited: w.count > opts.limit,
    retryAfterSeconds: Math.max(1, Math.ceil((w.start + opts.windowMs - now) / 1000)),
  };
}

// Drop expired windows now and then so the maps don't grow without bound.
function sweep(now: number) {
  if (now - lastSweep < 60_000) return;
  lastSweep = now;
  for (const bucket of buckets.values()) {
    for (const [key, w] of bucket) {
      // The longest window we use is a day.
      if (now - w.start > 24 * 60 * 60 * 1000) bucket.delete(key);
    }
  }
}

export function clientIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

// A slow database must not hold the request up for long.
const DB_TIMEOUT_MS = 1500;
let lastDbErrorLog = 0;

function hashKey(key: string) {
  return createHash('sha256').update(key).digest('hex');
}

/** One atomic increment of the shared bucket; returns the new count. */
async function incrementShared(opts: LimitOptions, key: string, windowStart: Date): Promise<number> {
  const rows = await appDb.$queryRaw<{ count: number }[]>`
    INSERT INTO "RateLimitBucket" ("name", "key", "windowStart", "count")
    VALUES (${opts.name}, ${hashKey(key)}, ${windowStart}, 1)
    ON CONFLICT ("name", "key", "windowStart")
    DO UPDATE SET "count" = "RateLimitBucket"."count" + 1
    RETURNING "count"`;
  return Number(rows[0]?.count ?? 1);
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('rate limit store timed out')), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

// Production logs must not include raw database messages, which can contain
// query data. Keep only a safe category / provider error code for diagnosis.
function sharedStoreFailureReason(err: unknown): string {
  const e = (err ?? {}) as { message?: unknown; code?: unknown; meta?: { code?: unknown } };
  if (e.message === 'rate limit store timed out') return 'timeout after 1500ms';
  const code = e.meta?.code ?? e.code;
  if (typeof code === 'string' || typeof code === 'number') return `database error code ${code}`;
  return err instanceof Error ? err.name : 'unknown error';
}

/**
 * Counts one hit across all instances: in Redis, else in the database, else
 * (neither answering in time) in this instance's memory only.
 */
export async function hitShared(opts: LimitOptions, key: string, now = Date.now()): Promise<LimitResult> {
  const local = hit(opts, key, now);
  // This instance alone is already over: the shared total is at least as high.
  if (local.limited) return local;

  const windowStartMs = Math.floor(now / opts.windowMs) * opts.windowMs;
  const retryAfterSeconds = Math.max(1, Math.ceil((windowStartMs + opts.windowMs - now) / 1000));

  // Redis first: one INCR per hit instead of a database write. The key is
  // per window, so its lifetime only has to outlast the window.
  const rk = redisKey('rl', opts.name, key, windowStartMs);
  const r = await redisPipeline([['INCR', rk], ['PEXPIRE', rk, opts.windowMs + 60_000]]);
  if (r && typeof r[0] === 'number') {
    return { limited: r[0] > opts.limit, retryAfterSeconds };
  }

  try {
    const count = await withTimeout(incrementShared(opts, key, new Date(windowStartMs)), DB_TIMEOUT_MS);
    return { limited: count > opts.limit, retryAfterSeconds };
  } catch (e) {
    if (now - lastDbErrorLog > 60_000) {
      lastDbErrorLog = now;
      console.warn('[rate-limit] shared store unavailable; using per-instance limits', {
        reason: sharedStoreFailureReason(e),
      });
    }
    return local;
  }
}

const TOO_MANY = 'Too many requests. Please wait a little and try again.';

/** Sends the 429 response; resolves true if it did. */
export async function rejectIfLimited(res: Response, opts: LimitOptions, key: string, message = TOO_MANY): Promise<boolean> {
  const r = await hitShared(opts, key);
  if (!r.limited) return false;
  res.set('Retry-After', String(r.retryAfterSeconds));
  res.status(429).json({ error: message, code: 'RATE_LIMITED', retryAfter: r.retryAfterSeconds });
  return true;
}

/** Express middleware limiting by client IP, for routes without a signed-in user. */
export function limitByIp(opts: LimitOptions, message?: string) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (await rejectIfLimited(res, opts, clientIp(req), message)) return;
    } catch (e) {
      // Never fail a request because the limiter broke.
      console.error('[rate-limit] limiter error:', safeErrorSummary(e));
    }
    next();
  };
}

/**
 * Baseline for the whole API, per client IP, counted in this instance's
 * memory only (no database write per request). Generous enough for a clinic
 * of therapists behind one office address; it stops floods and scrapers.
 * Routes keep their own tighter limits on top.
 */
const API_PER_IP = { name: 'api-ip', limit: 600, windowMs: 60_000 };
// Callers that authenticate with their own secret and come from fixed
// addresses: the payment provider's webhook and the scheduled jobs.
const IP_BASELINE_EXEMPT = ['/payments/cashfree/webhook', '/cron/', '/cleanup-transcripts'];

export function ipBaseline(req: Request, res: Response, next: NextFunction) {
  if (req.method === 'OPTIONS' || IP_BASELINE_EXEMPT.some((p) => req.path.startsWith(p))) return next();
  const r = hit(API_PER_IP, clientIp(req));
  if (!r.limited) return next();
  res.set('Retry-After', String(r.retryAfterSeconds));
  res.status(429).json({ error: TOO_MANY, code: 'RATE_LIMITED', retryAfter: r.retryAfterSeconds });
}
