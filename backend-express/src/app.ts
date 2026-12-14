// First: strip quotes pasted into env values before anything reads them.
import '@/lib/core/unquoteEnv';
import express, { type NextFunction, type Request, type Response } from 'express';
import { cors } from '@/middleware/cors';
import { apiRouter } from '@/routes';
import { errorResponse } from '@/lib/http/apiError';
import { logPath, send } from '@/lib/http/reply';
import { accessLog } from '@/lib/http/accessLog';
import { assignRequestId, requestContext, requestIdOf } from '@/lib/http/requestId';
import { ipBaseline } from '@/lib/http/rateLimit';
import { isWorkers } from '@/lib/core/runtime';

/**
 * Which proxies to believe for X-Forwarded-For / -Proto (req.ip, req.protocol),
 * from TRUST_PROXY:
 *   unset      on Vercel (VERCEL is set) one hop, Vercel's edge; elsewhere none
 *   false / 0  none: req.ip is the TCP peer
 *   true / 1   one hop (2, 3 … for that many proxies in a row)
 *   other      passed to Express as-is: comma-separated addresses, subnets or
 *              the presets loopback, linklocal, uniquelocal (e.g. "uniquelocal"
 *              for Caddy on the Docker network).
 * Trusting a proxy that isn't always there lets a client that reaches the
 * backend directly (Docker publishes port 4000) choose its own req.ip, which
 * rate limits and the access log are keyed on, so the default is off.
 */
export function trustProxySetting(env = process.env): boolean | number | string {
  const raw = env.TRUST_PROXY?.trim();
  // Cloudflare Workers: worker/index.ts always replaces X-Forwarded-For with
  // cf-connecting-ip, so one trusted hop is the visitor's real address.
  // Without this every visitor shares one req.ip, and the per-IP limits
  // become one global bucket.
  if (!raw) return env.VERCEL || isWorkers() ? 1 : false;
  const lower = raw.toLowerCase();
  if (lower === 'false' || lower === 'off' || lower === 'no') return false;
  if (lower === 'true' || lower === 'on' || lower === 'yes') return 1;
  if (/^\d+$/.test(raw)) return Number(raw) || false;
  return raw;
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  // No ETags: responses are no-store, so hashing every body for one only
  // costs CPU (per-request CPU is what the Workers plan limits).
  app.set('etag', false);
  // See trustProxySetting: off unless configured (or on Vercel), so a client
  // reaching the backend directly can't pick req.ip with X-Forwarded-For.
  app.set('trust proxy', trustProxySetting());

  // X-Request-Id on every response; logs inside the request carry the same id.
  app.use(assignRequestId);

  // Security headers on every response. The API only returns JSON, so the
  // content policy allows nothing to load and nothing to frame it. No
  // Cross-Origin-Resource-Policy: the website on another origin reads these
  // responses through CORS.
  app.use((_req, res, next) => {
    res.set({
      'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
      // Responses carry account and patient data: never store them in a
      // browser or proxy cache. A route that is safe to cache (GET /banner)
      // sets its own Cache-Control, which replaces this one.
      'Cache-Control': 'no-store',
    });
    next();
  });

  // Request logging: one line per HTTP request, written when the response
  // finishes. Logs the path only (see logPath).
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      if (req.originalUrl.startsWith('/favicon')) return;
      console.log(`[api] ${req.method} ${logPath(req)} → ${res.statusCode} (${Date.now() - start}ms) rid=${requestIdOf(res)}`);
    });
    next();
  });

  app.use('/api', cors);
  // Per-IP request cap for the whole API, before any body is read (see ipBaseline).
  app.use('/api', ipBaseline);

  // The Cashfree webhook verifies its signature over the exact raw body, so it
  // gets the body as text. body-parser skips a body that was already read, so
  // the JSON parser below leaves it alone.
  app.use('/api/payments/cashfree/webhook', express.text({ type: '*/*', limit: '1mb' }));
  // No route needs more than a few hundred KB (the largest are a session
  // report and a support message); a small cap keeps oversized bodies from
  // tying up the server. Larger bodies get a 413.
  app.use(express.json({ limit: '1mb' }));
  // Routes destructure req.body; a request without a JSON body gets {}.
  app.use((req, _res, next) => {
    req.body ??= {};
    next();
  });
  // From here on, currentRequestId() works (after the body parsers, which
  // resume the chain from stream events and would lose the context).
  app.use(requestContext);

  // Backend only serves /api/*; give the root URL a friendly status response.
  app.get('/', (_req, res) => {
    res.json({ name: 'staad-backend', status: 'ok', api: '/api' });
  });

  // Security access log for authenticated calls (see lib/http/accessLog.ts).
  app.use('/api', accessLog);
  app.use('/api', apiRouter);

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Errors thrown outside a route's own try/catch, and malformed JSON bodies
  // (body-parser throws a SyntaxError, which errorResponse maps to 400).
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    send(res, errorResponse(err, 'express', undefined, requestIdOf(res)));
  });

  return app;
}
