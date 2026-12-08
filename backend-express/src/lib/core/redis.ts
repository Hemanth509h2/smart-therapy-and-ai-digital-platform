import { createHash } from 'crypto';
import { background } from '@/lib/core/runtime';

/**
 * Shared cache and counters in Upstash Redis, over its REST API (plain HTTPS,
 * so it works the same on Cloudflare Workers, Vercel and the Node server).
 *
 * Redis holds only throwaway helper data: rate-limit counters and short-lived
 * "this check passed" flags. Nothing in it is a source of truth, so every
 * caller has a fallback (memory, then Postgres/Firestore) and treats `null`
 * from here as "Redis can't help right now".
 *
 * - Off when UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are unset.
 * - Each call gives up after TIMEOUT_MS.
 * - After a failure Redis is skipped for BREAKER_MS (circuit breaker), so an
 *   outage costs one slow request per instance, not one per request.
 * - Key names never contain uids or session ids: callers pass the raw parts
 *   and redisKey() hashes them.
 */

// The first call of a fresh instance also sets up TLS (~0.5s seen), so this
// can't be much tighter without tripping the breaker on every cold start.
const TIMEOUT_MS = 1000;
const BREAKER_MS = 30_000;

let openUntil = 0;
let lastErrorLog = 0;

type Command = (string | number)[];

function config(): { url: string; token: string } | null {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim().replace(/\/+$/, '');
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  return url && token ? { url, token } : null;
}

export function redisConfigured(): boolean {
  return config() !== null;
}

function prefix(): string {
  const p = process.env.REDIS_KEY_PREFIX?.trim();
  if (p) return p;
  return process.env.NODE_ENV === 'production' ? 'prod' : 'dev';
}

/** `<prefix>:<kind>:<sha256 of the parts>`. Holds no identifiers in the clear. */
export function redisKey(kind: string, ...parts: (string | number)[]): string {
  const digest = createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 40);
  return `${prefix()}:${kind}:${digest}`;
}

function fail(reason: string) {
  openUntil = Date.now() + BREAKER_MS;
  const now = Date.now();
  if (now - lastErrorLog > 60_000) {
    lastErrorLog = now;
    // Never log the token or the response body.
    console.warn(`[redis] unavailable (${reason}); skipping it for ${BREAKER_MS / 1000}s`);
  }
}

/**
 * Runs the commands in one round trip. Returns each command's result, or null
 * when Redis is off, the breaker is open, or anything at all went wrong.
 */
export async function redisPipeline(commands: Command[]): Promise<unknown[] | null> {
  const cfg = config();
  if (!cfg || commands.length === 0) return null;
  if (Date.now() < openUntil) return null;

  try {
    const res = await fetch(`${cfg.url}/pipeline`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      fail(`HTTP ${res.status}`);
      return null;
    }
    const body = (await res.json()) as unknown;
    if (!Array.isArray(body) || body.length !== commands.length) {
      fail('unexpected response');
      return null;
    }
    // A pipeline answers 200 even when one command failed.
    const results: unknown[] = [];
    for (const item of body as { result?: unknown; error?: unknown }[]) {
      if (!item || typeof item !== 'object' || item.error !== undefined) {
        fail('command error');
        return null;
      }
      results.push(item.result ?? null);
    }
    return results;
  } catch (e: any) {
    fail(e?.name === 'TimeoutError' || e?.name === 'AbortError' ? `timeout after ${TIMEOUT_MS}ms` : e?.name || 'network error');
    return null;
  }
}

/** The stored string, null when absent. `undefined` means Redis couldn't answer. */
export async function redisGet(key: string): Promise<string | null | undefined> {
  const r = await redisPipeline([['GET', key]]);
  if (!r) return undefined;
  return typeof r[0] === 'string' ? r[0] : null;
}

/** Stores `value` for `ttlMs`, after the response (adds no latency). */
export function redisSetLater(key: string, value: string, ttlMs: number): void {
  if (!redisConfigured()) return;
  background(redisPipeline([['SET', key, value, 'PX', Math.max(1, Math.round(ttlMs))]]));
}

/** Deletes keys and waits for it. False when Redis couldn't be reached. */
export async function redisDel(...keys: string[]): Promise<boolean> {
  if (!keys.length || !redisConfigured()) return true;
  return (await redisPipeline([['DEL', ...keys]])) !== null;
}

/**
 * SET key NX with a lifetime: true when this call created the key (first one
 * in the period), false when it already existed, null when Redis can't answer.
 */
export async function redisClaim(key: string, ttlMs: number): Promise<boolean | null> {
  const r = await redisPipeline([['SET', key, '1', 'NX', 'PX', Math.max(1, Math.round(ttlMs))]]);
  if (!r) return null;
  return r[0] === 'OK';
}

/** For tests: forget a tripped breaker. */
export function resetRedisBreaker(): void {
  openUntil = 0;
}
