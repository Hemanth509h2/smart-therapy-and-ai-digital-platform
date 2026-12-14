// Calls the STAAD backend's /api/automation/email/* endpoints (x-api-key auth).
import type { Env } from '../env';

export class BackendError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'BackendError';
  }
}

/** GET/POST an automation endpoint. Resolves with the parsed JSON and status
 *  for 2xx and 4xx; throws for 5xx, 429 and network errors, which a step retries. */
export async function backend<T = any>(
  env: Env,
  path: string,
  init: { method?: 'GET' | 'POST'; query?: Record<string, string | undefined> } = {},
): Promise<{ status: number; body: T }> {
  const url = new URL(`/api/automation/${path}`, env.BACKEND_URL);
  for (const [k, v] of Object.entries(init.query ?? {})) if (v !== undefined && v !== '') url.searchParams.set(k, v);
  const req = new Request(url, {
    method: init.method ?? 'GET',
    headers: { 'x-api-key': env.AUTOMATION_API_KEY, accept: 'application/json' },
  });
  const res = env.BACKEND ? await env.BACKEND.fetch(req) : await fetch(req);
  const text = await res.text();
  // 429 (the backend's shared /automation limit) is retried too.
  if (res.status >= 500 || res.status === 429) throw new BackendError(res.status, `backend ${path.split('?')[0]} answered ${res.status}`);
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    throw new BackendError(res.status, `backend ${path} sent non-JSON (status ${res.status})`);
  }
  return { status: res.status, body };
}
