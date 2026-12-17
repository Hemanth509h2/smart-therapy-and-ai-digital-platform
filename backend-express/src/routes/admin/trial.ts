import { Router } from 'express';
import { appDb } from '@/lib/core/db';
import { requireAdmin } from '@/lib/http/apiAuth';
import { errorResponse } from '@/lib/http/apiError';
import { handle, send } from '@/lib/http/reply';
import { audit } from '@/lib/admin/audit';
import { SETTING_DEFAULTS, clearSettingsCache, getSettings, type SettingKey } from '@/lib/core/settings';
import { TRIAL_MONTHS } from '@/lib/billing/trial';

// Admin > Coupons & offers > Free trial: the three trial settings
// (lib/billing/trial.ts), kept with the other billing promotions rather than
// in Settings so billing admins manage them. Stored in the Setting table.

export const router = Router();

const KEYS = { enabled: 'billing.trial.enabled', days: 'billing.trial.days', planId: 'billing.trial.planId' } as const;
const MAX_DAYS = 365;

// GET /api/admin/trial — the settings, the paid plans a trial can give, and
// how many trials have been started and are running now.
router.get('/admin/trial', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'billing.read');
    if (!auth.ok) return send(res, auth.response);

    const now = new Date();
    const [settings, plans, started, active] = await Promise.all([
      getSettings(),
      appDb.plan.findMany({
        where: { deletedAt: null, ownerTherapistId: null, priceMonthly: { gt: 0 } },
        orderBy: [{ sortOrder: 'asc' }, { priceMonthly: 'asc' }],
        select: { id: true, name: true, priceMonthly: true, isActive: true },
      }),
      appDb.subscription.count({ where: { months: TRIAL_MONTHS } }),
      appDb.subscription.count({ where: { months: TRIAL_MONTHS, status: 'ACTIVE', currentPeriodEnd: { gt: now } } }),
    ]);

    return res.json({
      enabled: settings[KEYS.enabled],
      days: settings[KEYS.days],
      planId: settings[KEYS.planId],
      plans,
      stats: { started, active },
    });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin trial GET error', "We couldn't load the free trial settings. Please try again."));
  }
}));

// PUT /api/admin/trial — body { enabled: boolean, days: 1-365, planId }.
// Turning it on needs a paid catalog plan.
router.put('/admin/trial', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'billing.write');
    if (!auth.ok) return send(res, auth.response);

    const { enabled, days, planId } = req.body ?? {};
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'Choose whether the free trial is on or off.' });
    const days_ = Number(days);
    if (!Number.isInteger(days_) || days_ < 1 || days_ > MAX_DAYS) {
      return res.status(400).json({ error: `Enter a trial length from 1 to ${MAX_DAYS} days.` });
    }
    const planId_ = typeof planId === 'string' ? planId.trim() : '';
    if (planId_) {
      const plan = await appDb.plan.findUnique({ where: { id: planId_ }, select: { deletedAt: true, ownerTherapistId: true, priceMonthly: true } });
      if (!plan || plan.deletedAt || plan.ownerTherapistId || plan.priceMonthly <= 0) {
        return res.status(400).json({ error: 'Choose one of the paid plans for the trial.' });
      }
    } else if (enabled) {
      return res.status(400).json({ error: 'Choose the plan the free trial gives before turning it on.' });
    }

    const updates: { key: SettingKey; value: string | number | boolean }[] = [
      { key: KEYS.enabled, value: enabled },
      { key: KEYS.days, value: days_ },
      { key: KEYS.planId, value: planId_ },
    ];
    const existing = await appDb.setting.findMany({ where: { key: { in: updates.map((u) => u.key) } } });
    const before = new Map(existing.map((r) => [r.key, r.value]));
    const changed = updates.filter((u) => JSON.stringify(before.get(u.key) ?? SETTING_DEFAULTS[u.key]) !== JSON.stringify(u.value));
    if (changed.length) {
      const updatedBy = auth.email || auth.uid;
      await appDb.$transaction(
        changed.map((u) =>
          appDb.setting.upsert({ where: { key: u.key }, create: { key: u.key, value: u.value, updatedBy }, update: { value: u.value, updatedBy } })
        )
      );
      clearSettingsCache();
      for (const u of changed) {
        await audit(req, auth, 'setting.update', { type: 'Setting', id: u.key }, {
          before: { value: before.get(u.key) ?? SETTING_DEFAULTS[u.key] },
          after: { value: u.value },
        });
      }
    }
    return res.json({ ok: true, changed: changed.map((u) => u.key) });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin trial PUT error', "We couldn't save the free trial settings. Please try again."));
  }
}));
