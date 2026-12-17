// Admin portal navigation, shared by the STAAD shell (components/staad/Shell)
// and the legacy sidebar. Each item lists the permission it needs; items the
// signed-in admin's role can't use are hidden (the backend enforces it anyway).
import {
  Boxes,
  Gauge,
  Inbox,
  Layers,
  LayoutDashboard,
  Settings,
  Shield,
  TicketPercent,
  UserCog,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { adminRoleOf, canAdmin, type AdminPermission } from '@/lib/adminRoles';

interface AdminNavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  permission?: AdminPermission;
}

interface AdminTab {
  href: string;
  label: string;
  permission?: AdminPermission;
}

// Related pages share one sidebar entry and show tabs at the top of each page
// (AdminPage). Each page keeps its own address, so links to it still work.
interface AdminNavGroup {
  label: string;
  icon: LucideIcon;
  tabs: AdminTab[];
}

const ADMIN_GROUPS: AdminNavGroup[] = [
  {
    label: 'People & sessions',
    icon: Users,
    tabs: [
      { href: '/admin/professionals', label: 'Professionals', permission: 'people.read' },
      { href: '/admin/clients', label: 'Clients', permission: 'people.read' },
      { href: '/admin/sessions', label: 'Sessions', permission: 'people.read' },
    ],
  },
  {
    label: 'Plans & subscriptions',
    icon: Layers,
    tabs: [
      { href: '/admin/plans', label: 'Plans', permission: 'billing.read' },
      { href: '/admin/subscriptions', label: 'Subscriptions', permission: 'billing.read' },
    ],
  },
  {
    label: 'Coupons & offers',
    icon: TicketPercent,
    tabs: [
      { href: '/admin/coupons', label: 'Coupons', permission: 'billing.read' },
      { href: '/admin/offers', label: 'Offers', permission: 'billing.read' },
      { href: '/admin/trial', label: 'Free trial', permission: 'billing.read' },
    ],
  },
  {
    label: 'Support & messages',
    icon: Inbox,
    tabs: [
      { href: '/admin/support', label: 'Support inbox', permission: 'support' },
      { href: '/admin/feedback', label: 'Bugs & feedback', permission: 'support' },
      { href: '/admin/messages', label: 'Messages', permission: 'support' },
    ],
  },
  {
    label: 'Usage & reports',
    icon: Gauge,
    tabs: [
      { href: '/admin/usage', label: 'Usage & cost', permission: 'people.read' },
      { href: '/admin/reports', label: 'Reports & exports', permission: 'people.read' },
    ],
  },
  {
    label: 'Settings',
    icon: Settings,
    tabs: [
      { href: '/admin/settings', label: 'Settings', permission: 'settings' },
      { href: '/admin/mail', label: 'Mail', permission: 'settings' },
      { href: '/admin/health', label: 'System health', permission: 'settings' },
      { href: '/admin/hosting', label: 'Database & hosting', permission: 'settings' },
    ],
  },
  {
    label: 'Admins & audit',
    icon: Shield,
    tabs: [
      { href: '/admin/admins', label: 'Admins', permission: 'admins.manage' },
      { href: '/admin/audit', label: 'Audit log', permission: 'audit.read' },
    ],
  },
];

const GROUP_ENTRY = (g: AdminNavGroup) => `group:${g.label}`;

// Group entries ('group:…') are filled in from ADMIN_GROUPS by adminNavFor.
const ADMIN_NAV: (AdminNavItem | string)[] = [
  { href: '/admin', label: 'Dashboard', icon: LayoutDashboard },
  GROUP_ENTRY(ADMIN_GROUPS[0]), // People & sessions
  GROUP_ENTRY(ADMIN_GROUPS[1]), // Plans & subscriptions
  GROUP_ENTRY(ADMIN_GROUPS[2]), // Coupons & offers
  GROUP_ENTRY(ADMIN_GROUPS[3]), // Support & messages
  GROUP_ENTRY(ADMIN_GROUPS[4]), // Usage & reports
  { href: '/admin/modules', label: 'Module library', icon: Boxes, permission: 'content' },
  GROUP_ENTRY(ADMIN_GROUPS[5]), // Settings
  GROUP_ENTRY(ADMIN_GROUPS[6]), // Admins & audit
  { href: '/admin/profile', label: 'My profile', icon: UserCog },
];

export interface AdminNavEntry {
  href: string;
  label: string;
  icon: LucideIcon;
  /** Every page this entry stands for (a group's tabs); else just href. */
  match: string[];
}

/** Sidebar entries the signed-in admin's role can use. A group links to its
 *  first permitted tab and is hidden when none is permitted. */
export function adminNavFor(profile: any): AdminNavEntry[] {
  const role = adminRoleOf(profile);
  const allowed = (p?: AdminPermission) => !p || canAdmin(role, p);
  const out: AdminNavEntry[] = [];
  for (const item of ADMIN_NAV) {
    if (typeof item === 'string') {
      const group = ADMIN_GROUPS.find((g) => GROUP_ENTRY(g) === item)!;
      const tabs = group.tabs.filter((t) => allowed(t.permission));
      if (tabs.length) out.push({ href: tabs[0].href, label: group.label, icon: group.icon, match: tabs.map((t) => t.href) });
    } else if (allowed(item.permission)) {
      out.push({ href: item.href, label: item.label, icon: item.icon, match: [item.href] });
    }
  }
  return out;
}

/** The tabs to show on `pathname` when it is one of a group's pages (not on
 *  its detail sub-pages, which have a back link), else null. */
export function adminTabsFor(profile: any, pathname: string): AdminTab[] | null {
  const group = ADMIN_GROUPS.find((g) => g.tabs.some((t) => t.href === pathname));
  if (!group) return null;
  const role = adminRoleOf(profile);
  const tabs = group.tabs.filter((t) => !t.permission || canAdmin(role, t.permission));
  return tabs.length > 1 ? tabs : null;
}
