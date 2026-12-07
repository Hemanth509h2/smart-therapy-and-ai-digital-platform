// Top-ups: extra sessions, clients or AI reports a therapist buys when they
// reach a plan limit. Backend: backend-express/src/lib/billing/topUps.ts,
// routes/top-ups.ts and POST /api/payments/cashfree/top-up.
import { apiFetch } from '@/lib/api';
import { apiErrorMessage } from '@/lib/apiError';

export type TopUpKind = 'SESSIONS' | 'CLIENTS' | 'AI_REPORTS';
export type LimitName = 'clients' | 'sessions' | 'aiReports';

export const KIND_OF_LIMIT: Record<LimitName, TopUpKind> = { clients: 'CLIENTS', sessions: 'SESSIONS', aiReports: 'AI_REPORTS' };

export const KIND_TITLE: Record<TopUpKind, string> = {
  SESSIONS: 'Extra sessions',
  CLIENTS: 'Extra clients',
  AI_REPORTS: 'Extra AI reports',
};

export const KIND_EXPIRY_NOTE: Record<TopUpKind, string> = {
  SESSIONS: 'Extra sessions are for this calendar month and end on the 1st.',
  CLIENTS: 'Extra clients last until your current plan term ends.',
  AI_REPORTS: 'Extra AI reports are for this calendar month and end on the 1st.',
};

export interface TopUpPack {
  id: string;
  kind: TopUpKind;
  amount: number;
  price: number;
  name: string | null;
  label: string;
}

export interface TopUpRow {
  id: string;
  kind: TopUpKind;
  amount: number;
  price: number;
  label: string;
  status: 'PENDING' | 'AWAITING_PAYMENT' | 'ACTIVE' | 'REJECTED' | 'CANCELLED';
  activatedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
}

export interface TopUpState {
  approvalRequired: boolean;
  planName: string | null;
  limits: Record<LimitName, number | null> | null;
  usage: Record<LimitName, number>;
  kinds: Record<TopUpKind, { available: boolean; reason: string | null; expiresAt: string | null }>;
  packs: TopUpPack[];
  active: TopUpRow[];
  requests: TopUpRow[];
}

export async function fetchTopUps(): Promise<TopUpState> {
  const res = await apiFetch('/api/top-ups');
  if (!res.ok) throw new Error(await apiErrorMessage(res, 'load the top-ups'));
  return res.json();
}

/** The last day a top-up ending at `expiresAt` (an exclusive instant) can be used. */
export function lastDay(expiresAt: string | Date): Date {
  return new Date(new Date(expiresAt).getTime() - 1);
}
