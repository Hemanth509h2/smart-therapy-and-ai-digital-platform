import { auth } from '@/lib/firebase';
import { trackBusy } from '@/lib/buttonBusy';

/**
 * Base URL of the standalone backend API. Empty string means same-origin
 * (used when a rewrite/proxy puts the API on the same host).
 */
const API_URL = (process.env.NEXT_PUBLIC_API_URL || '').replace(/\/+$/, '');

/** Fired on window when the backend refuses an action because the therapist has no active plan. */
export const PLAN_REQUIRED_EVENT = 'staad:plan-required';

/** Asks a therapist without an active plan to choose one (the "Choose a plan"
 *  pop-up, TopUpHost), e.g. before opening the Add Client form. */
export function promptForPlan(message: string) {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(PLAN_REQUIRED_EVENT, { detail: message }));
}

/** Fired on window when the therapist reaches a plan limit (402
 *  PLAN_LIMIT_REACHED) that they can buy a top-up for (`canTopUp`). detail:
 *  { limit: 'clients' | 'sessions' | 'aiReports', message }. TopUpHost
 *  (components/billing/TopUpDialog.tsx) offers the top-up. */
export const PLAN_LIMIT_EVENT = 'staad:plan-limit';

/** Fired on window when the backend says the profile id a page sent isn't the
 *  signed-in user's (code PROFILE_MISMATCH) — the page is using a stale cached
 *  profile. AuthProvider reloads the profile in response. */
export const PROFILE_MISMATCH_EVENT = 'staad:profile-mismatch';

// The backend answers therapist actions with 402 + code PLAN_REQUIRED when
// there is no active plan, and 403 + PROFILE_MISMATCH when the page sent
// another profile's id. Announce them so the app can react, whichever page
// made the call. Reads a clone so the caller still gets the body.
function announce(res: Response) {
  if (typeof window === 'undefined') return;
  res
    .clone()
    .json()
    .then((body) => {
      if (body?.code === 'PLAN_REQUIRED') {
        window.dispatchEvent(new CustomEvent(PLAN_REQUIRED_EVENT, { detail: body.error }));
      } else if (body?.code === 'PLAN_LIMIT_REACHED' && body.canTopUp) {
        window.dispatchEvent(new CustomEvent(PLAN_LIMIT_EVENT, { detail: { limit: body.limit, message: body.error } }));
      } else if (body?.code === 'PROFILE_MISMATCH') {
        window.dispatchEvent(new CustomEvent(PROFILE_MISMATCH_EVENT));
      }
    })
    .catch(() => {});
}

/**
 * Drop-in replacement for `fetch` for calls to the backend's `/api/*`
 * routes. Prepends NEXT_PUBLIC_API_URL so the frontend and backend can run
 * on different origins.
 *
 * When a user is signed in, their Firebase ID token is attached as
 * `Authorization: Bearer <token>` so the backend can verify the caller.
 * Callers that already set their own Authorization header are left as-is,
 * and non-API URLs pass through untouched.
 *
 * A request started by a button click shows that button as loading until it
 * settles (see lib/buttonBusy.ts).
 */
export function apiFetch(input: RequestInfo | URL, init?: RequestInit) {
  return trackBusy(request(input, init));
}

async function request(input: RequestInfo | URL, init?: RequestInit) {
  if (typeof input === 'string' && input.startsWith('/')) {
    const headers = new Headers(init?.headers);
    // Pages can render from the cached session (AuthProvider) before Firebase
    // has restored the signed-in user; wait for it so the token is attached.
    await auth.authStateReady();
    const user = auth.currentUser;
    if (user && !headers.has('Authorization')) {
      // Tolerate token-refresh failures on flaky networks; the backend
      // decides whether a token is required.
      const token = await user.getIdToken().catch(() => null);
      if (token) headers.set('Authorization', `Bearer ${token}`);
    }
    const method = (init?.method || 'GET').toUpperCase();
    // Any write may change what a cached read returned — drop them all.
    if (method !== 'GET' && method !== 'HEAD') dropReadCaches();
    const res = await fetchWithRetry(`${API_URL}${input}`, { ...init, headers }, method);
    if (res.status === 402 || res.status === 403) announce(res);
    return res;
  }
  return fetch(input, init);
}

// ---- Retrying reads --------------------------------------------------------
// The backend sometimes answers 502/503/504 for a moment (on Cloudflare Workers
// the Free plan cuts requests off at its CPU limit). Cloudflare's own error page
// has no CORS headers, so the browser reports a CORS / network error instead.
// Reads (GET/HEAD) are safe to repeat, so retry them a few times, with short
// waits, before giving up. Writes are not retried: a cut-off write may already
// have been applied, and repeating it could, say, book a session twice.
const RETRY_DELAYS_MS = [400, 1000, 2000];
const RETRY_STATUSES = new Set([502, 503, 504]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchWithRetry(url: string, init: RequestInit, method: string): Promise<Response> {
  const canRetry = method === 'GET' || method === 'HEAD';
  for (let attempt = 0; ; attempt++) {
    const last = !canRetry || attempt >= RETRY_DELAYS_MS.length;
    try {
      const res = await fetch(url, init);
      if (last || !RETRY_STATUSES.has(res.status)) return res;
    } catch (e) {
      // AbortError: the caller cancelled. TypeError: network / CORS failure.
      if (last || init.signal?.aborted || (e as Error)?.name === 'AbortError') throw e;
    }
    await sleep(RETRY_DELAYS_MS[attempt]);
    if (init.signal?.aborted) throw new DOMException('The request was aborted.', 'AbortError');
  }
}

// ---- Cached GETs -----------------------------------------------------------
// Pages that load the same read-only data on every visit (plans, notes, admin
// lists…) use apiFetchCached so moving between pages doesn't re-request it.
// Entries are per signed-in user, expire after `ttlMs`, are shared by
// concurrent callers, and are cleared by any write made through apiFetch.
interface CachedResponse {
  at: number
  status: number
  statusText: string
  body: string
}
const apiCache = new Map<string, CachedResponse>()
const apiInflight = new Map<string, Promise<CachedResponse>>()

export async function apiFetchCached(url: string, ttlMs = 60_000): Promise<Response> {
  const key = `${auth.currentUser?.uid ?? 'anon'}:${url}`
  const hit = apiCache.get(key)
  let entry: CachedResponse
  if (hit && Date.now() - hit.at < ttlMs) {
    entry = hit
  } else {
    let job = apiInflight.get(key)
    if (!job) {
      job = (async () => {
        const res = await apiFetch(url)
        const out = { at: Date.now(), status: res.status, statusText: res.statusText, body: await res.text() }
        if (res.ok) apiCache.set(key, out) // never cache failures
        return out
      })().finally(() => apiInflight.delete(key))
      apiInflight.set(key, job)
    }
    entry = await job
  }
  return new Response(entry.body, { status: entry.status, statusText: entry.statusText })
}

// Other read caches (the admin pages' useAdminQuery) register here, so a write
// or the Refresh button drops them together with apiFetchCached's.
const cacheClearListeners = new Set<() => void>()

/** Run `fn` whenever cached reads are dropped. Returns an unsubscribe. */
export function onApiCacheClear(fn: () => void): () => void {
  cacheClearListeners.add(fn)
  return () => cacheClearListeners.delete(fn)
}

function dropReadCaches() {
  apiCache.clear()
  cacheClearListeners.forEach((fn) => fn())
}

/** Forget cached reads (e.g. on sign-out, or the sidebar's Refresh). */
export const clearApiCache = () => dropReadCaches()
