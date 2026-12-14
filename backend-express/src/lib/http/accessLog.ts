import type { NextFunction, Request, Response } from 'express';
import { prisma } from '@/lib/core/db';
import { background } from '@/lib/core/runtime';
import { safeErrorSummary } from '@/lib/http/apiError';

// Security access log (DPDP Rules 2025, rule 6): who called which API route,
// on which resource, when, from where, and with what result, kept for a year
// so unauthorised access can be detected and investigated. Never stores
// request or response bodies. Rows land in the AccessLog table (HIPAA
// database) and are deleted after ACCESS_LOG_DAYS by the daily retention job.

/** Kept a year and a month, then deleted (see cleanup-transcripts.ts). */
export const ACCESS_LOG_DAYS = 395;

const AUTH_UID = Symbol('staad.accessLog.uid');
// The same call repeated within this window (e.g. the lobby polling every few
// seconds) is stored once. Per server instance.
const COLLAPSE_MS = 10 * 60_000;
const MAX_REMEMBERED = 5_000;
const recent = new Map<string, number>();

/** Called by requireAuth once the caller's identity is verified. */
export function markAuthenticated(req: Request, uid: string) {
  (req as unknown as Record<symbol, string>)[AUTH_UID] = uid;
}

function authenticatedUid(req: Request): string | undefined {
  return (req as unknown as Record<symbol, string | undefined>)[AUTH_UID];
}

function clip(value: string | undefined, max: number) {
  return value ? value.slice(0, max) : null;
}

// How long a response may wait for its access-log row. The write normally
// takes a few milliseconds; if the database is slow the response goes out
// anyway and the write carries on in the background (best effort).
const WRITE_WAIT_MS = 1500;

// Writes still running (after a WRITE_WAIT_MS timeout), so a graceful
// shutdown can wait for them (see flushAccessLog).
const inFlight = new Set<Promise<void>>();

/** The row to write for a finished request, or null when none is due. */
function recordFor(req: Request, res: Response) {
  const uid = authenticatedUid(req);
  if (!uid) return null;

  // The route template, not the raw URL, so ids and query strings (which can
  // carry tokens) stay out of the route column.
  const route = `${req.baseUrl}${typeof req.route?.path === 'string' ? req.route.path : ''}` || 'unmatched';
  // A `token` param is a secret (invite links), not a resource id: don't keep it.
  const firstParam = Object.entries(req.params ?? {}).find(([name]) => name !== 'token')?.[1];
  const resourceId = typeof firstParam === 'string' ? firstParam.slice(0, 200) : null;
  const status = res.statusCode;

  const now = Date.now();
  const key = `${uid}|${req.method}|${route}|${resourceId ?? ''}|${status}`;
  const last = recent.get(key);
  if (last !== undefined && now - last < COLLAPSE_MS) return null;
  recent.set(key, now);
  if (recent.size > MAX_REMEMBERED) {
    for (const [k, at] of recent) if (now - at >= COLLAPSE_MS) recent.delete(k);
    if (recent.size > MAX_REMEMBERED) recent.clear();
  }

  return {
    uid: uid.slice(0, 128),
    method: req.method,
    route: route.slice(0, 200),
    resourceId,
    status,
    ip: clip(req.ip, 64),
    userAgent: clip(req.get('user-agent'), 300),
  };
}

function write(data: NonNullable<ReturnType<typeof recordFor>>): Promise<void> {
  const p: Promise<void> = prisma.accessLog
    .create({ data })
    .then(() => undefined)
    .catch((e) => console.error('[access-log] could not record:', safeErrorSummary(e)))
    .finally(() => inFlight.delete(p));
  inFlight.add(p);
  // On Workers, keeps a write that outlives WRITE_WAIT_MS alive after the
  // response (waitUntil). A no-op on Node, where flushAccessLog covers shutdown.
  background(p);
  return p;
}

/**
 * Express middleware: records authenticated API calls.
 *
 * On Vercel the row is written BEFORE the response is ended: res.end is held
 * until the insert finishes (at most WRITE_WAIT_MS). On Vercel a function may be frozen
 * as soon as its response is sent, so a write started after the response
 * (on 'finish') can be lost, and this log is a compliance record. The cost is
 * one small insert of latency on calls that aren't collapsed as repeats.
 * Response headers and body are unchanged; only the moment the response is
 * completed moves.
 */
export function accessLog(req: Request, res: Response, next: NextFunction) {
  const end = res.end;
  let state: 'open' | 'pending' | 'ended' = 'open';
  (res as any).end = function patchedEnd(this: Response, ...args: unknown[]) {
    if (state === 'ended') return (end as Function).apply(this, args);
    if (state === 'pending') {
      // A second end() while the first waits for its log row: the first one
      // wins, as it would have without this middleware.
      console.warn('[access-log] response ended twice; ignoring the second end()');
      return this;
    }
    const data = recordFor(req, res);
    if (!data) {
      state = 'ended';
      return (end as Function).apply(this, args);
    }
    // Only Vercel can freeze the function once the response is sent. On
    // Workers write() keeps the insert alive (waitUntil) and on Node it simply
    // runs on (flushAccessLog covers shutdown), so the response isn't held
    // for a database round trip there.
    if (!process.env.VERCEL) {
      void write(data);
      state = 'ended';
      return (end as Function).apply(this, args);
    }
    state = 'pending';
    let timer: ReturnType<typeof setTimeout> | undefined;
    void Promise.race([write(data), new Promise<void>((resolve) => { timer = setTimeout(resolve, WRITE_WAIT_MS); })])
      .finally(() => {
        if (timer) clearTimeout(timer);
        state = 'ended';
        (end as Function).apply(this, args);
      });
    return this;
  };
  next();
}

/** Waits (up to `timeoutMs`) for access-log writes still running. For shutdown. */
export async function flushAccessLog(timeoutMs = 3000) {
  if (!inFlight.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(Array.from(inFlight)),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  if (timer) clearTimeout(timer);
}
