import { mailConfigured, sendMail, type MailKind } from '@/lib/core/mail';
import { addressList, isEmailAddress, mailOverrides, mailValue, type AlertArea } from '@/lib/core/mailSettings';
import { getSetting, SETTING_DEFAULTS } from '@/lib/core/settings';
import { logError } from '@/lib/http/apiError';
import { hit } from '@/lib/http/rateLimit';
import { background } from '@/lib/core/runtime';
import { renderEmail, type EmailContent } from './layout';
import { queueMail } from './queue';

/**
 * Sending service emails without ever breaking the action that caused them.
 *
 * notify() and alertAdmins() never throw and never reject: a missing SMTP
 * setup, a bad address or a Zoho error is logged (with a safe summary and the
 * email's tag, never the recipient) and the request carries on.
 *
 * Routes await the returned promise through deliver(), which caps the wait.
 * On Vercel a function can be frozen as soon as the response is sent, so an
 * email started after res.json() might never leave; waiting a few seconds
 * before responding is the reliable way there. On Cloudflare Workers, emails
 * still sending after the wait are kept alive with background().
 */

export { isEmailAddress };

async function supportEmail(): Promise<string> {
  try {
    return String(await getSetting('support.email')) || SETTING_DEFAULTS['support.email'];
  } catch {
    return SETTING_DEFAULTS['support.email'];
  }
}

/**
 * Sends one service email and throws when it can't: for actions whose whole
 * point is the email (e.g. "Send by email"), so the user hears it failed.
 * Callers check mailConfigured() and the address first.
 */
export async function sendServiceEmail(kind: MailKind, to: string, content: EmailContent): Promise<void> {
  const message = renderEmail(content, await supportEmail());
  await sendMail(kind, { to: to.trim(), subject: message.subject, html: message.html, text: message.text });
}

/**
 * Queues one service email (lib/email/queue.ts): it goes out within seconds,
 * most urgent kinds first, and is retried if SMTP fails. Resolves (never
 * rejects) once this request's send attempt is done, skipped or failed.
 * For emails whose sender must know the outcome, use sendServiceEmail().
 */
export async function notify(kind: MailKind, to: string | null | undefined, content: EmailContent): Promise<void> {
  try {
    if (!mailConfigured()) return;
    if (!isEmailAddress(to)) return;
    const message = renderEmail(content, await supportEmail());
    await queueMail(kind, { to, subject: message.subject, html: message.html, text: message.text, tag: content.tag });
  } catch (e) {
    logError(`email ${content.tag} not sent`, e);
  }
}

/**
 * Waits for emails to finish, but never longer than `timeoutMs`. Emails still
 * sending after that are left to finish in the background (best effort).
 */
export async function deliver(promises: Promise<void> | Array<Promise<void> | null | undefined | false>, timeoutMs = 4000): Promise<void> {
  const list = (Array.isArray(promises) ? promises : [promises]).filter(Boolean) as Promise<void>[];
  if (!list.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const all = Promise.allSettled(list);
  background(all);
  await Promise.race([
    all,
    new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  if (timer) clearTimeout(timer);
}

// ── Admin alerts ──────────────────────────────────────────────────────────────

export type { AlertArea };

/**
 * General recipients receive every alert. The area's list adds recipients
 * for that alert category. When the general list is empty, use the support
 * email as the default. Each list is saved on Admin > Mail, else its runtime
 * variable (ADMIN_ALERT_EMAILS_<AREA>, ADMIN_ALERT_EMAILS).
 */
export async function alertRecipients(area: AlertArea): Promise<string[]> {
  const o = await mailOverrides();
  const specific = addressList(mailValue(o, `alerts.emails.${area}`));
  const general = addressList(mailValue(o, 'alerts.emails'));
  const defaults = general.length ? general : [await supportEmail()].filter(isEmailAddress).map((email) => email.trim());
  const recipients = new Map<string, string>();
  for (const email of [...defaults, ...specific]) recipients.set(email.toLowerCase(), email);
  return [...recipients.values()];
}

const ALERT_THROTTLE = { name: 'admin-alert', limit: 1, windowMs: 10 * 60 * 1000 };

/**
 * Emails an alert to the admins for an area. The same alert (tag + subject)
 * goes out at most once per 10 minutes per server instance, so a burst of
 * identical events can't flood the inbox. Never rejects.
 */
export async function alertAdmins(area: AlertArea, content: EmailContent): Promise<void> {
  try {
    if (!mailConfigured()) return;
    if (hit(ALERT_THROTTLE, `${content.tag}|${content.subject}`).limited) return;
    const recipients = await alertRecipients(area);
    await Promise.all(recipients.map((to) => notify('alerts', to, content)));
  } catch (e) {
    logError(`admin alert ${content.tag} not sent`, e);
  }
}
