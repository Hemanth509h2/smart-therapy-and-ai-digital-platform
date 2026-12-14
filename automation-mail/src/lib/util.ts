const enc = new TextEncoder();

/** Constant-time string comparison (lengths may differ). */
export function safeEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const x = enc.encode(a);
  const y = enc.encode(b);
  if (x.byteLength !== y.byteLength) {
    crypto.subtle.timingSafeEqual(x, x); // same work either way
    return false;
  }
  return crypto.subtle.timingSafeEqual(x, y);
}

/** True when Workflow.create() refused because the instance id is taken. */
export function isAlreadyExists(err: unknown): boolean {
  return err instanceof Error && /already_exists/i.test(err.message);
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
