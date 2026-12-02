import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { appDb } from '@/lib/core/db';
import { requireAdmin } from '@/lib/http/apiAuth';
import { audit } from '@/lib/admin/audit';
import { errorResponse } from '@/lib/http/apiError';
import { handle, send } from '@/lib/http/reply';

export const router = Router();

/**
 * The website banner: one notice (system alert, announcement or info) shown
 * at the top of every signed-in page and on the sign-in page, until an admin
 * removes it or its end time passes. Stored as one row of the Setting table
 * (key "site.banner"), so it needs no table of its own.
 *
 * Every publish gets a new id, so a banner people dismissed earlier shows
 * again when an admin changes it.
 */

const KEY = 'site.banner';
const TONES = ['alert', 'announcement', 'info'] as const;
type Tone = (typeof TONES)[number];

export interface Banner {
  id: string;
  tone: Tone;
  title: string | null;
  message: string;
  linkLabel: string | null;
  linkUrl: string | null;
  dismissible: boolean;
  endsAt: string | null; // ISO time; null = until removed
  updatedAt: string;
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** Links may be http(s) or a path on this site ("/plans"). */
function cleanLink(v: unknown): string | null | undefined {
  const s = str(v, 500);
  if (!s) return null;
  if (/^\/(?!\/)/.test(s)) return s;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

async function readBanner(): Promise<Banner | null> {
  const row = await appDb.setting.findUnique({ where: { key: KEY } });
  const b = row?.value as Banner | null | undefined;
  return b && typeof b === 'object' && typeof b.message === 'string' ? b : null;
}

const isLive = (b: Banner | null) => !!b && (!b.endsAt || new Date(b.endsAt).getTime() > Date.now());

// GET /api/banner — the live banner for the website, or null. Public: the
// sign-in page shows it too, and it holds nothing private.
router.get('/banner', handle(async (_req, res) => {
  try {
    const b = await readBanner();
    // Short cache: a new or removed banner reaches everyone within a minute.
    res.set('Cache-Control', 'public, max-age=60');
    return res.json({ banner: isLive(b) ? b : null });
  } catch (e: any) {
    return send(res, errorResponse(e, 'GET /api/banner failed', "We couldn't load the site notice."));
  }
}));

// GET /api/admin/banner — the stored banner (even when it has ended), for the editor.
router.get('/admin/banner', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'support');
    if (!auth.ok) return send(res, auth.response);
    res.set('Cache-Control', 'no-store');
    const b = await readBanner();
    return res.json({ banner: b, live: isLive(b) });
  } catch (e: any) {
    return send(res, errorResponse(e, 'GET /api/admin/banner failed', "We couldn't load the banner."));
  }
}));

// PUT /api/admin/banner { tone, title?, message, linkLabel?, linkUrl?, dismissible?, endsAt? } — publish or replace it.
router.put('/admin/banner', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'support');
    if (!auth.ok) return send(res, auth.response);

    const body = req.body ?? {};
    const tone = body.tone as Tone;
    if (!TONES.includes(tone)) return res.status(400).json({ error: 'Choose the kind of banner.' });
    const message = str(body.message, 300);
    if (!message) return res.status(400).json({ error: 'Write the banner message.' });
    const linkUrl = cleanLink(body.linkUrl);
    if (linkUrl === undefined) return res.status(400).json({ error: 'The link must start with https:// or with / for a page on STAAD.' });
    let endsAt: string | null = null;
    if (body.endsAt) {
      const t = new Date(String(body.endsAt));
      if (Number.isNaN(t.getTime())) return res.status(400).json({ error: 'The end time is not a valid date.' });
      if (t.getTime() <= Date.now()) return res.status(400).json({ error: 'The end time has already passed. Pick a later time, or leave it empty.' });
      endsAt = t.toISOString();
    }

    const before = await readBanner();
    const banner: Banner = {
      id: randomUUID(),
      tone,
      title: str(body.title, 80) || null,
      message,
      linkLabel: linkUrl ? str(body.linkLabel, 40) || 'Learn more' : null,
      linkUrl,
      dismissible: body.dismissible !== false,
      endsAt,
      updatedAt: new Date().toISOString(),
    };
    await appDb.setting.upsert({
      where: { key: KEY },
      create: { key: KEY, value: banner as any, updatedBy: auth.uid },
      update: { value: banner as any, updatedBy: auth.uid },
    });
    await audit(req, auth, 'banner.publish', { type: 'Banner', id: banner.id }, { before, after: banner });
    return res.json({ banner, live: true });
  } catch (e: any) {
    return send(res, errorResponse(e, 'PUT /api/admin/banner failed', "We couldn't publish the banner. Please try again."));
  }
}));

// DELETE /api/admin/banner — take the banner down.
router.delete('/admin/banner', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'support');
    if (!auth.ok) return send(res, auth.response);
    const before = await readBanner();
    await appDb.setting.deleteMany({ where: { key: KEY } });
    if (before) await audit(req, auth, 'banner.remove', { type: 'Banner', id: before.id }, { before });
    return res.json({ banner: null, live: false });
  } catch (e: any) {
    return send(res, errorResponse(e, 'DELETE /api/admin/banner failed', "We couldn't remove the banner. Please try again."));
  }
}));
