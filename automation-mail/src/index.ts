// staad-mail-automation: the email twin of ../automation (WhatsApp). Same
// schedules and triggers, but every message goes out as an email, sent by the
// backend (SMTP, templates and the Admin > Mail senders live there).
//
//   01 daily schedule email   DailyScheduleWorkflow   cron tick at 01:30 UTC (07:00 India time)
//   02 session reminder email RemindersWorkflow       every 15 minutes
//   03 session link email     SessionLinkWorkflow     POST /send-session-link {"sessionId"}
//
// HTTP routes:
//   GET  /                         {"status":"ok"}
//   POST /send-session-link        header x-staad-webhook-secret
//   POST /run/daily-schedule       run 01 now   } header x-staad-webhook-secret,
//   POST /run/reminders            run 02 now   } for testing
import type { Env } from './env';
import { isAlreadyExists, json, safeEqual } from './lib/util';

export { DailyScheduleWorkflow } from './workflows/daily-schedule';
export { RemindersWorkflow } from './workflows/reminders';
export { SessionLinkWorkflow } from './workflows/session-link';

function hasSecret(request: Request, env: Env): boolean {
  return safeEqual(request.headers.get('x-staad-webhook-secret'), env.WEBHOOK_SECRET);
}

async function sendSessionLink(request: Request, env: Env): Promise<Response> {
  if (!hasSecret(request, env)) return json({ error: 'Forbidden' }, 403);
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Send JSON: {"sessionId": "..."}' }, 400);
  }
  const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
  if (!sessionId || sessionId.length > 200) return json({ error: 'Give the sessionId.' }, 400);
  const instance = await env.SESSION_LINK.create({ params: { sessionId } });
  return json({ ok: true, id: instance.id }, 202);
}

async function runNow(env: Env, workflow: Workflow): Promise<Response> {
  const instance = await workflow.create();
  return json({ ok: true, id: instance.id }, 202);
}

/** Starts a workflow once per id: a repeated cron event starts nothing new. */
async function startOnce(workflow: Workflow, id: string) {
  try {
    await workflow.create({ id });
  } catch (err) {
    if (!isAlreadyExists(err)) throw err;
  }
}

// One cron (wrangler.jsonc "triggers"), every 15 minutes, starts both: the
// reminders every time, the daily schedule on the 01:30 UTC tick. One trigger
// instead of two keeps within the account's cron trigger limit.
async function startScheduled(controller: ScheduledController, env: Env) {
  const at = new Date(controller.scheduledTime);
  const minute = at.toISOString().slice(0, 16).replace(/[^0-9]/g, ''); // YYYYMMDDHHMM
  const jobs = [startOnce(env.REMINDERS, `reminders-${minute}`)];
  if (at.getUTCHours() === 1 && at.getUTCMinutes() === 30) jobs.push(startOnce(env.DAILY_SCHEDULE, `daily-${minute.slice(0, 8)}`));
  const results = await Promise.allSettled(jobs);
  for (const r of results) if (r.status === 'rejected') console.error(`[cron] could not start a workflow: ${r.reason}`);
}

export default {
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(startScheduled(controller, env));
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname.replace(/\/+$/, '') || '/'}`;
    switch (route) {
      case 'GET /':
        return json({ status: 'ok' });
      case 'POST /send-session-link':
        return sendSessionLink(request, env);
      case 'POST /run/daily-schedule':
        return hasSecret(request, env) ? runNow(env, env.DAILY_SCHEDULE) : json({ error: 'Forbidden' }, 403);
      case 'POST /run/reminders':
        return hasSecret(request, env) ? runNow(env, env.REMINDERS) : json({ error: 'Forbidden' }, 403);
      default:
        return json({ error: 'Not found' }, 404);
    }
  },
} satisfies ExportedHandler<Env>;
