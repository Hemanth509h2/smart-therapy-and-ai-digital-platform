// Admin side of top-ups (lib/billing/topUps.ts): the packs therapists can buy
// (admin Plans page) and the requests to approve while
// 'billing.topUpApprovalBeforePayment' is on (admin Subscriptions page).
import { Router } from 'express';
import { appDb } from '@/lib/core/db';
import { requireAdmin } from '@/lib/http/apiAuth';
import { audit } from '@/lib/admin/audit';
import { errorResponse } from '@/lib/http/apiError';
import { handle, send } from '@/lib/http/reply';
import { optStr, reqStr } from '@/lib/http/validate';
import { isTopUpKind, topUpLabel } from '@/lib/billing/topUps';
import { deliver, notify } from '@/lib/email/notify';
import { topUpApprovedEmail, topUpDeclinedEmail } from '@/lib/email/templates';
import { emailForUser } from '@/lib/email/recipients';

export const router = Router();

function parseInt_(v: unknown, label: string, min: number, max: number): number | string {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) return `${label} must be a whole number from ${min.toLocaleString('en-IN')} to ${max.toLocaleString('en-IN')}.`;
  return n;
}

/** Validated pack fields from a body; `partial` for PATCH. */
function parsePack(body: any, partial: boolean) {
  const data: Record<string, unknown> = {};
  if (!partial || body.kind !== undefined) {
    if (!isTopUpKind(body.kind)) return 'Choose what the top-up adds: sessions, clients or AI reports.';
    data.kind = body.kind;
  }
  if (!partial || body.amount !== undefined) {
    const n = parseInt_(body.amount, 'The amount', 1, 10_000);
    if (typeof n === 'string') return n;
    data.amount = n;
  }
  if (!partial || body.price !== undefined) {
    const n = parseInt_(body.price, 'The price (₹)', 1, 1_00_000);
    if (typeof n === 'string') return n;
    data.price = n;
  }
  if (body.name !== undefined) data.name = optStr(body.name, 'The name', 80)?.trim() || null;
  if (body.isActive !== undefined) data.isActive = Boolean(body.isActive);
  if (body.sortOrder !== undefined) data.sortOrder = Number(body.sortOrder) || 0;
  return data;
}

// GET /api/admin/top-up-packs — every pack, with how many of it are in use now.
router.get('/admin/top-up-packs', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'billing.read');
    if (!auth.ok) return send(res, auth.response);
    const [packs, sold] = await Promise.all([
      appDb.topUpPack.findMany({ orderBy: [{ kind: 'asc' }, { sortOrder: 'asc' }, { price: 'asc' }] }),
      appDb.topUp.groupBy({ by: ['packId'], where: { status: 'ACTIVE', expiresAt: { gt: new Date() } }, _count: { _all: true } }),
    ]);
    return res.json({
      packs: packs.map((p) => ({
        ...p,
        label: topUpLabel(p.kind, p.amount),
        soldCount: sold.find((s) => s.packId === p.id)?._count._all ?? 0,
      })),
    });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin top-up packs GET error'));
  }
}));

// POST /api/admin/top-up-packs — body { kind, amount, price, name?, isActive?, sortOrder? }
router.post('/admin/top-up-packs', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'billing.write');
    if (!auth.ok) return send(res, auth.response);
    const data = parsePack(req.body ?? {}, false);
    if (typeof data === 'string') return res.status(400).json({ error: data });
    const pack = await appDb.topUpPack.create({ data: data as any });
    await audit(req, auth, 'topup_pack.create', { type: 'TopUpPack', id: pack.id }, { after: pack });
    return res.json({ pack });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin top-up packs POST error'));
  }
}));

// PATCH /api/admin/top-up-packs/:id — any of the POST fields. Top-ups already
// bought keep the amount and price they were bought at.
router.patch('/admin/top-up-packs/:id', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'billing.write');
    if (!auth.ok) return send(res, auth.response);
    const id = reqStr(req.params.id, 'The pack', 100);
    const before = await appDb.topUpPack.findUnique({ where: { id } });
    if (!before) return res.status(404).json({ error: "We couldn't find this top-up pack. Refresh the page." });
    const data = parsePack(req.body ?? {}, true);
    if (typeof data === 'string') return res.status(400).json({ error: data });
    const pack = await appDb.topUpPack.update({ where: { id }, data });
    await audit(req, auth, 'topup_pack.update', { type: 'TopUpPack', id }, { before, after: pack });
    return res.json({ pack });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin top-up packs PATCH error'));
  }
}));

