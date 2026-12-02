/**
 * Reads an env value on the server at request time, ignoring one pair of
 * matching quotes around it ("abc" -> abc). Hosting dashboards (Cloudflare
 * variables and secrets, Vercel env) keep quotes pasted from a .env file,
 * which would otherwise break the value. NEXT_PUBLIC_* values are cleaned at
 * build time in next.config.mjs; use this for server-only values.
 */
export function serverEnv(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const v = raw.trim();
  return v.length >= 2 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0] ? v.slice(1, -1) : v;
}
