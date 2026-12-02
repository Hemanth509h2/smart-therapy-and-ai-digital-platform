'use client';

import { useEffect, useState } from 'react';
import { Copy, MessageCircle } from 'lucide-react';
import { Btn, Checkbox, Field, Input, Modal } from '@/components/admin/kit';
import { adminFetch } from '@/lib/adminApi';
import { whatsappLink } from '@/lib/whatsapp';
import { caughtErrorMessage } from '@/lib/apiError';
import { toast } from '@/components/practice/ui';
import { PasswordChecklist } from '@/components/auth/NewPasswordFields';
import { MAX_PASSWORD, passwordPolicyError } from '@/lib/passwordPolicy';

interface Created {
  professional: { id: string; userId: string; name: string; email: string };
  setupLink: string | null;
  emailed: boolean;
}

const blank = { firstName: '', lastName: '', email: '', phoneNumber: '', specialty: '', setPassword: false, password: '' };

/**
 * Creates a professional (therapist) account. By default the professional is
 * emailed a link to set their own password; the admin can set one instead.
 * The set-password link is then shown to copy or send on WhatsApp.
 */
export function AddProfessionalDialog({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (created: Created['professional']) => void;
}) {
  const [form, setForm] = useState(blank);
  const [busy, setBusy] = useState(false);
  // Set after creating, when there's a set-password link to share.
  const [pending, setPending] = useState<Created | null>(null);
  // The phone number entered, for the WhatsApp chat (the form is reset on open, not on create).
  const [phone, setPhone] = useState('');

  useEffect(() => {
    if (open) {
      setForm(blank);
      setPending(null);
    }
  }, [open]);

  const set = <K extends keyof typeof blank>(k: K, v: (typeof blank)[K]) => setForm((f) => ({ ...f, [k]: v }));

  const submit = async () => {
    const email = form.email.trim();
    if (!form.firstName.trim()) return void toast("Enter the professional's first name.", 'warning');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return void toast('Enter a valid email address.', 'warning');
    if (form.phoneNumber.replace(/\D/g, '').length < 10) return void toast('Enter a phone number with at least 10 digits.', 'warning');
    if (form.setPassword) {
      const weak = passwordPolicyError(form.password, { email, names: [form.firstName, form.lastName] });
      if (weak) return void toast(weak, 'warning');
    }

    setBusy(true);
    try {
      const res = await adminFetch<Created>('/api/admin/professionals', {
        method: 'POST',
        action: "create the professional's account",
        json: {
          firstName: form.firstName.trim(),
          lastName: form.lastName.trim(),
          email,
          phoneNumber: form.phoneNumber,
          specialty: form.specialty.split(',').map((s) => s.trim()).filter(Boolean),
          ...(form.setPassword ? { password: form.password } : {}),
        },
      });
      const name = res.professional.name || res.professional.email;
      onCreated(res.professional);
      if (form.setPassword) {
        toast(`${name}'s account was created. Share the password with them so they can sign in.`);
        onClose();
      } else if (res.emailed) {
        toast(`${name}'s account was created. We emailed ${res.professional.email} a link to set their password.`);
        // Keep the link up so it can go out on WhatsApp too.
        if (res.setupLink) { setPhone(form.phoneNumber); setPending(res); }
        else onClose();
      } else {
        // Account exists, but the link didn't go out: keep the dialog open with it.
        toast(
          res.setupLink
            ? `${name}'s account was created, but the email couldn't be sent. Send them the set-password link on WhatsApp or copy it.`
            : `${name}'s account was created, but we couldn't make a set-password link. They can use "Forgot password" on the sign-in page.`,
          'warning',
          { duration: 9000 }
        );
        if (res.setupLink) { setPhone(form.phoneNumber); setPending(res); }
        else onClose();
      }
    } catch (e) {
      toast(caughtErrorMessage(e, "create the professional's account"), 'error');
    } finally {
      setBusy(false);
    }
  };

  const copyLink = async () => {
    if (!pending?.setupLink) return;
    try {
      await navigator.clipboard.writeText(pending.setupLink);
      toast('Set-password link copied.');
    } catch {
      toast("Couldn't copy the link. Select it and copy it manually.", 'error');
    }
  };

  if (pending) {
    const signIn = `${window.location.origin}/auth`;
    const message = [
      `Hi ${pending.professional.name || 'there'},`,
      '',
      'Welcome to *STAAD*! Your professional account is ready.',
      '',
      '*1. Set your password*',
      pending.setupLink,
      'This link works once and expires soon. If it stops working, use "Forgot password" on the sign-in page.',
      '',
      '*2. Sign in*',
      signIn,
      `Email: ${pending.professional.email}`,
      '',
      '*3. Get started*',
      'Complete your profile, add your clients, and start or book sessions from your dashboard.',
      '',
      'Questions? Reply to this message.',
      '– Team STAAD',
    ].join('\n');
    return (
      <Modal
        open={open}
        onClose={onClose}
        title="Send the set-password link"
        description={
          pending.emailed
            ? `We emailed this link to ${pending.professional.email}. You can also send it on WhatsApp.`
            : `${pending.professional.name}'s account is ready. Send them this link so they can set a password, then sign in with ${pending.professional.email}.`
        }
        footer={
          <>
            <Btn variant="ghost" onClick={onClose}>Done</Btn>
            <Btn icon={<MessageCircle className="h-4 w-4" />} onClick={() => window.open(whatsappLink(message, phone), '_blank', 'noopener')}>
              Send on WhatsApp
            </Btn>
          </>
        }
      >
        <div className="flex gap-2">
          <Input readOnly value={pending.setupLink ?? ''} onFocus={(e) => e.currentTarget.select()} className="font-mono text-xs" />
          <Btn variant="ghost" icon={<Copy className="h-4 w-4" />} onClick={copyLink} aria-label="Copy link" />
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Add professional"
      description="Creates a therapist account. They can sign in once they've set a password."
      footer={
        <>
          <Btn variant="ghost" onClick={onClose}>Cancel</Btn>
          <Btn onClick={submit} loading={busy}>Create account</Btn>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-3">
        <Field label="First name">
          <Input value={form.firstName} onChange={(e) => set('firstName', e.target.value)} autoComplete="off" />
        </Field>
        <Field label="Last name">
          <Input value={form.lastName} onChange={(e) => set('lastName', e.target.value)} autoComplete="off" />
        </Field>
      </div>
      <Field label="Email" hint="They sign in with this email.">
        <Input type="email" value={form.email} onChange={(e) => set('email', e.target.value)} placeholder="name@example.com" autoComplete="off" />
      </Field>
      <Field label="Phone number" hint="Include the country code. 10 digits are treated as an Indian number.">
        <Input type="tel" value={form.phoneNumber} onChange={(e) => set('phoneNumber', e.target.value)} placeholder="+91 98765 43210" autoComplete="off" />
      </Field>
      <Field label="Specialties (optional)" hint="Separate with commas, e.g. ADHD, Autism, Dyslexia.">
        <Input value={form.specialty} onChange={(e) => set('specialty', e.target.value)} />
      </Field>
      <Checkbox checked={form.setPassword} onChange={(v) => set('setPassword', v)} label="Set a password now instead of emailing a link" />
      {form.setPassword && (
        <Field label="Password" hint="Share it with them securely.">
          <Input type="password" value={form.password} onChange={(e) => set('password', e.target.value)} autoComplete="new-password" maxLength={MAX_PASSWORD} aria-describedby="add-pro-password-rules" />
          <div className="pt-2">
            <PasswordChecklist
              id="add-pro-password-rules"
              password={form.password}
              context={{ email: form.email.trim(), names: [form.firstName, form.lastName] }}
            />
          </div>
        </Field>
      )}
    </Modal>
  );
}
