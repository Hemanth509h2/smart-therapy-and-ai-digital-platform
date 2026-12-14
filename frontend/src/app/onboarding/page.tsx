'use client';

import React, { useState, useEffect, Suspense } from 'react';
import { useAuthStore } from '@/store/useAuthStore';
import { useRouter, useSearchParams } from 'next/navigation';
import { signOut } from 'firebase/auth';
import { auth } from '@/lib/firebase';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { apiFetch } from '@/lib/api';
import { apiErrorMessage, caughtErrorMessage } from '@/lib/apiError';
import { toast } from '@/components/practice/ui';
import { LEGAL_VERSION } from '@/content/legal';
import { MultiSelect } from '@/components/ui/multi-select';

const SPECIALTY_OPTIONS = [
  'Psychiatrist',
  'Clinical Psychologist',
  'Rehabilitation Psychologist',
  'Counselling Psychologist',
  'Psychotherapist',
  'Non-Clinical Psychologist',
  'Behavioural Analyst',
  'Integrated Behaviour Health Counsellor',
  'Health Educator and Counsellor',
  'Psychiatric Social Worker',
  'Clinical Social Worker',
  'Mental Health Support Worker',
  'Other',
] as const;
// Ticking "Other" shows a text field; what's typed there is saved instead.
const OTHER_SPECIALTY = 'Other';

