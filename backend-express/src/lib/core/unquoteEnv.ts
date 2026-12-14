// Strips one pair of matching quotes from every env value: "abc" or 'abc' -> abc.
//
// A .env file drops these quotes itself, but hosting dashboards (Cloudflare
// variables and secrets, Vercel env) keep them, so a value pasted from .env as
// "wss://..." would reach the code with the quotes and break (invalid URLs,
// wrong database URLs, rejected keys). Imported first by src/app.ts, before
// any module reads process.env.
for (const [key, value] of Object.entries(process.env)) {
  if (typeof value !== 'string') continue;
  const v = value.trim();
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0]) {
    process.env[key] = v.slice(1, -1);
  }
}

export {};