// DELETE /api/admin/top-up-packs/:id — removes the pack from sale for good.
// Top-ups already bought or requested with it are kept.
router.delete('/admin/top-up-packs/:id', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'billing.write');
    if (!auth.ok) return send(res, auth.response);
    const id = reqStr(req.params.id, 'The pack', 100);
    const before = await appDb.topUpPack.findUnique({ where: { id } });
    if (!before) return res.status(404).json({ error: "We couldn't find this top-up pack. Refresh the page." });
    await appDb.topUpPack.delete({ where: { id } });
    await audit(req, auth, 'topup_pack.delete', { type: 'TopUpPack', id }, { before });
    return res.json({ success: true });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin top-up packs DELETE error'));
  }
}));

// GET /api/admin/top-ups — open requests (PENDING, AWAITING_PAYMENT) and the
// 50 most recent purchases, with therapist names.
router.get('/admin/top-ups', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'billing.read');
    if (!auth.ok) return send(res, auth.response);
    const include = { therapist: { select: { id: true, firstName: true, lastName: true } } } as const;
    const [requests, recent] = await Promise.all([
      appDb.topUp.findMany({ where: { status: { in: ['PENDING', 'AWAITING_PAYMENT'] } }, orderBy: { createdAt: 'asc' }, include }),
      appDb.topUp.findMany({ where: { status: 'ACTIVE' }, orderBy: { activatedAt: 'desc' }, take: 50, include }),
    ]);
    const row = (t: (typeof requests)[number]) => ({
      id: t.id,
      therapistId: t.therapistId,
      therapistName: `${t.therapist.firstName} ${t.therapist.lastName}`.trim(),
      kind: t.kind,
      amount: t.amount,
      price: t.price,
      label: topUpLabel(t.kind, t.amount),
      status: t.status,
      note: t.note,
      createdAt: t.createdAt,
      activatedAt: t.activatedAt,
      expiresAt: t.expiresAt,
    });
    return res.json({ requests: requests.map(row), recent: recent.map(row) });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin top-ups GET error'));
  }
}));

// POST /api/admin/top-ups/:id — body { action: 'approve' | 'reject' }.
// Approve: PENDING → AWAITING_PAYMENT at the requested price; the top-up
// starts when the therapist pays. Reject also revokes an unpaid approval.
router.post('/admin/top-ups/:id', handle(async (req, res) => {
  try {
    const auth = await requireAdmin(req, 'billing.write');
    if (!auth.ok) return send(res, auth.response);
    const id = reqStr(req.params.id, 'The top-up', 100);
    const action = req.body?.action;
    if (action !== 'approve' && action !== 'reject') {
      return res.status(400).json({ error: "We couldn't tell what to do. Refresh the page and try again." });
    }
    const t = await appDb.topUp.findUnique({ where: { id }, include: { therapist: { select: { userId: true, firstName: true } } } });
    if (!t) return res.status(404).json({ error: "We couldn't find this top-up request. The professional may have withdrawn it." });

    const to = action === 'approve' ? 'AWAITING_PAYMENT' : 'REJECTED';
    // Conditional, so a payment or withdrawal at the same moment wins.
    const { count } = await appDb.topUp.updateMany({
      where: { id, status: action === 'approve' ? 'PENDING' : { in: ['PENDING', 'AWAITING_PAYMENT'] } },
      data: { status: to, reviewedAt: new Date() },
    });
    if (!count) return res.status(409).json({ error: 'This top-up request has already been reviewed, paid or withdrawn. Refresh the page.' });
    await audit(req, auth, `topup.${action}`, { type: 'TopUp', id }, { before: { status: t.status }, after: { status: to } });

    const label = topUpLabel(t.kind, t.amount);
    const email = await emailForUser(t.therapist.userId);
    await deliver(notify('billing', email, action === 'approve'
      ? topUpApprovedEmail({ firstName: t.therapist.firstName, label, price: t.price })
      : topUpDeclinedEmail({ firstName: t.therapist.firstName, label })));
    return res.json({ success: true });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Admin top-up review error'));
  }
}));
