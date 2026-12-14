import type { Request } from 'express';
import type { AdminRole } from '.prisma/app-client';
import { appDb, prisma } from '@/lib/core/db';
import { can, type AdminPermission } from '@/lib/admin/adminRoles';
import { audit } from '@/lib/admin/audit';
import { logPath } from '@/lib/http/reply';

/**
 * Admin override for the routes therapists and clients use on their own
 * records (notes, bookings, invites, sessions, plans, usage). Call it only
 * after the caller turned out NOT to own the record: it lets an admin through
 * when their admin role has `permission`, and records the access in the admin
 * audit log (AuditLog) under `action`.
 *
 * Use 'phi.read' for anything that returns clinical data or client records
 * (audited as phi.reveal, like /api/admin/therapists/:id/phi), and the
 * matching write permission for actions taken on a professional's behalf.
 * Any other admin (e.g. CONTENT or BILLING without phi.read) gets false, the
 * same answer as a non-admin.
 */
export async function adminOverride(
  req: Request,
  actor: { uid: string; email?: string | null },
  permission: AdminPermission,
  action: string,
  target: { type: string; id?: string | null },
  detail: Record<string, unknown> = {}
): Promise<boolean> {
  const [user, admin] = await Promise.all([
    prisma.user.findUnique({ where: { id: actor.uid }, select: { role: true } }),
    appDb.profileAdmin.findUnique({ where: { userId: actor.uid }, select: { adminRole: true } }),
  ]);
  if (user?.role !== 'ADMIN') return false;
  // Admins created before roles existed have no ProfileAdmin row: treat as
  // SUPER_ADMIN, matching requireAdmin and the column default.
  const adminRole: AdminRole = admin?.adminRole ?? 'SUPER_ADMIN';
  if (!can(adminRole, permission)) {
    console.warn(`[auth] 403 ${logPath(req)} — admin ${actor.uid} (${adminRole}) lacks ${permission}`);
    return false;
  }
  await audit(req, actor, action, target, {
    after: { via: `${req.method} ${req.baseUrl}${typeof req.route?.path === 'string' ? req.route.path : ''}`, adminRole, ...detail },
  });
  return true;
}
