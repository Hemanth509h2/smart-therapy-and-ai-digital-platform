'use client';

// "New password" + "Confirm" fields with a show/hide toggle and live checks.
// Shared by /reset-password and the Google set-password dialog so both look
// and behave the same, and match the sign-in form's fields.

import React, { useState } from 'react';
import { Check, Eye, EyeOff, TriangleAlert } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { passwordPolicyError, passwordRules, MAX_PASSWORD, type PasswordContext } from '@/lib/passwordPolicy';

// White text on the sage button: #835C3A (light) is 5.9:1; dark mode's sage is
// too light for white text, so it gets a deeper shade (also 5.9:1).
export const PRIMARY_BTN =
  'h-11 w-full rounded-xl text-[15px] font-semibold text-white bg-[var(--sage)] hover:opacity-90 dark:bg-[#7a5f40]';

const FIELD_STYLE: React.CSSProperties = { background: 'var(--glass-bg)', borderColor: 'var(--glass-border)', color: 'var(--ink)' };
const FIELD_CLASS = 'h-11 rounded-xl border text-[15px] focus-visible:ring-[var(--sage)]/40';

/** Whether the pair is ready to submit (lib/passwordPolicy.ts has the rules). */
export function passwordProblem(password: string, confirm: string, ctx: PasswordContext = {}): string | null {
  const weak = passwordPolicyError(password, ctx);
  if (weak) return weak;
  if (password !== confirm) return "The two passwords don't match.";
  return null;
}

export function NewPasswordFields({
  idPrefix,
  password,
  confirm,
  onPassword,
  onConfirm,
  autoFocus,
  context,
}: {
  idPrefix: string;
  /** The account's email and name, so the password can't contain them. */
  context?: PasswordContext;
  password: string;
  confirm: string;
  onPassword: (v: string) => void;
  onConfirm: (v: string) => void;
  autoFocus?: boolean;
}) {
  const [show, setShow] = useState(false);
  const rulesId = `${idPrefix}-rules`;
  const type = show ? 'text' : 'password';

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-new`} className="font-medium" style={{ color: 'var(--ink)' }}>
          New password
        </Label>
        <div className="relative">
          <Input
            id={`${idPrefix}-new`}
            type={type}
            autoComplete="new-password"
            value={password}
            onChange={(e) => onPassword(e.target.value)}
            required
            autoFocus={autoFocus}
            maxLength={MAX_PASSWORD}
            aria-describedby={rulesId}
            className={`${FIELD_CLASS} pr-11`}
            style={FIELD_STYLE}
          />
          <button
            type="button"
            onClick={() => setShow((s) => !s)}
            className="absolute inset-y-0 right-0 flex w-11 items-center justify-center rounded-r-xl hover:opacity-80"
            style={{ color: 'var(--ink-muted)' }}
            aria-label={show ? 'Hide passwords' : 'Show passwords'}
            aria-pressed={show}
          >
            {show ? <EyeOff className="h-[18px] w-[18px]" /> : <Eye className="h-[18px] w-[18px]" />}
          </button>
        </div>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-confirm`} className="font-medium" style={{ color: 'var(--ink)' }}>
          Confirm new password
        </Label>
        <Input
          id={`${idPrefix}-confirm`}
          type={type}
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => onConfirm(e.target.value)}
          required
          maxLength={MAX_PASSWORD}
          aria-describedby={rulesId}
          className={FIELD_CLASS}
          style={FIELD_STYLE}
        />
      </div>

      <PasswordChecklist id={rulesId} password={password} context={context} confirm={confirm} />
    </div>
  );
}

/** Live list of the password rules, ticked as each one is met. */
export function PasswordChecklist({
  id,
  password,
  context,
  confirm,
}: {
  id: string;
  password: string;
  context?: PasswordContext;
  /** Pass the confirm field's value to add a "Both passwords match" line. */
  confirm?: string;
}) {
  return (
    <ul id={id} className="space-y-1.5 text-[13px]" aria-live="polite">
      {passwordRules(password, context).map((r) => (
        <Rule key={r.id} ok={r.ok}>{r.label}</Rule>
      ))}
      {confirm !== undefined && <Rule ok={confirm.length > 0 && password === confirm}>Both passwords match</Rule>}
    </ul>
  );
}

function Rule({ ok, children }: { ok: boolean; children: React.ReactNode }) {
  return (
    <li
      className={`flex items-center gap-2 transition-colors ${ok ? 'text-emerald-700 dark:text-emerald-400' : ''}`}
      style={ok ? undefined : { color: 'var(--ink-muted)' }}
    >
      <span
        aria-hidden
        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${ok ? 'border-transparent bg-emerald-600 text-white dark:bg-emerald-500' : ''}`}
        style={ok ? undefined : { borderColor: 'var(--glass-border)' }}
      >
        {ok && <Check className="h-3 w-3" strokeWidth={3} />}
      </span>
      {children}
      <span className="sr-only">{ok ? ' (done)' : ' (not yet)'}</span>
    </li>
  );
}

export function FormError({ children }: { children: React.ReactNode }) {
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-xl border border-red-300 bg-red-50 px-3 py-2.5 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"
    >
      <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
      <span>{children}</span>
    </div>
  );
}
