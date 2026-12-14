import { Router } from 'express';
import { appDb } from '@/lib/core/db';
import { requireAdmin } from '@/lib/http/apiAuth';
import { can } from '@/lib/admin/adminRoles';
import { audit } from '@/lib/admin/audit';
import { errorResponse } from '@/lib/http/apiError';
import { handle, send } from '@/lib/http/reply';
import { hit } from '@/lib/http/rateLimit';
import { mailConfigured, sendMail } from '@/lib/core/mail';
import {
  ALERT_AREAS,
  MAIL_FIELDS,
  MAIL_KINDS,
  addressList,
  clearMailOverrides,
  envMailValue,
  isEmailAddress,
  mailField,
  normalizeMailValue,
  type MailKind,
} from '@/lib/core/mailSettings';
import { getSetting, SETTING_DEFAULTS } from '@/lib/core/settings';
import { renderEmail } from '@/lib/email/layout';
import { mailTestEmail } from '@/lib/email/templates';

export const router = Router();

const FALLBACK_FROM = 'STAAD <events@staad.in>';

type Source = 'admin' | 'env' | 'inherited' | 'fallback' | 'none';

async function supportEmail(): Promise<string> {
  try {
    return String(await getSetting('support.email')) || SETTING_DEFAULTS['support.email'];
  } catch {
    return SETTING_DEFAULTS['support.email'];
  }
}

// ---- /api/admin/mail -----------------------------------------------------------

// GET /api/admin/mail — every mail address field: the admin value (if any),
// the .env value it overrides, and the address actually used with where it
// comes from. Addresses only; SMTP credentials never leave the server.
router.get('/admin/mail', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'settings');
    if (!auth.ok) return send(res, auth.response);

    const rows = await appDb.setting.findMany({ where: { key: { in: MAIL_FIELDS.map((f) => f.key) } } });
    const byKey = new Map(rows.map((r) => [r.key, r]));
    const saved = (key: string) => {
      const v = byKey.get(key)?.value;
      return typeof v === 'string' ? v.trim() : '';
    };
    const support = await supportEmail();

    const resolved = new Map<string, { effective: string; source: Source }>();
    const own = (key: string): { effective: string; source: Source } | null => {
      if (saved(key)) return { effective: saved(key), source: 'admin' };
      if (envMailValue(key)) return { effective: envMailValue(key), source: 'env' };
      return null;
    };

    const def = own('mail.from.default') ?? { effective: process.env.SMTP_FROM?.trim() || FALLBACK_FROM, source: 'fallback' as const };
    resolved.set('mail.from.default', def);
    for (const k of MAIL_KINDS) {
      resolved.set(`mail.from.${k}`, own(`mail.from.${k}`) ?? { effective: def.effective, source: 'inherited' });
      resolved.set(`mail.replyTo.${k}`, own(`mail.replyTo.${k}`) ?? { effective: '', source: 'none' });
    }
    const listOf = (r: { effective: string; source: Source } | null) =>
      r && addressList(r.effective).length ? { ...r, effective: addressList(r.effective).join(', ') } : null;
    const general = listOf(own('alerts.emails')) ?? { effective: isEmailAddress(support) ? support : '', source: 'fallback' as const };
    resolved.set('alerts.emails', general);
    for (const a of ALERT_AREAS) {
      const area = listOf(own(`alerts.emails.${a}`));
      const recipients = [...new Map(
        [...addressList(general.effective), ...addressList(area?.effective)]
          .map((email) => [email.toLowerCase(), email] as const),
      ).values()].join(', ');
      resolved.set(`alerts.emails.${a}`, {
        effective: recipients,
        source: area?.source ?? general.source,
      });
    }

    const fields = MAIL_FIELDS.map((f) => {
      const row = byKey.get(f.key);
      return {
        key: f.key,
        env: f.env,
        type: f.type,
        value: saved(f.key),
        envValue: envMailValue(f.key),
        ...resolved.get(f.key)!,
        updatedAt: row?.updatedAt ?? null,
        updatedBy: row?.updatedBy ?? null,
      };
    });

    return res.json({
      fields,
      smtp: { configured: mailConfigured(), user: process.env.SMTP_USER?.trim() || null },
      supportEmail: support,
      you: auth.email ?? null,
      canEdit: can(auth.adminRole, 'admins.manage'),
    });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin mail GET error', "We couldn't load the mail settings. Please try again."));
  }
}));

