import { appDb } from '@/lib/core/db';

/**
 * Email addresses an admin can set on Admin > Mail. Each one overrides the
 * .env variable of the same meaning; an empty field means "use .env".
 *
 *   mail.from.default        MAIL_FROM_DEFAULT
 *   mail.from.<kind>         MAIL_FROM_<KIND>
 *   mail.replyTo.<kind>      MAIL_REPLY_TO_<KIND>
 *   alerts.emails            ADMIN_ALERT_EMAILS
 *   alerts.emails.<area>     ADMIN_ALERT_EMAILS_<AREA>
 *
 * Saved in the Setting table (app DB). Read through a short cache because
 * every email looks them up; a save on this instance clears it, other
 * instances pick the change up within CACHE_MS.
 */

export const MAIL_KINDS = ['support', 'billing', 'account', 'sessions', 'alerts', 'marketing', 'system'] as const;
export type MailKind = (typeof MAIL_KINDS)[number];

export const ALERT_AREAS = ['billing', 'support', 'safety', 'system'] as const;
export type AlertArea = (typeof ALERT_AREAS)[number];

/** from: one sender ("Name <a@b.c>" or "a@b.c"); list: comma-separated addresses. */
export type MailFieldType = 'from' | 'list';

export interface MailField {
  key: string;
  env: string;
  type: MailFieldType;
}

export const MAIL_FIELDS: MailField[] = [
  { key: 'mail.from.default', env: 'MAIL_FROM_DEFAULT', type: 'from' },
  ...MAIL_KINDS.map((k) => ({ key: `mail.from.${k}`, env: `MAIL_FROM_${k.toUpperCase()}`, type: 'from' as const })),
  ...MAIL_KINDS.map((k) => ({ key: `mail.replyTo.${k}`, env: `MAIL_REPLY_TO_${k.toUpperCase()}`, type: 'from' as const })),
  { key: 'alerts.emails', env: 'ADMIN_ALERT_EMAILS', type: 'list' },
  ...ALERT_AREAS.map((a) => ({ key: `alerts.emails.${a}`, env: `ADMIN_ALERT_EMAILS_${a.toUpperCase()}`, type: 'list' as const })),
];

const FIELD_BY_KEY = new Map(MAIL_FIELDS.map((f) => [f.key, f]));

export function mailField(key: string): MailField | undefined {
  return FIELD_BY_KEY.get(key);
}

// ── Validation ────────────────────────────────────────────────────────────────

const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]{2,}$/;

/** A plausible single email address (no display names, no lists). */
export function isEmailAddress(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 254 && EMAIL_RE.test(value.trim());
}

/** The addresses in a comma-separated list; invalid entries are dropped. */
export function addressList(value: string | undefined | null): string[] {
  return (value ?? '').split(',').map((s) => s.trim()).filter(isEmailAddress);
}

const SENDER_RE = /^(?:(.{1,100}?)\s*<([^<>\s]+)>|([^<>\s]+))$/;

/**
 * Checks and tidies a value for a field. '' means "clear it, use .env".
 * Returns { error } with a message for the admin when it isn't valid.
 */
export function normalizeMailValue(field: MailField, raw: unknown): { value: string } | { error: string } {
  if (typeof raw !== 'string') return { error: 'Enter text, or leave it empty to use the .env value.' };
  const value = raw.trim();
  if (!value) return { value: '' };
  if (/[\r\n]/.test(value) || value.length > 1000) return { error: 'That value is too long or has line breaks.' };

  if (field.type === 'list') {
    const parts = value.split(',').map((s) => s.trim()).filter(Boolean);
    const bad = parts.find((p) => !isEmailAddress(p));
    if (bad) return { error: `"${bad}" is not a valid email address. Separate addresses with commas.` };
    if (parts.length > 20) return { error: 'Use at most 20 addresses.' };
    return { value: [...new Set(parts.map((p) => p.toLowerCase()))].join(', ') };
  }

  const m = SENDER_RE.exec(value);
  if (!m) return { error: 'Enter an address like support@staad.in or STAAD Support <support@staad.in>.' };
  const name = m[1]?.trim();
  const address = (m[2] ?? m[3]).trim();
  if (!isEmailAddress(address)) return { error: `"${address}" is not a valid email address.` };
  if (name !== undefined) {
    const bare = name.replace(/^"(.*)"$/, '$1');
    if (!bare || /["<>]/.test(bare)) return { error: 'The name before <address> cannot contain quotes or < >.' };
    // Quote names with characters that would otherwise split the header.
    return { value: /[,;:@()[\]\\.]/.test(bare) ? `"${bare}" <${address}>` : `${bare} <${address}>` };
  }
  return { value: address };
}

// ── Reading ───────────────────────────────────────────────────────────────────

const CACHE_MS = 30_000;
let cache: { at: number; values: Record<string, string> } | null = null;

/**
 * The values admins have saved (only non-empty ones). If the database can't
 * be read, the last known values (or none, so .env applies) are used: a
 * settings outage must never stop email.
 */
export async function mailOverrides(): Promise<Record<string, string>> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.values;
  let values: Record<string, string>;
  try {
    const rows = await appDb.setting.findMany({ where: { key: { in: MAIL_FIELDS.map((f) => f.key) } } });
    values = {};
    for (const r of rows) if (typeof r.value === 'string' && r.value.trim()) values[r.key] = r.value.trim();
  } catch {
    values = cache?.values ?? {};
  }
  // Plain data only (never a shared pending query): on Workers a database
  // client belongs to one request.
  cache = { at: Date.now(), values };
  return values;
}

/** Forget the cached values (after an admin saves). */
export function clearMailOverrides(): void {
  cache = null;
}

/** The .env value for a field ('' when unset). */
export function envMailValue(key: string): string {
  const field = FIELD_BY_KEY.get(key);
  return (field && process.env[field.env]?.trim()) || '';
}

/** The admin value for a field, else its .env value, else ''. */
export function mailValue(overrides: Record<string, string>, key: string): string {
  return overrides[key] || envMailValue(key);
}
