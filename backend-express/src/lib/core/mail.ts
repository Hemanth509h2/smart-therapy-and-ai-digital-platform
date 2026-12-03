import tls from 'node:tls';
import nodemailer, { type SendMailOptions, type Transporter } from 'nodemailer';
import type { SMTPTransportGetSocket } from 'nodemailer/lib/smtp-transport';
import { mailOverrides, mailValue, type MailKind } from '@/lib/core/mailSettings';

/**
 * Every email the backend sends goes through here: one SMTP transport, and a
 * sender address per kind of email so each can have its own mailbox
 * (e.g. support@, billing@, noreply@).
 *
 * SMTP:   Zoho Mail. SMTP_HOST (default smtp.zoho.in; smtp.zoho.com for
 *         .com-region accounts), SMTP_PORT (default 465 = implicit TLS; 587 =
 *         STARTTLS), SMTP_USER (events@staad.in), SMTP_PASS (a Zoho
 *         app-specific password when 2FA is on).
 * Sender: the kind's sender → the default sender → SMTP_FROM (legacy) →
 *         "STAAD <events@staad.in>". Each sender is the one saved on
 *         Admin > Mail, else its .env variable (MAIL_FROM_<KIND>,
 *         MAIL_FROM_DEFAULT); see mailSettings.ts.
 * Reply-To (optional): Admin > Mail, else MAIL_REPLY_TO_<KIND>, unless the
 *         caller sets replyTo itself (support tickets reply to the person
 *         who wrote in).
 *
 * Every From address must be the SMTP_USER mailbox or a "Send mail as" alias
 * added to it in Zoho Mail settings; otherwise Zoho rejects the message
 * (553 Sender not allowed).
 */

export type { MailKind };

const FALLBACK_FROM = 'STAAD <events@staad.in>';

export function mailConfigured(): boolean {
  return Boolean(process.env.SMTP_USER && process.env.SMTP_PASS);
}

function defaultFromOf(o: Record<string, string>): string {
  return mailValue(o, 'mail.from.default') || process.env.SMTP_FROM?.trim() || FALLBACK_FROM;
}

function fromOf(kind: MailKind, o: Record<string, string>): string {
  return mailValue(o, `mail.from.${kind}`) || defaultFromOf(o);
}

/** The sender used when a kind has no address of its own. */
export async function defaultMailFrom(): Promise<string> {
  return defaultFromOf(await mailOverrides());
}

/** The sender address used for a kind of email. */
export async function mailFrom(kind: MailKind): Promise<string> {
  return fromOf(kind, await mailOverrides());
}

// SMTP time limits. nodemailer's defaults (2 min to connect, 30 s greeting,
// 10 min socket idle) would let one stuck Zoho connection hold a request, or
// a Vercel function, far past its limit. Override with SMTP_TIMEOUT_MS
// (connection and socket; the greeting gets the smaller of it and 10 s).
function smtpTimeouts() {
  const ms = Number(process.env.SMTP_TIMEOUT_MS) || 15_000;
  return { connectionTimeout: ms, greetingTimeout: Math.min(ms, 10_000), socketTimeout: ms };
}

const onWorkers = typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';

// On Cloudflare Workers, nodemailer's own connect fails with ESOCKET:
// nodemailer looks up the host's IP and connects to that IP, and the Workers TLS
// layer ignores `servername`, so it checks Zoho's certificate against the IP
// and rejects it. Here we open the TLS socket ourselves, by hostname, and hand
// nodemailer the already-secured connection. Only used for implicit TLS (465):
// STARTTLS on Workers also ignores the hostname, so keep SMTP_PORT=465 there.
const workersTlsSocket: SMTPTransportGetSocket = (options, callback) => {
  const host = options.host || 'smtp.zoho.in';
  const socket = tls.connect({ host, port: Number(options.port) || 465, servername: host });
  let done = false;
  const finish = (err: Error | null) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    socket.removeListener('error', finish);
    if (err) {
      socket.destroy();
      callback(Object.assign(err, { code: (err as NodeJS.ErrnoException).code || 'ESOCKET' }));
    } else callback(null, { connection: socket, secured: true });
  };
  const timer = setTimeout(
    () => finish(Object.assign(new Error(`Connection to ${host} timed out`), { code: 'ETIMEDOUT' })),
    smtpTimeouts().connectionTimeout,
  );
  socket.once('error', finish);
  socket.once('secureConnect', () => finish(null));
};

function transportOptions(pool: boolean) {
  const port = Number(process.env.SMTP_PORT || 465);
  const secure = port === 465; // 465 = implicit TLS; 587 upgrades with STARTTLS
  return {
    ...(pool ? { pool: true as const } : {}),
    host: process.env.SMTP_HOST || 'smtp.zoho.in',
    port,
    secure,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    ...smtpTimeouts(),
    ...(onWorkers && secure ? { getSocket: workersTlsSocket } : {}),
  };
}

let cached: { key: string; transport: Transporter } | null = null;

/** The shared transport (rebuilt if the SMTP settings change). Throws when SMTP isn't configured. */
export function mailTransport(): Transporter {
  if (!mailConfigured()) throw new Error('SMTP is not configured (SMTP_USER / SMTP_PASS missing)');
  const key = JSON.stringify(transportOptions(false));
  if (!cached || cached.key !== key) {
    cached?.transport.close();
    cached = { key, transport: nodemailer.createTransport(transportOptions(false)) };
  }
  return cached.transport;
}

/**
 * A pooled transport for sending many emails in a row (broadcasts). The
 * caller must close() it when done.
 */
export function pooledMailTransport(): Transporter {
  if (!mailConfigured()) throw new Error('SMTP is not configured (SMTP_USER / SMTP_PASS missing)');
  return nodemailer.createTransport(transportOptions(true));
}

export type MailOptions = Omit<SendMailOptions, 'from'> & { from?: string };

/** Builds the message: the kind's From (unless given) and default Reply-To. */
export async function mailMessage(kind: MailKind, options: MailOptions): Promise<SendMailOptions> {
  const o = await mailOverrides();
  const replyTo = options.replyTo ?? (mailValue(o, `mail.replyTo.${kind}`) || undefined);
  return { ...options, from: options.from || fromOf(kind, o), ...(replyTo ? { replyTo } : {}) };
}

/** Sends one email of the given kind. Throws when SMTP isn't configured or sending fails. */
export async function sendMail(kind: MailKind, options: MailOptions, transport?: Transporter) {
  const t = transport ?? mailTransport();
  return t.sendMail(await mailMessage(kind, options));
}