// PATCH /api/admin/mail — body { "<key>": "value", ... }. An empty value
// removes the admin value, so the .env value applies again. Every value is
// checked before anything is written; one audit entry per changed key.
router.patch('/admin/mail', handle(async (req, res) => {
  try {
    // Sender and reply-to addresses decide where replies and alerts go:
    // super admins only (see settingPermission in lib/admin/adminRoles.ts).
    const auth = await requireAdmin(req, 'admins.manage');
    if (!auth.ok) return send(res, auth.response);

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: "We couldn't read what you sent. Refresh the page and try again." });
    }

    const updates: { key: string; value: string }[] = [];
    for (const [key, raw] of Object.entries(body)) {
      const field = mailField(key);
      if (!field) return res.status(400).json({ error: `"${key}" is not a mail setting we recognise. Refresh the page and try again.` });
      const r = normalizeMailValue(field, raw);
      if ('error' in r) return res.status(400).json({ error: r.error, key });
      updates.push({ key, value: r.value });
    }
    if (!updates.length) return res.status(400).json({ error: 'Nothing to change.' });

    const existing = await appDb.setting.findMany({ where: { key: { in: updates.map((u) => u.key) } } });
    const before = new Map(existing.map((r) => [r.key, typeof r.value === 'string' ? r.value : '']));
    const changed = updates.filter((u) => (before.get(u.key) ?? '') !== u.value);

    const updatedBy = auth.email || auth.uid;
    await appDb.$transaction(
      changed.map((u) =>
        u.value
          ? appDb.setting.upsert({
              where: { key: u.key },
              create: { key: u.key, value: u.value, updatedBy },
              update: { value: u.value, updatedBy },
            })
          : appDb.setting.deleteMany({ where: { key: u.key } })
      )
    );
    clearMailOverrides();
    for (const u of changed) {
      await audit(req, auth, 'mail.update', { type: 'Setting', id: u.key }, {
        before: { value: before.get(u.key) || null },
        after: { value: u.value || null },
      });
    }

    return res.json({ ok: true, changed: changed.map((u) => u.key) });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin mail PATCH error', "We couldn't save the mail settings. Please try again."));
  }
}));

const TEST_LIMIT = { name: 'admin-mail-test', limit: 10, windowMs: 10 * 60 * 1000 };

// POST /api/admin/mail/test — body { kind, from? }. Sends a short test email
// to the signed-in admin with that kind's sender (or `from`, to try an address
// before saving it), so a sender Zoho refuses shows up here and not as
// emails that silently never arrive.
router.post('/admin/mail/test', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'settings');
    if (!auth.ok) return send(res, auth.response);

    const kind = req.body?.kind as MailKind;
    if (!MAIL_KINDS.includes(kind)) return res.status(400).json({ error: 'Pick which kind of email to test.' });
    if (!mailConfigured()) {
      return res.status(400).json({ error: "Email isn't set up on the server yet (SMTP_USER / SMTP_PASS), so nothing can be sent." });
    }
    if (!isEmailAddress(auth.email)) return res.status(400).json({ error: 'Your admin account has no email address to send the test to.' });

    let from: string | undefined;
    if (typeof req.body?.from === 'string' && req.body.from.trim()) {
      const r = normalizeMailValue(mailField('mail.from.default')!, req.body.from);
      if ('error' in r) return res.status(400).json({ error: r.error });
      from = r.value;
    }

    if (hit(TEST_LIMIT, auth.uid).limited) {
      return res.status(429).json({ error: "You've sent a lot of test emails. Wait a few minutes and try again." });
    }

    const message = renderEmail(mailTestEmail({ kind }), await supportEmail());

    try {
      const info = await sendMail(kind, { to: auth.email!, subject: message.subject, html: message.html, text: message.text, ...(from ? { from } : {}) });
      await audit(req, auth, 'mail.test', { type: 'Setting', id: `mail.from.${kind}` }, { after: { from: from ?? null, ok: true } });
      return res.json({ ok: true, to: auth.email, messageId: info?.messageId ?? null });
    } catch (e: any) {
      const detail = String(e?.response || e?.message || 'Unknown error').slice(0, 300).replace(/[.\s]+$/, '');
      const hint = e?.responseCode === 553 || /553|not allowed/i.test(detail)
        ? ' The mail server refused this sender: add it as a "Send mail as" alias of the SMTP mailbox in Zoho, or use that mailbox.'
        : '';
      return res.status(502).json({ error: `The test email was not sent. ${detail}.${hint}` });
    }
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin mail test error', "We couldn't send the test email. Please try again."));
  }
}));
