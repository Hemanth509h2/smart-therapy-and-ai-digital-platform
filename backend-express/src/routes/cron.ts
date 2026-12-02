import { Router, type Request } from 'express';
import { mailConfigured, sendMail } from '@/lib/core/mail';
import { prisma, appDb } from '@/lib/core/db';
import { audit } from '@/lib/admin/audit';
import { FREE_TIER_ACCESS, daysUntil, resolveCurrent } from '@/lib/billing/subscriptions';
import { usersById } from '@/lib/core/links';
import { handle, queryParams } from '@/lib/http/reply';
import { logError, safeErrorSummary } from '@/lib/http/apiError';
import { escapeHtml, safeHref } from '@/lib/http/html';
import { hasCronSecret } from '@/lib/http/secrets';
import { alertAdmins, isEmailAddress, sendServiceEmail } from '@/lib/email/notify';
import { planEndedEmail } from '@/lib/email/templates';
import { jobFailedAlert, plansEndedSummaryAlert } from '@/lib/email/alerts';

export const router = Router();

// ---- /api/cron/subscriptions ---------------------------------------------------

// Reminder windows, in days before a term ends. A term gets the reminder for
// the tightest window it is in (d1 once ≤1 day is left, else d7 once ≤7) if
// that one hasn't gone out yet, so a missed or failed daily run catches up
// on the next one instead of skipping the reminder.
const REMINDER_DAYS = [7, 1] as const;
// A "your plan ended" email that couldn't be sent is retried on later runs
// for this many days.
const ENDED_NOTICE_RETRY_DAYS = 7;
// Emails sent at once, and the most one send may take.
const SEND_CONCURRENCY = 4;
const SEND_TIMEOUT_MS = 20_000;
const SYSTEM = { uid: 'system', email: null };

