// staad-mail-automation: the email twin of ../automation (WhatsApp). Same
// schedules and triggers, but every message goes out as an email, sent by the
// backend (SMTP, templates and the Admin > Mail senders live there).
//
//   01 daily schedule email   DailyScheduleWorkflow   cron tick at 01:30 UTC (07:00 India time)
//   02 session reminder email RemindersWorkflow       every 15 minutes
//   mail queue                POST /api/automation/email/mail-queue on the same tick
//
// HTTP routes:
//   GET  /                         {"status":"ok"}
//   POST /run/daily-schedule       run 01 now   } header x-staad-webhook-secret,
//   POST /run/reminders            run 02 now   } for testing
import type { Env } from './env';
import { isAlreadyExists, json, safeEqual } from './lib/util';
import { backend } from './lib/backend';

export { DailyScheduleWorkflow } from './workflows/daily-schedule';
export { RemindersWorkflow } from './workflows/reminders';

function hasSecret(request: Request, env: Env): boolean {
  return safeEqual(request.headers.get('x-staad-webhook-secret'), env.WEBHOOK_SECRET);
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
  // The same tick also sends queued emails that are due (retries after an SMTP
  // failure; lib/email/queue.ts in the backend). A plain call, not a
  // workflow: the queue itself keeps the retry state.
  jobs.push(backend(env, 'email/mail-queue', { method: 'POST' }).then(({ status, body }) => {
    if (status >= 400) console.error(`[cron] mail queue drain answered ${status}`);
    else if (body?.sent || body?.failed) console.log(`[cron] mail queue: ${body.sent} sent, ${body.retrying} to retry, ${body.failed} failed`);
  }));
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
      case 'POST /run/daily-schedule':
        return hasSecret(request, env) ? runNow(env, env.DAILY_SCHEDULE) : json({ error: 'Forbidden' }, 403);
      case 'POST /run/reminders':
        return hasSecret(request, env) ? runNow(env, env.REMINDERS) : json({ error: 'Forbidden' }, 403);
      default:
        return json({ error: 'Not found' }, 404);
    }
  },
} satisfies ExportedHandler<Env>;
