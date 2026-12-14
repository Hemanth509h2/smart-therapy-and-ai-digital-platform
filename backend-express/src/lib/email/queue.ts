import { randomUUID } from 'crypto';
import type { Prisma } from '.prisma/app-client';
import { appDb } from '@/lib/core/db';
import { mailConfigured, sendMail, type MailKind } from '@/lib/core/mail';
import { background, isWorkers, requestScope } from '@/lib/core/runtime';
import { logError, safeErrorSummary } from '@/lib/http/apiError';

/**
 * Outgoing email queue with priorities (table MailJob, app database).
 *
 *   queueMail()       inserts one email and starts a small drain at once, so
 *                     the email still goes out within seconds; returns the
 *                     drain's promise (deliver() waits on it, capped)
 *   drainMailQueue()  claims up to `limit` due emails, most urgent first,
 *                     sends them and records the result; failures come back
 *                     later with exponential backoff, up to MAX_ATTEMPTS
 *
 * Who drains: every queueMail() (its own request), POST /api/cron/mail-queue
 * (the email automation Worker's 15-minute tick and the Docker cron) and the
 * daily jobs. Concurrent drains are safe: claiming uses FOR UPDATE SKIP
 * LOCKED and a lease (lockedUntil), so each email has one sender at a time.
 *
 * Delivery is at-least-once: if the process dies after SMTP accepted an email
 * but before the row is marked SENT, the lease expires and it is sent again.
 * That is acceptable for these emails (notifications, receipts, alerts).
 *
 * Only for email whose sender doesn't need to know the outcome (notify(),
 * alertAdmins(), broadcasts). Secrets are never queued: password reset links
 * and sign-up codes are sent directly and stored nowhere.
 */

/** Lower goes first. */
export const MAIL_PRIORITY: Record<MailKind, number> = {
  account: 0, // account security notices
  sessions: 1, // session links, reminders, schedules
  billing: 2, // receipts, plan changes
  support: 3,
  system: 4,
  alerts: 5, // admin alerts
  marketing: 9, // broadcasts
};

const MAX_ATTEMPTS = 8;
/** Longer than one SMTP send can take (SMTP_TIMEOUT_MS, default 15 s, a few times over). */
const LEASE_MS = 2 * 60 * 1000;
/** Emails one drain sends: small, so a drain after a response fits Workers' limits. */
const DRAIN_LIMIT = 5;

export interface QueuedMail {
  to: string;
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
  headers?: Record<string, string>;
  /** Template tag, for logs only. */
  tag?: string;
}

function backoffMs(attempts: number): number {
  // 1, 2, 4, 8, 16, 32, 60, 60 minutes.
  return Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 60 * 60 * 1000);
}

/** One drain at a time per request (Workers) or per process (Node); a kick
 *  during a drain makes it run once more instead of starting a second one.
 *  Per request on Workers because an isolate can't await another request's I/O. */
interface DrainSlot { running: Promise<void> | null; again: boolean }
const nodeSlot: DrainSlot = { running: null, again: false };
function drainSlot(): DrainSlot {
  if (!isWorkers()) return nodeSlot;
  const scope = requestScope();
  if (!scope) return { running: null, again: false };
  let slot = scope.values.get('mail-drain') as DrainSlot | undefined;
  if (!slot) {
    slot = { running: null, again: false };
    scope.values.set('mail-drain', slot);
  }
  return slot;
}

/** Starts (or extends) a drain in the background; resolves when it is done. Never rejects. */
export function kickMailQueue(): Promise<void> {
  const slot = drainSlot();
  if (slot.running) {
    slot.again = true;
    return slot.running;
  }
  slot.running = (async () => {
    do {
      slot.again = false;
      await drainMailQueue().catch((e) => logError('mail queue drain', e));
    } while (slot.again);
  })().finally(() => {
    slot.running = null;
  });
  background(slot.running);
  return slot.running;
}

/**
 * Queues one email and starts sending. Resolves once this request's drain is
 * done (never rejects). If the queue can't be written (e.g. the table isn't
 * there yet), the email is sent directly instead, as before the queue.
 */