/** Rejects when `p` takes longer than `ms` (the send itself may still finish). */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out after ${ms}ms`), { name: 'TimeoutError' })), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Runs `fn` over `items`, at most `limit` at a time. */
async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

const jsonField = (value: unknown, key: string) =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;

// GET /api/cron/subscriptions — daily job (vercel.json). Auth: `x-cron-secret`
// header or `Authorization: Bearer <CRON_SECRET>`.
// 1. Marks ACTIVE terms past currentPeriodEnd as EXPIRED; professionals left
//    with no current term go back to free-tier tool access.
// 2. Emails "your plan ended" to those professionals. The expiry's AuditLog
//    row marks the email as owed (after.endedNotice = 'pending') and a
//    subscription.ended_notice row marks it done, so an email that fails (or
//    a run cut short) is retried on the next runs, for ENDED_NOTICE_RETRY_DAYS.
// 3. Emails renewal reminders when ≤7 days and ≤1 day (IST calendar days) are
//    left on a current term — once per term + period end + window, tracked
//    in AuditLog.
// ?dryRun=1 reports what it would do without writing or emailing.
router.get('/cron/subscriptions', handle(async (req, res) => {
  if (!hasCronSecret(req)) {
    return res.status(401).json({ error: 'Only the scheduled subscription job can run this.' });
  }

  const dryRun = queryParams(req).get('dryRun') === '1';
  const run = dryRun ? null : await appDb.cronRun.create({ data: { job: 'subscriptions', ok: false } });
  const now = new Date();
  const smtpReady = mailConfigured();

  try {
    // ── 1. Expire ended terms ────────────────────────────────────────────────
    const ended = await appDb.subscription.findMany({
      where: { status: 'ACTIVE', currentPeriodEnd: { lte: now } },
      select: {
        id: true, therapistId: true, currentPeriodEnd: true,
        plan: { select: { name: true } },
        therapist: { select: { userId: true, firstName: true, lastName: true } },
      },
    });
    const therapistIds = Array.from(new Set(ended.map((s) => s.therapistId)));

    // Who still has another current term once these are gone?
    const stillActive = await appDb.subscription.findMany({
      where: { therapistId: { in: therapistIds }, status: 'ACTIVE', currentPeriodEnd: { gt: now } },
      select: { therapistId: true },
    });
    const covered = new Set(stillActive.map((s) => s.therapistId));
    const revert = therapistIds.filter((id) => !covered.has(id));

    if (!dryRun && ended.length) {
      await appDb.$transaction([
        appDb.subscription.updateMany({ where: { id: { in: ended.map((s) => s.id) }, status: 'ACTIVE' }, data: { status: 'EXPIRED' } }),
        appDb.profileTherapist.updateMany({ where: { id: { in: revert } }, data: FREE_TIER_ACCESS }),
      ]);
      for (const s of ended) {
        const toFreeTier = !covered.has(s.therapistId);
        await audit(req, SYSTEM, 'subscription.expire', { type: 'Subscription', id: s.id }, {
          before: { status: 'ACTIVE', currentPeriodEnd: s.currentPeriodEnd },
          // Only professionals now on the free tier are told (a term that ended
          // while another continues changes nothing for them).
          after: { status: 'EXPIRED', revertedToFreeTier: toFreeTier, ...(toFreeTier ? { endedNotice: 'pending' } : {}) },
        });
      }

      // The admins get one summary for the whole run (best effort).
      if (smtpReady) {
        await alertAdmins('billing', plansEndedSummaryAlert({
          at: now,
          items: ended.map((s) => ({
            therapistName: `${s.therapist.firstName} ${s.therapist.lastName}`.trim() || 'A therapist',
            planName: s.plan.name,
            toFreeTier: !covered.has(s.therapistId),
          })),
        }));
      }
    }

    // ── 2. "Your plan ended" emails still owed (this run's and earlier ones) ─
    const notices = await endedNotices(req, now, { dryRun, smtpReady });

    // ── 3. Renewal reminders ─────────────────────────────────────────────────
    const horizon = new Date(now.getTime() + (Math.max(...REMINDER_DAYS) + 2) * 864e5);
    const upcoming = await appDb.subscription.findMany({
      where: { status: 'ACTIVE', currentPeriodEnd: { gt: now, lte: horizon } },
      include: {
        plan: true,
        therapist: { select: { id: true, firstName: true, userId: true } },
      },
    });
    const byTherapist = new Map<string, typeof upcoming>();
    for (const s of upcoming) byTherapist.set(s.therapistId, [...(byTherapist.get(s.therapistId) ?? []), s]);

    const windows = [...REMINDER_DAYS].sort((a, b) => a - b);
    const candidates: { sub: (typeof upcoming)[number]; kind: string; days: number }[] = [];
    for (const subs of Array.from(byTherapist.values())) {
      const current = resolveCurrent(subs, now) as (typeof upcoming)[number] | null;
      if (!current) continue;
      const days = daysUntil(current.currentPeriodEnd, now);
      const window = windows.find((d) => days <= d);
      if (window === undefined || days < 0) continue;
      candidates.push({ sub: current, kind: `d${window}`, days });
    }

    // Which of those already went out (one query for all of them).
    const sentRows = candidates.length
      ? await prisma.auditLog.findMany({
          where: { action: 'subscription.reminder', targetType: 'Subscription', targetId: { in: candidates.map((c) => c.sub.id) } },
          select: { targetId: true, after: true },
        })
      : [];
    const sentKeys = new Set(sentRows.map((r) => `${r.targetId}|${jsonField(r.after, 'kind')}|${jsonField(r.after, 'periodEnd')}`));
    const due = candidates.filter(({ sub, kind }) => !sentKeys.has(`${sub.id}|${kind}|${sub.currentPeriodEnd.toISOString()}`));

    let emailed = 0;
    const failed: string[] = [];
    const skipped: string[] = [];

    if (!dryRun && due.length && smtpReady) {
      // No APP_URL ⇒ no link (the cron has no req origin to fall back on).
      const plansUrl = process.env.APP_URL ? `${process.env.APP_URL.replace(/\/$/, '')}/plans` : null;
      const emails = await usersById(due.map(({ sub }) => sub.therapist.userId), { email: true });
      await mapLimit(due, SEND_CONCURRENCY, async ({ sub, kind, days }) => {
        const to = emails.get(sub.therapist.userId)?.email;
        if (!to) { skipped.push(sub.id); return; }
        try {
          await withTimeout(sendMail('billing', {
            to,
            ...reminderEmail(sub.therapist.firstName, sub.plan.name, sub.currentPeriodEnd, days, plansUrl),
          }), SEND_TIMEOUT_MS, 'reminder email');
          await audit(req, SYSTEM, 'subscription.reminder', { type: 'Subscription', id: sub.id }, {
            after: { kind, periodEnd: sub.currentPeriodEnd.toISOString(), daysLeft: days, to },
          });
          emailed++;
        } catch (e: any) {
          // Subscription id only: the recipient's address stays out of the logs.
          logError(`cron/subscriptions reminder for subscription ${sub.id} failed`, e);
          failed.push(sub.id);
        }
      });
    }

    const detail = {
      dryRun,
      expired: ended.length,
      revertedToFreeTier: revert.length,
      endedNoticesOwed: notices.owed,
      endedNoticesSent: notices.sent,
      endedNoticesFailed: notices.failed.length,
      remindersDue: due.length,
      remindersSent: emailed,
      remindersFailed: failed.length,
      remindersSkipped: skipped.length,
      smtpConfigured: smtpReady,
      ...(dryRun
        ? {
            wouldExpire: ended.map((s) => ({ id: s.id, therapistId: s.therapistId, plan: s.plan.name, currentPeriodEnd: s.currentPeriodEnd })),
            wouldRevert: revert,
            wouldRemind: due.map(({ sub, kind, days }) => ({ id: sub.id, therapistId: sub.therapistId, plan: sub.plan.name, kind, daysLeft: days, currentPeriodEnd: sub.currentPeriodEnd })),
          }
        : {}),
    };

    if (run) {
      await appDb.cronRun.update({
        where: { id: run.id },
        data: { ok: failed.length === 0 && notices.failed.length === 0, detail, finishedAt: new Date() },
      });
    }
    return res.json({ ok: true, ...detail });
  } catch (error: any) {
    logError('Cron subscriptions error', error);
    await alertAdmins('system', jobFailedAlert({ job: 'subscriptions (daily plan expiry and reminders)', error: JSON.stringify(safeErrorSummary(error)), at: new Date() }));
    if (run) {
      await appDb.cronRun
        .update({ where: { id: run.id }, data: { ok: false, detail: { error: safeErrorSummary(error) } as any, finishedAt: new Date() } })
        .catch(() => {});
    }
    return res.status(500).json({ error: 'The subscription job failed. It will run again on the next schedule.' });
  }
}));

/**
 * Sends the "your plan ended" emails still owed: expiries from the last
 * ENDED_NOTICE_RETRY_DAYS whose AuditLog row says endedNotice 'pending' and
 * that have no subscription.ended_notice row yet. One email per professional;
 * the notice row is written only once it is sent (or can't ever be: no email
 * address, or they already have a plan again), so failures are retried on
 * the next run. Without SMTP nothing is marked, and they wait for it.
 */
async function endedNotices(req: Request, now: Date, opts: { dryRun: boolean; smtpReady: boolean }) {
  const result = { owed: 0, sent: 0, failed: [] as string[] };
  const pending = await prisma.auditLog.findMany({
    where: {
      action: 'subscription.expire',
      targetType: 'Subscription',
      createdAt: { gte: new Date(now.getTime() - ENDED_NOTICE_RETRY_DAYS * 864e5) },
      after: { path: ['endedNotice'], equals: 'pending' },
    },
    select: { targetId: true },
  });
  const pendingIds = Array.from(new Set(pending.map((p) => p.targetId).filter((id): id is string => !!id)));
  if (!pendingIds.length) return result;

  const done = await prisma.auditLog.findMany({
    where: { action: 'subscription.ended_notice', targetType: 'Subscription', targetId: { in: pendingIds } },
    select: { targetId: true },
  });
  const doneIds = new Set(done.map((d) => d.targetId));
  const owedIds = pendingIds.filter((id) => !doneIds.has(id));
  if (!owedIds.length) return result;

  const subs = await appDb.subscription.findMany({
    where: { id: { in: owedIds } },
    select: {
      id: true, therapistId: true, currentPeriodEnd: true,
      plan: { select: { name: true } },
      therapist: { select: { userId: true, firstName: true } },
    },
  });
  const byTherapist = new Map<string, typeof subs>();
  for (const s of subs) byTherapist.set(s.therapistId, [...(byTherapist.get(s.therapistId) ?? []), s]);
  result.owed = byTherapist.size;
  if (opts.dryRun || !opts.smtpReady || !byTherapist.size) return result;

  // Renewed since the term ended: the email would be wrong now.
  const renewed = new Set(
    (await appDb.subscription.findMany({
      where: { therapistId: { in: Array.from(byTherapist.keys()) }, status: 'ACTIVE', currentPeriodEnd: { gt: now } },
      select: { therapistId: true },
    })).map((s) => s.therapistId)
  );
  const emails = await usersById(subs.map((s) => s.therapist.userId), { email: true });

  const markDone = async (group: typeof subs, outcome: string) => {
    for (const s of group) {
      await audit(req, SYSTEM, 'subscription.ended_notice', { type: 'Subscription', id: s.id }, { after: { outcome } });
    }
  };

  await mapLimit(Array.from(byTherapist.values()), SEND_CONCURRENCY, async (group) => {
    const latest = group.reduce((a, b) => (b.currentPeriodEnd > a.currentPeriodEnd ? b : a));
    if (renewed.has(latest.therapistId)) return markDone(group, 'renewed');
    const to = emails.get(latest.therapist.userId)?.email;
    if (!isEmailAddress(to)) return markDone(group, 'no-address');
    try {
      await withTimeout(sendServiceEmail('billing', to, planEndedEmail({
        firstName: latest.therapist.firstName, planName: latest.plan.name, endedAt: latest.currentPeriodEnd,
      })), SEND_TIMEOUT_MS, 'plan ended email');
      await markDone(group, 'sent');
      result.sent++;
    } catch (e) {
      logError(`cron/subscriptions plan-ended email for subscription ${latest.id} failed (will retry)`, e);
      result.failed.push(latest.id);
    }
  });
  return result;
}

const esc = escapeHtml;

function reminderEmail(firstName: string, planName: string, end: Date, days: number, url: string | null) {
  const when = days <= 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`;
  const endText = end.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
  const name = firstName?.trim() || 'there';
  const text = [
    `Hi ${name},`,
    '',
    `Your STAAD ${planName} plan ends ${when} (${endText}).`,
    'To keep your therapy tools without a break, request a renewal from the Plans page in STAAD.',
    ...(url ? [url] : []),
    '',
    'If you have already arranged a renewal, you can ignore this email.',
    '',
    '— Team STAAD',
  ].join('\n');
  const html = `
    <div style="font-family:system-ui,Arial,sans-serif;color:#1f2937;line-height:1.5">
      <p>Hi ${esc(name)},</p>
      <p>Your STAAD <strong>${esc(planName)}</strong> plan ends <strong>${esc(when)}</strong> (${esc(endText)}).</p>
      <p>To keep your therapy tools without a break, request a renewal from the Plans page in STAAD.</p>
      ${url && safeHref(url) ? `<p><a href="${safeHref(url)}" style="display:inline-block;background:#4a7c6b;color:#fff;padding:10px 18px;border-radius:10px;text-decoration:none;font-weight:600">Renew my plan</a></p>` : ''}
      <p style="color:#6b7280;font-size:13px">If you have already arranged a renewal, you can ignore this email.</p>
      <p>— Team STAAD</p>
    </div>
  `;
  return { subject: `Your STAAD ${planName} plan ends ${when}`, text, html };
}
