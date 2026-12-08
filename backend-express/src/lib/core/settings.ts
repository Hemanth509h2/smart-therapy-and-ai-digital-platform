// Admin-editable app settings, stored in the Setting table. Every key has a
// default here, so code can read a setting before any admin has saved it.
import { appDb } from '@/lib/core/db';

export const SETTING_DEFAULTS = {
  'features.aiInsights': true,
  'features.transcription': true,
  // Therapists request a plan (with any coupon), an admin approves it, then
  // they pay. Off: they pay at once. A ₹0 total never goes to Cashfree.
  'billing.approvalBeforePayment': true,
  // Top-ups (extra sessions, clients, AI reports): on, an admin approves each
  // request before the therapist pays; off, they pay at once.
  'billing.topUpApprovalBeforePayment': false,
  // Custom plans a therapist builds on the Plans page: INR per month for each
  // unit they pick. Off until switched on (and the rates set) by an admin.
  'billing.customPlan.enabled': false,
  'billing.customPlan.baseMonthlyInr': 0,
  'billing.customPlan.sessionInr': 0, // per session a month
  'billing.customPlan.clientInr': 0, // per active client
  'billing.customPlan.aiReportInr': 0, // per AI session report a month
  'billing.customPlan.sttMinuteInr': 0, // per transcription minute a month
  'billing.customPlan.ttsMonthlyInr': 0, // voice (text-to-speech) per month
  // Custom-amount top-ups: INR per unit; 0 = the therapist can't pick their
  // own amount of that kind (packs still apply).
  'billing.customTopUp.sessionInr': 0,
  'billing.customTopUp.clientInr': 0,
  'billing.customTopUp.aiReportInr': 0,
  'billing.customTopUp.sttMinuteInr': 0,
  'retention.transcriptHours': 24,
  'support.email': 'om.cofounder@staad.in',
  // INR cost estimates for the Usage page.
  'costs.aiAnalysisInr': 1.5,
  'costs.transcriptionMinuteInr': 0.5,
  'costs.aiReportInr': 5,
  'costs.videoMinuteInr': 0.25, // per session minute, all participants together
  'usage.alertMonthlyAnalyses': 500,
  // Fixed monthly bills (INR), added to platform totals on the Usage page.
  'costs.hostingMonthlyInr': 0,
  'costs.databaseMonthlyInr': 0,
  // Storage included in each database's plan, for the "% used" bars.
  'limits.appDbMb': 512,
  'limits.hipaaDbMb': 10240,
} as const;

export type SettingKey = keyof typeof SETTING_DEFAULTS;
export type Settings = { -readonly [K in SettingKey]: (typeof SETTING_DEFAULTS)[K] extends boolean ? boolean : (typeof SETTING_DEFAULTS)[K] extends number ? number : string };

export function isSettingKey(key: string): key is SettingKey {
  return key in SETTING_DEFAULTS;
}

// Settings are read on many requests (feature switches, billing approval,
// support address) but change rarely, so each server instance keeps them for
// SETTINGS_TTL_MS. A save on this instance clears the copy at once; other
// instances pick the change up within the TTL.
const SETTINGS_TTL_MS = 30_000;
// Only the resolved value is kept, never a pending promise: on Workers a
// query belongs to the request that started it, so another request must not
// await it. A miss just reads the table again.
let cached: { at: number; value: Settings } | null = null;

export async function getSettings(): Promise<Settings> {
  if (cached && Date.now() - cached.at < SETTINGS_TTL_MS) return cached.value;
  const rows = await appDb.setting.findMany();
  const out: Record<string, unknown> = { ...SETTING_DEFAULTS };
  for (const r of rows) if (isSettingKey(r.key)) out[r.key] = r.value;
  cached = { at: Date.now(), value: out as Settings };
  return cached.value;
}

/** Call after writing to the Setting table so this instance re-reads it. */
export function clearSettingsCache() {
  cached = null;
}

export async function getSetting<K extends SettingKey>(key: K): Promise<Settings[K]> {
  const all = await getSettings().catch(() => null);
  return (all?.[key] ?? SETTING_DEFAULTS[key]) as Settings[K];
}

// Coerce an incoming value to the default's type; returns undefined if invalid.
export function coerceSetting(key: SettingKey, value: unknown): string | number | boolean | undefined {
  const def = SETTING_DEFAULTS[key];
  if (typeof def === 'boolean') return typeof value === 'boolean' ? value : undefined;
  if (typeof def === 'number') {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  }
  return typeof value === 'string' ? value.trim().slice(0, 500) : undefined;
}