export async function queueMail(kind: MailKind, mail: QueuedMail, priority = MAIL_PRIORITY[kind]): Promise<void> {
  if (!mailConfigured()) return;
  try {
    await appDb.mailJob.create({
      data: {
        id: randomUUID(),
        kind,
        priority,
        tag: mail.tag ?? null,
        to: mail.to.trim(),
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        replyTo: mail.replyTo ?? null,
        headers: (mail.headers ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    });
  } catch (e) {
    logError(`mail queue insert failed, sending ${mail.tag ?? 'email'} directly`, e);
    try {
      await sendMail(kind, { to: mail.to.trim(), subject: mail.subject, html: mail.html, text: mail.text, replyTo: mail.replyTo, headers: mail.headers });
    } catch (err) {
      logError(`email ${mail.tag ?? ''} not sent`, err);
    }
    return;
  }
  await kickMailQueue();
}

/**
 * Queues many emails in one insert (broadcasts), without sending any in this
 * request beyond one small drain: the rest go out on later drains (cron),
 * after more urgent mail. Throws when the queue can't be written, so the
 * caller can fall back to sending directly.
 */
export async function queueMany(kind: MailKind, mails: QueuedMail[], priority = MAIL_PRIORITY[kind]): Promise<number> {
  if (!mailConfigured() || !mails.length) return 0;
  // Batches keep each insert's bind parameters well under Postgres' limit.
  for (let i = 0; i < mails.length; i += 500) {
    await appDb.mailJob.createMany({
      data: mails.slice(i, i + 500).map((m) => ({
        id: randomUUID(),
        kind,
        priority,
        tag: m.tag ?? null,
        to: m.to.trim(),
        subject: m.subject,
        html: m.html,
        text: m.text,
        replyTo: m.replyTo ?? null,
        headers: (m.headers ?? undefined) as Prisma.InputJsonValue | undefined,
      })),
    });
  }
  kickMailQueue();
  return mails.length;
}

interface ClaimedJob {
  id: string;
  kind: string;
  priority: number;
  createdAt: Date;
  tag: string | null;
  to: string;
  subject: string;
  html: string;
  text: string;
  replyTo: string | null;
  headers: Record<string, string> | null;
  attempts: number;
}

/**
 * Claims and sends up to `limit` due emails, most urgent first (priority,
 * then age). Returns how many were sent, retried later and given up on.
 */
export async function drainMailQueue(limit = DRAIN_LIMIT): Promise<{ sent: number; retrying: number; failed: number }> {
  const result = { sent: 0, retrying: 0, failed: 0 };
  if (!mailConfigured()) return result;
  const now = new Date();
  const jobs = await appDb.$queryRaw<ClaimedJob[]>`
    UPDATE "MailJob"
       SET "status" = 'SENDING', "attempts" = "attempts" + 1, "lockedUntil" = ${new Date(now.getTime() + LEASE_MS)}
     WHERE "id" IN (
       SELECT "id" FROM "MailJob"
        WHERE ("status" = 'PENDING' AND "nextAttemptAt" <= ${now})
           OR ("status" = 'SENDING' AND "lockedUntil" < ${now})
        ORDER BY "priority", "createdAt"
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED)
    RETURNING "id", "kind", "priority", "createdAt", "tag", "to", "subject", "html", "text", "replyTo", "headers", "attempts"`;
  // UPDATE … RETURNING gives rows in no particular order: send the claimed
  // ones most urgent first, oldest first within a priority.
  jobs.sort((a, b) => a.priority - b.priority || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

  // One at a time: the SMTP transport is shared, and Workers' TLS socket path
  // isn't tested with parallel sends.
  for (const job of jobs) {
    try {
      await sendMail(job.kind as MailKind, {
        to: job.to,
        subject: job.subject,
        html: job.html,
        text: job.text,
        ...(job.replyTo ? { replyTo: job.replyTo } : {}),
        ...(job.headers ? { headers: job.headers } : {}),
      });
      await appDb.mailJob.update({
        where: { id: job.id },
        data: { status: 'SENT', sentAt: new Date(), lockedUntil: null, lastError: null, html: '', text: '' },
      });
      result.sent++;
    } catch (e) {
      const summary = safeErrorSummary(e);
      const lastError = JSON.stringify(summary).slice(0, 500);
      if (job.attempts >= MAX_ATTEMPTS) {
        logError(`email ${job.tag ?? job.id} failed ${job.attempts} times, giving up`, e);
        await appDb.mailJob.update({
          where: { id: job.id },
          data: { status: 'FAILED', lockedUntil: null, lastError, html: '', text: '' },
        });
        result.failed++;
      } else {
        await appDb.mailJob.update({
          where: { id: job.id },
          data: { status: 'PENDING', lockedUntil: null, lastError, nextAttemptAt: new Date(Date.now() + backoffMs(job.attempts)) },
        });
        result.retrying++;
      }
    }
  }
  return result;
}

/** Drains until nothing is due or `budgetMs` is used (cron endpoint). */
export async function drainMailQueueFor(budgetMs: number): Promise<{ sent: number; retrying: number; failed: number }> {
  const total = { sent: 0, retrying: 0, failed: 0 };
  const end = Date.now() + budgetMs;
  while (Date.now() < end) {
    const r = await drainMailQueue();
    total.sent += r.sent;
    total.retrying += r.retrying;
    total.failed += r.failed;
    if (r.sent + r.retrying + r.failed < DRAIN_LIMIT) break;
  }
  return total;
}

/** Deletes finished rows older than `days` (daily cleanup). */
export async function pruneMailQueue(days = 30): Promise<number> {
  const { count } = await appDb.mailJob.deleteMany({
    where: { status: { in: ['SENT', 'FAILED'] }, createdAt: { lt: new Date(Date.now() - days * 24 * 60 * 60 * 1000) } },
  });
  return count;
}