function OnboardingForm() {
  const { uid, email, setRoleAndProfile } = useAuthStore();
  const searchParams = useSearchParams();
  const inviteToken = searchParams.get('invite');
  const router = useRouter();

  // Therapist profile fields
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [specialty, setSpecialty] = useState<string[]>([]);
  const [otherSpecialty, setOtherSpecialty] = useState('');
  const otherSelected = specialty.includes(OTHER_SPECIALTY);
  const [phone, setPhone] = useState('');
  // Required: Privacy Policy + Terms (and 18+). Optional and separate:
  // marketing emails. Both start unticked, unless the user just ticked them on
  // the sign-up form (/auth), which leaves its choices in sessionStorage. They
  // are recorded on the server only when this form is submitted.
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [marketingOptIn, setMarketingOptIn] = useState(false);
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem('staad-signup-consent') || 'null');
      sessionStorage.removeItem('staad-signup-consent');
      if (saved?.terms === true) setAcceptedTerms(true);
      if (saved?.marketing === true) setMarketingOptIn(true);
    } catch {}
  }, []);

  const [loading, setLoading] = useState(false);
  // Shown under the phone field (not just a toast) when the number is
  // rejected, e.g. it already belongs to another account.
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  // Every page sends a signed-in account without a profile back here, so
  // signing out is the only way to switch to a different email or account.
  const handleSignOut = async () => {
    setSigningOut(true);
    try {
      await signOut(auth);
    } catch {
      toast('Could not sign out. Please try again.', 'error');
      setSigningOut(false);
      return;
    }
    router.replace('/auth');
  };

  // Patients don't have accounts any more: an old invite link goes to the guest join page.
  useEffect(() => {
    if (inviteToken) router.replace(`/join/${encodeURIComponent(inviteToken)}`);
  }, [inviteToken, router]);

  useEffect(() => {
    if (!uid) {
      router.push('/auth');
    }
  }, [uid, router]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!acceptedTerms) {
      toast('Please accept the Privacy Policy and Terms & Conditions to continue.', 'warning');
      return;
    }
    const customSpecialty = otherSpecialty.trim();
    if (otherSelected && !customSpecialty) {
      toast('Please type your specialty in the "Other" field.', 'warning');
      document.getElementById('specialty-other')?.focus();
      return;
    }
    const specialties = [
      ...specialty.filter((s) => s !== OTHER_SPECIALTY),
      ...(otherSelected ? [customSpecialty] : []),
    ];
    setLoading(true);
    setPhoneError(null);

    try {
      const response = await apiFetch('/api/users/profile', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          role: 'THERAPIST',
          firstName,
          lastName,
          specialty: specialties,
          phoneNumber: phone,
          acceptedTerms,
          termsVersion: LEGAL_VERSION,
          marketingOptIn,
        }),
      });

      if (response.status === 403) {
        // A new email-and-password account must confirm its email first:
        // /auth asks for the emailed code, then sends them back here.
        const body = await response.clone().json().catch(() => null);
        if (body?.code === 'EMAIL_NOT_VERIFIED') {
          toast(body.error, 'info');
          router.replace('/auth?verify=1');
          return;
        }
      }
      if (!response.ok) {
        const message = await apiErrorMessage(response, 'save your profile details');
        // 409 = phone number already registered; 400 = invalid number.
        if (response.status === 409 || /phone/i.test(message)) {
          setPhoneError(message);
          document.getElementById('phone')?.focus();
          return;
        }
        throw new Error(message);
      }

      const data = await response.json();
      setRoleAndProfile('THERAPIST', data.profile);
      toast('Profile created — welcome to STAAD.');
      router.push('/');
    } catch (err) {
      toast(caughtErrorMessage(err, 'save your profile details'), 'error');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center px-4 py-12" style={{ background: 'var(--page-bg)' }}>
      <Card className="w-full max-w-lg border shadow-[var(--glass-shadow)] rounded-2xl bg-white dark:bg-[#16221e]" style={{ borderColor: 'var(--glass-border)' }}>
        <CardHeader className="text-center pb-4">
          <CardTitle className="text-3xl font-bold" style={{ color: 'var(--ink)' }}>Complete Your Profile</CardTitle>
          <CardDescription className="font-medium" style={{ color: 'var(--ink-muted)' }}>
            Set up your therapist profile to start running sessions
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-6">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1">
                <Label htmlFor="firstName" className="font-medium" style={{ color: 'var(--ink-muted)' }}>First Name</Label>
                <Input
                  id="firstName"
                  value={firstName}
                  onChange={(e) => setFirstName(e.target.value)}
                  required
                  placeholder="John"
                  className="rounded-xl border"
                  style={{ background: 'var(--glass-bg)', borderColor: 'var(--glass-border)', color: 'var(--ink)' }}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="lastName" className="font-medium" style={{ color: 'var(--ink-muted)' }}>Last Name</Label>
                <Input
                  id="lastName"
                  value={lastName}
                  onChange={(e) => setLastName(e.target.value)}
                  placeholder="Doe"
                  className="rounded-xl border"
                  style={{ background: 'var(--glass-bg)', borderColor: 'var(--glass-border)', color: 'var(--ink)' }}
                />
              </div>
            </div>

            <div className="space-y-4 animate-fadeIn">
              {/* The account's sign-in email (from sign-up or Google); shown so the
                  doctor can confirm it, not editable here. */}
              <div className="space-y-1">
                <Label htmlFor="email" className="font-medium" style={{ color: 'var(--ink-muted)' }}>Email</Label>
                <Input
                  id="email"
                  type="email"
                  value={email ?? ''}
                  readOnly
                  aria-describedby="email-hint"
                  className="rounded-xl border"
                  style={{ background: 'var(--glass-bg)', borderColor: 'var(--glass-border)', color: 'var(--ink)' }}
                />
                <p id="email-hint" className="text-xs" style={{ color: 'var(--ink-muted)' }}>
                  You sign in with this email. To use a different one,{' '}
                  <button
                    type="button"
                    onClick={handleSignOut}
                    disabled={signingOut}
                    className="font-semibold underline disabled:opacity-60"
                    style={{ color: 'var(--sage)' }}
                  >
                    sign out
                  </button>{' '}
                  and create the account with that email.
                </p>
              </div>
              <div className="space-y-1">
                <Label htmlFor="phone" className="font-medium" style={{ color: 'var(--ink-muted)' }}>WhatsApp Phone Number</Label>
                <Input
                  id="phone"
                  type="tel"
                  value={phone}
                  onChange={(e) => {
                    setPhone(e.target.value);
                    setPhoneError(null);
                  }}
                  placeholder="+91 98765 43210"
                  required
                  aria-invalid={phoneError ? true : undefined}
                  aria-describedby={phoneError ? 'phone-error' : undefined}
                  className="rounded-xl border"
                  style={{ background: 'var(--glass-bg)', borderColor: phoneError ? '#dc2626' : 'var(--glass-border)', color: 'var(--ink)' }}
                />
                {phoneError && (
                  <p id="phone-error" role="alert" className="text-sm font-medium" style={{ color: '#dc2626' }}>
                    {phoneError} If this is your number, sign in with the account that already uses it.
                  </p>
                )}
              </div>
              <div className="space-y-1">
                <Label htmlFor="specialty" className="font-medium" style={{ color: 'var(--ink-muted)' }}>Specialties</Label>
                <MultiSelect
                  id="specialty"
                  options={SPECIALTY_OPTIONS}
                  value={specialty}
                  onChange={setSpecialty}
                  placeholder="Select one or more"
                />
                {otherSelected && (
                  <Input
                    id="specialty-other"
                    aria-label="Your specialty"
                    value={otherSpecialty}
                    onChange={(e) => setOtherSpecialty(e.target.value)}
                    placeholder="Type your specialty"
                    maxLength={60}
                    required
                    className="mt-2 rounded-xl border"
                    style={{ background: 'var(--glass-bg)', borderColor: 'var(--glass-border)', color: 'var(--ink)' }}
                  />
                )}
              </div>
              </div>


            <div className="space-y-3 rounded-xl border p-4" style={{ borderColor: 'var(--glass-border)' }}>
              <label htmlFor="accept-terms" className="flex items-start gap-3 text-sm" style={{ color: 'var(--ink)' }}>
                <input
                  id="accept-terms"
                  type="checkbox"
                  checked={acceptedTerms}
                  onChange={(e) => setAcceptedTerms(e.target.checked)}
                  required
                  className="mt-0.5 h-4 w-4 shrink-0"
                  style={{ accentColor: 'var(--sage)' }}
                />
                <span>
                  I am 18 or older, and I have read and agree to the{' '}
                  <a href="/privacy" target="_blank" rel="noopener" className="font-semibold underline" style={{ color: 'var(--sage)' }}>
                    Privacy Policy
                  </a>{' '}
                  and{' '}
                  <a href="/terms" target="_blank" rel="noopener" className="font-semibold underline" style={{ color: 'var(--sage)' }}>
                    Terms &amp; Conditions
                  </a>
                  . <span style={{ color: 'var(--ink-muted)' }}>(Required)</span>
                </span>
              </label>
              <label htmlFor="marketing-opt-in" className="flex items-start gap-3 text-sm" style={{ color: 'var(--ink)' }}>
                <input
                  id="marketing-opt-in"
                  type="checkbox"
                  checked={marketingOptIn}
                  onChange={(e) => setMarketingOptIn(e.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0"
                  style={{ accentColor: 'var(--sage)' }}
                />
                <span>
                  Email me product updates and news from STAAD.{' '}
                  <span style={{ color: 'var(--ink-muted)' }}>(Optional — you can unsubscribe any time.)</span>
                </span>
              </label>
            </div>
            <Button 
              type="submit" 
              disabled={loading || !acceptedTerms}
              className="w-full transition-all rounded-xl py-5 font-semibold"
              style={{ background: 'var(--sage)', color: '#fff', border: 'none' }}
            >
              {loading ? 'Setting up account...' : 'Save Profile'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={handleSignOut}
              disabled={signingOut || loading}
              className="w-full rounded-xl font-medium"
              style={{ color: 'var(--ink-muted)' }}
            >
              {signingOut ? 'Signing out...' : 'Sign out and use a different account'}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

export default function OnboardingPage() {
  return (
    <Suspense fallback={null}>
      <OnboardingForm />
    </Suspense>
  );
}
