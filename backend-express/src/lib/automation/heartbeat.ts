import { appDb } from '@/lib/core/db'

// The email automation runs on Cloudflare Workflows (the staad-mail-automation
// Worker in ../automation-mail). Its cron fires every 15 minutes and, each
// time, calls POST /api/automation/email/mail-queue here. Each of those calls
// is recorded as a CronRun under this job, so the admin System health page can
// show when the backend last heard from the Worker, and its recent runs.
// Old rows are removed by the daily cleanup (CRON_RUN_DAYS in
// routes/cleanup-transcripts.ts).
export const MAIL_AUTOMATION_JOB = 'mail-automation'

/** The Worker's cron interval, in minutes (automation-mail/wrangler.jsonc). */
export const MAIL_AUTOMATION_EVERY_MIN = 15

/** Records one tick from the mail automation Worker. Never throws. */
export async function recordMailAutomationTick(startedAt: Date, ok: boolean, detail: unknown): Promise<void> {
  await appDb.cronRun
    .create({
      data: { job: MAIL_AUTOMATION_JOB, ok, detail: detail as object, startedAt, finishedAt: new Date() },
    })
    .catch((e) => console.error('[automation] could not record the mail automation tick:', e?.message))
}

/** The latest tick from the mail automation Worker, or null if none is recorded. */
export function lastMailAutomationTick() {
  return appDb.cronRun.findFirst({ where: { job: MAIL_AUTOMATION_JOB }, orderBy: { startedAt: 'desc' } })
}
