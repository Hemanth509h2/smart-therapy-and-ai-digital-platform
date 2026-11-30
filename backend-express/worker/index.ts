// Cloudflare Workers entry: serves the Express app (src/app.ts) and runs the
// daily jobs. Local and Docker runs use src/server.ts; Vercel uses api/index.js.
//
// Every request and cron run gets its own scope (src/lib/core/runtime.ts):
// database clients made for it are closed when it is done, and work started
// with background() is allowed to finish after the response is sent.
import { httpServerHandler } from 'cloudflare:node';
import { createApp } from '../src/app';
import { disconnectRequestClients } from '../src/lib/core/db';
import { runInRequestScope, type RequestScope } from '../src/lib/core/runtime';

const PORT = 8080;
createApp().listen(PORT);
const http = httpServerHandler({ port: PORT });

// Cron schedule (wrangler.jsonc "triggers") → the job's route. Both routes
// check CRON_SECRET, as they did for Vercel cron.
const CRON_ROUTES: Record<string, string> = {
  '0 2 * * *': '/api/cleanup-transcripts',
  '30 2 * * *': '/api/cron/subscriptions',
};

function newScope(): RequestScope {
  return { values: new Map(), pending: [] };
}

// Waits for background work (which may start more of it), then closes the
// scope's database connections.
function closeScope(scope: RequestScope, ctx: ExecutionContext) {
  ctx.waitUntil(
    (async () => {
      for (let i = 0; i < scope.pending.length; i++) await scope.pending[i];
      await disconnectRequestClients(scope.values);
    })(),
  );
}

async function serve(request: Request, env: unknown, ctx: ExecutionContext): Promise<Response> {
  const scope = newScope();
  try {
    return await runInRequestScope(scope, () => http.fetch!(request as any, env, ctx));
  } finally {
    closeScope(scope, ctx);
  }
}

export default {
  async fetch(request: Request, env: unknown, ctx: ExecutionContext): Promise<Response> {
    // Express trusts one proxy hop for req.ip (rate limits, consent records).
    // Make that hop the visitor's address as Cloudflare saw it, never a value
    // the client sent.
    const headers = new Headers(request.headers);
    const ip = request.headers.get('cf-connecting-ip');
    if (ip) headers.set('x-forwarded-for', ip);
    else headers.delete('x-forwarded-for');
    return serve(new Request(request, { headers }), env, ctx);
  },

  async scheduled(controller: ScheduledController, env: unknown, ctx: ExecutionContext): Promise<void> {
    const path = CRON_ROUTES[controller.cron];
    if (!path) {
      console.error(`[cron] no job for schedule "${controller.cron}"`);
      return;
    }
    const res = await serve(
      new Request(`https://cron.internal${path}`, {
        headers: { authorization: `Bearer ${process.env.CRON_SECRET ?? ''}` },
      }),
      env,
      ctx,
    );
    const body = await res.text();
    console.log(`[cron] ${path} → ${res.status} ${body.slice(0, 500)}`);
    // A thrown error marks the run as failed in the Cloudflare dashboard.
    if (!res.ok) throw new Error(`${path} failed with ${res.status}`);
  },
};
