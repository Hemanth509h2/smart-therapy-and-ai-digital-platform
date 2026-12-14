// Top-ups: extra sessions, clients, AI reports or transcription minutes a therapist buys when they
// reach a plan limit. Backend: backend-express/src/lib/billing/topUps.ts,
// routes/top-ups.ts and POST /api/payments/cashfree/top-up.
import { apiFetchCached } from '@/lib/api';
import { apiErrorMessage } from '@/lib/apiError';

import type { OfferView } from '@/lib/offers';

export type TopUpKind = 'SESSIONS' | 'CLIENTS' | 'AI_REPORTS' | 'STT_MINUTES';
export type LimitName = 'clients' | 'sessions' | 'aiReports' | 'sttMinutes';

export const TOP_UP_KINDS: TopUpKind[] = ['SESSIONS', 'CLIENTS', 'AI_REPORTS', 'STT_MINUTES'];

export const KIND_OF_LIMIT: Record<LimitName, TopUpKind> = {
  clients: 'CLIENTS',
  sessions: 'SESSIONS',
  aiReports: 'AI_REPORTS',
  sttMinutes: 'STT_MINUTES',
};

export const KIND_TITLE: Record<TopUpKind, string> = {
  SESSIONS: 'Extra sessions',
  CLIENTS: 'Extra clients',
  AI_REPORTS: 'Extra AI reports',
  STT_MINUTES: 'Extra transcription minutes',
};

/** Singular / plural unit, for "₹2 per minute" and custom amounts. */
export const KIND_UNIT: Record<TopUpKind, [string, string]> = {
  SESSIONS: ['session', 'sessions'],
  CLIENTS: ['client', 'clients'],
  AI_REPORTS: ['AI report', 'AI reports'],
  STT_MINUTES: ['minute', 'minutes'],
};

export const KIND_EXPIRY_NOTE: Record<TopUpKind, string> = {
  SESSIONS: 'Extra sessions are for this calendar month and end on the 1st.',
  CLIENTS: 'Extra clients last until your current plan term ends.',
  AI_REPORTS: 'Extra AI reports are for this calendar month and end on the 1st.',
  STT_MINUTES: 'Extra transcription minutes are for this calendar month and end on the 1st.',
};

export interface TopUpPack {
  id: string;
  kind: TopUpKind;
  amount: number;
  /** After any running sale offer; listPrice is before it. */
  price: number;
  listPrice?: number;
  offerName?: string | null;
  offerEndsAt?: string | null;
  name: string | null;
  label: string;
}

export interface TopUpRow {
  id: string;
  kind: TopUpKind;
  amount: number;
  price: number;
  listPrice?: number | null;
  offerName?: string | null;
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
  /** `custom`: a custom amount can be bought at customRates[kind] per unit. */
  kinds: Record<TopUpKind, { available: boolean; custom?: boolean; reason: string | null; expiresAt: string | null }>;
  customRates?: Record<TopUpKind, number>;
  customMax?: Record<TopUpKind, number>;
  ttsIncluded?: boolean;
  /** Running sale offers on top-ups, for pricing custom amounts. */
  offers?: OfferView[];
  packs: TopUpPack[];
  active: TopUpRow[];
  requests: TopUpRow[];
}

export async function fetchTopUps(): Promise<TopUpState> {
  const res = await apiFetchCached('/api/top-ups');
  if (!res.ok) throw new Error(await apiErrorMessage(res, 'load the top-ups'));
  return res.json();
}

/** The last day a top-up ending at `expiresAt` (an exclusive instant) can be used. */
export function lastDay(expiresAt: string | Date): Date {
  return new Date(new Date(expiresAt).getTime() - 1);
}

/** Whole rupees for a custom amount (same rounding as the backend). */
export function customTopUpPrice(rate: number, amount: number): number {
  return Math.max(1, Math.ceil(rate * amount));
}
