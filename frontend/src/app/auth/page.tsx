'use client';

import React, { useState, useEffect, useRef, Suspense } from 'react';
import { 
  signInWithEmailAndPassword, 
  createUserWithEmailAndPassword, 
  signInWithPopup, 
  signOut,
  GoogleAuthProvider,
  type User,
} from 'firebase/auth';
import { auth } from '@/lib/firebase';
import { useRouter, useSearchParams } from 'next/navigation';
import { useAuthStore } from '@/store/useAuthStore';
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Heart, Sparkles, Video, ShieldCheck, Mail, Clock, Eye, EyeOff, Link2, Lock } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { SUPPORT_EMAIL, SUPPORT_HOURS } from '@/content/help';
import { toast } from '@/components/practice/ui';
import SetPasswordDialog from '@/components/auth/SetPasswordDialog';
import { SiteBanner } from '@/components/SiteBanner';
import { readPending, savePending, sendSignupCode, verifySignupCode, type Pending, type SignupCodeError } from '@/lib/signupCode';
import { PasswordChecklist } from '@/components/auth/NewPasswordFields';
import { MAX_PASSWORD, passwordPolicyError } from '@/lib/passwordPolicy';

function AuthForm() {
  const [isLogin, setIsLogin] = useState(true);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // Sign-up only. Required: 18+ and the Privacy Policy + Terms. Optional:
  // marketing emails. Carried to onboarding (rememberSignupConsent), which
  // records them on the server with the account.
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  // Errors shown under the field they belong to (and announced), not as toasts.
  const [errors, setErrors] = useState<FieldErrors>({});
  const setFieldError = (next: FieldErrors) => setErrors(next);
  const clearError = (field: keyof FieldErrors) =>
    setErrors((prev) => (prev[field] || prev.form ? { ...prev, [field]: undefined, form: undefined } : prev));
  const [marketingOptIn, setMarketingOptIn] = useState(false);
  const [loading, setLoading] = useState(false);
  const router = useRouter();
  const searchParams = useSearchParams();
  const inviteToken = searchParams.get('invite');
  const clientsRemoved = searchParams.get('clients') === 'removed';
  const { uid, setRoleAndProfile } = useAuthStore();
  const redirecting = useRef(false);
  // True while a Google sign-in is in progress: the redirect waits for it,
  // because a Google user without a password is first asked to set one.
  const googleSignIn = useRef(false);
  const [passwordFor, setPasswordFor] = useState<User | null>(null);
  // True once the user actually signs in on this page (not when they arrive
  // already signed in): that sign-in gets a "New sign-in" alert email.
  const freshSignIn = useRef(false);
  // A new email-and-password account confirms its email with an emailed code
  // before its STAAD account is created (lib/signupCode.ts).
  const checkingCode = useRef(false);
  const [codeStep, setCodeStep] = useState<{ challenge: string; sentTo: string | null; length: number } | null>(null);
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState<string | null>(null);
  const [codeBusy, setCodeBusy] = useState(false);
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!codeStep || resendAt <= Date.now()) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [codeStep, resendAt]);
  const resendIn = Math.max(0, Math.ceil((resendAt - now) / 1000));

  // Single place that routes a signed-in user (email, Google, signup, or
  // arriving here already signed in). The role is loaded BEFORE navigating:
  // AuthProvider skips the profile fetch on /auth, so pushing straight to '/'
  // rendered the therapist/client dashboard until the role arrived and its
  // guard bounced admins to /admin.
  useEffect(() => {
    if (!uid || googleSignIn.current) return;
    continueAfterSignIn();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid]);

  const showCodeStep = (p: Pending) => {
    setCode('');
    setCodeStep({ challenge: p.challenge, sentTo: p.sentTo, length: p.length });
    setNow(Date.now());
    setResendAt(p.resendAt);
    setTimeout(() => document.getElementById('signup-code')?.focus(), 0);
  };

  // Signed in: an email-and-password account whose email isn't confirmed yet
  // may need the emailed code (the backend decides: only accounts without a
  // STAAD profile are asked). Everyone else carries straight on.
  const continueAfterSignIn = async (resend = false) => {
    if (checkingCode.current || redirecting.current) return;
    const user = auth.currentUser;
    const unverifiedPassword = !!user && !user.emailVerified && user.providerData.some((p) => p.providerId === 'password');
    if (!user || !unverifiedPassword) {
      routeSignedIn();
      return;
    }
    const pending = resend ? null : readPending(user.uid);
    if (pending) {
      showCodeStep(pending);
      return;
    }
    checkingCode.current = true;
    setCodeBusy(true);
    setCodeError(null);
    try {
      const sent = await sendSignupCode();
      if (!sent.required) {
        savePending(null);
        setCodeStep(null);
        routeSignedIn();
        return;
      }
      const p: Pending = {
        uid: user.uid,
        challenge: sent.challenge,
        sentTo: sent.sentTo,
        length: sent.length,
        expiresAt: Date.now() + sent.expiresIn * 1000,
        resendAt: Date.now() + sent.resendIn * 1000,
      };
      savePending(p);
      showCodeStep(p);
    } catch (err) {
      // Stay on the code step so they can try sending again.
      setCodeStep((prev) => prev ?? { challenge: '', sentTo: null, length: 6 });
      setResendAt(0);
      setCodeError((err as SignupCodeError).message);
    } finally {
      checkingCode.current = false;
      setCodeBusy(false);
    }
  };

  const submitCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!codeStep) return;
    const digits = code.replace(/\D/g, '');
    if (digits.length !== codeStep.length) {
      setCodeError(`Enter the ${codeStep.length}-digit code from the email.`);
      document.getElementById('signup-code')?.focus();
      return;
    }
    setCodeBusy(true);
    setCodeError(null);
    try {
      await verifySignupCode(digits, codeStep.challenge);
      savePending(null);
      // Pick up email_verified in a fresh ID token before any further request.
      await auth.currentUser?.reload();
      await auth.currentUser?.getIdToken(true);
      setCodeStep(null);
      routeSignedIn();
    } catch (err) {
      const e = err as SignupCodeError;
      setCodeError(e.message);
      if (e.code === 'CODE_EXPIRED') setCode('');
      document.getElementById('signup-code')?.focus();
    } finally {
      setCodeBusy(false);
    }
  };

  // "Use a different account": drop the half-finished sign-up.
  const cancelCodeStep = async () => {
    await signOut(auth).catch(() => {});
    savePending(null);
    setCodeStep(null);
    setCode('');
    setCodeError(null);
    setPassword('');
    freshSignIn.current = false;
  };

  const routeSignedIn = () => {
    if (redirecting.current) return;
    redirecting.current = true;
    if (freshSignIn.current) {
      freshSignIn.current = false;
      // Fire and forget: the backend emails the account a sign-in alert (only
      // for a token from a sign-in just now, once per sign-in). Never blocks
      // or fails the redirect.
      apiFetch('/api/auth/login-alert', { method: 'POST' }).catch(() => {});
    }
    // Pages that sent the user here to sign in (e.g. an admin invite) leave
    // their path behind; only same-site paths are honoured.
    let next: string | null = null;
    try {
      next = sessionStorage.getItem('staad-post-auth-redirect');
      sessionStorage.removeItem('staad-post-auth-redirect');
    } catch {}
    if (next && next.startsWith('/') && !next.startsWith('//') && !next.includes('\\')) {
      router.replace(next);
      return;
    }
    (async () => {
      try {
        const res = await apiFetch('/api/users/profile');
        if (res.status === 404) {
          router.replace('/onboarding');
          return;
        }
        const user = res.ok ? (await res.json()).user : null;
        if (user?.role === 'CLIENT') {
          // Patients no longer have accounts: they join through the link their therapist sends.
          await signOut(auth);
          redirecting.current = false;
          toast('Client accounts are no longer supported. Please use the session link your therapist sent you.', 'info');
          return;
        }
        if (user) {
          const profile = user.role === 'THERAPIST' ? user.therapist : user.admin;
          setRoleAndProfile(user.role, profile);
        }
        router.replace(user?.role === 'ADMIN' ? '/admin' : '/');
      } catch {
        router.replace('/');
      }
    })();
  };

  const noticeShown = useRef(false);
  useEffect(() => {
    if (clientsRemoved && !noticeShown.current) {
      noticeShown.current = true;
      toast('Client accounts are no longer supported. Please use the session link your therapist sent you.', 'info');
    }
  }, [clientsRemoved]);

  // Patients don't sign up any more: an old invite link goes to the guest join page.
  useEffect(() => {
    if (inviteToken) router.replace(`/join/${encodeURIComponent(inviteToken)}`);
  }, [inviteToken, router]);

  const TERMS_REQUIRED = 'Please confirm you are 18 or older and agree to the Privacy Policy and Terms & Conditions.';

  // Onboarding pre-ticks its consent boxes from this; the server records
  // consent only when the profile is created there.
  const rememberSignupConsent = () => {
    try {
      sessionStorage.setItem('staad-signup-consent', JSON.stringify({ terms: termsAccepted, marketing: marketingOptIn }));
    } catch {}
  };

  const handleAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    const pre: FieldErrors = {};
    if (!isLogin) {
      const weak = passwordPolicyError(password, { email });
      if (weak) pre.password = weak;
    }
    if (!isLogin && !termsAccepted) pre.terms = TERMS_REQUIRED;
    setFieldError(pre);
    if (pre.password || pre.terms) {
      document.getElementById(pre.password ? 'password' : 'terms')?.focus();
      return;
    }
    setLoading(true);

    // Redirect happens in the uid effect above once Firebase reports the user.
    try {
      if (isLogin) {
        freshSignIn.current = true;
        await signInWithEmailAndPassword(auth, email, password);
      } else {
        rememberSignupConsent();
        await createUserWithEmailAndPassword(auth, email, password);
      }
    } catch (err) {
      freshSignIn.current = false;
      setFieldError(authErrorFields(err, isLogin ? 'sign you in' : 'create your account'));
    } finally {
      setLoading(false);
    }
  };

  // The backend emails a single-use reset link (through STAAD's own mail) to
  // the website's /reset-password page; it expires after about an hour. The
  // same message is shown whether or not an account exists, so the form can't
  // be used to find out which emails are registered.
  const handleForgotPassword = async () => {
    const target = email.trim();
    if (!target) {
      setFieldError({ email: 'Enter your email here, then choose “Forgot password?” again.' });
      document.getElementById('email')?.focus();
      return;
    }
    setFieldError({});
    setLoading(true);
    try {
      const res = await apiFetch('/api/auth/password-reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: target }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setFieldError({ form: data.error || "We couldn't send the reset email. Please try again, or contact support." });
        return;
      }
      toast(`If an account exists for ${target}, we’ve emailed a link to reset the password. It expires in about an hour.`, 'success');
    } catch {
      setFieldError({ form: 'No internet connection. Check your connection and try again.' });
    } finally {
      setLoading(false);
    }
  };

  const handleGoogleAuth = async () => {
    if (!isLogin && !termsAccepted) {
      setFieldError({ terms: TERMS_REQUIRED });
      document.getElementById('terms')?.focus();
      return;
    }
    setFieldError({});
    if (!isLogin) rememberSignupConsent();
    setLoading(true);
    const provider = new GoogleAuthProvider();
    googleSignIn.current = true;
    freshSignIn.current = true;
    try {
      const result = await signInWithPopup(auth, provider);
      // No password on the account yet: ask for one before moving on, on every
      // Google sign-in until one is set. Everyone else is routed (by role, or
      // to onboarding) straight away.
      const hasPassword = result.user.providerData.some((p) => p.providerId === 'password');
      if (!hasPassword && result.user.email) setPasswordFor(result.user);
      else routeSignedIn();
    } catch (err) {
      googleSignIn.current = false;
      freshSignIn.current = false;
      const code = (err as { code?: string })?.code;
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return;
      setFieldError({ form: authErrorMessage(err, 'sign you in with Google') });
    } finally {
      setLoading(false);
    }
  };

  // The password dialog was saved or skipped: carry on (by role, or to onboarding).
  const finishGoogleSignUp = () => {
    setPasswordFor(null);
    googleSignIn.current = false;
    routeSignedIn();
  };

  return (
    <div className="relative min-h-screen w-full overflow-hidden" style={{ background: 'var(--page-bg)' }}>
      {/* Decorative animated background */}
      <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
        <div
          className="blob animate-blob"
          style={{ top: '-12%', left: '-8%', width: '42vw', height: '42vw', background: 'radial-gradient(circle at 30% 30%, rgba(200, 96, 42, 0.18), transparent 70%)' }}
        />
        <div
          className="blob animate-blob"
          style={{ bottom: '-16%', right: '-10%', width: '46vw', height: '46vw', background: 'radial-gradient(circle at 70% 70%, rgba(156, 125, 89, 0.22), transparent 70%)', animationDelay: '-7s' }}
        />
        <div
          className="blob animate-blob"
          style={{ top: '28%', right: '22%', width: '28vw', height: '28vw', background: 'radial-gradient(circle at 50% 50%, rgba(179, 152, 115, 0.16), transparent 70%)', animationDelay: '-14s' }}
        />
      </div>

      <div className="relative z-10 flex min-h-screen flex-col lg:flex-row">
        {/* Brand hero */}
        <div className="relative flex flex-1 flex-col justify-center px-8 py-12 lg:px-16 xl:px-24">
          <div className="mx-auto w-full max-w-lg animate-fade-up">
            <SiteBanner className="mb-6" />
            <div
              className="inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-semibold uppercase tracking-wider"
              style={{ background: 'var(--sage-light)', color: 'var(--sage)', border: '1px solid var(--glass-border)' }}
            >
              <Sparkles className="h-3.5 w-3.5" /> Collaborative therapy
            </div>
            <img
              src="/assests/staad-logo-horizontal.svg"
              alt="STAAD"
              className="mt-6"
              style={{ height: 132, width: 'auto', display: 'block' }}
            />
            <p className="mt-4 max-w-md text-lg font-medium" style={{ color: 'var(--ink-muted)' }}>
              For therapists: run calm, emotionally safe, interactive online sessions with your clients, including
              neurodivergent children and adults.
            </p>

            <div className="mt-10 space-y-3">
              {[
                { icon: Video, title: 'Live, collaborative sessions', desc: 'Real-time video with shared interactive modules.' },
                { icon: Heart, title: 'Calming, playful tools', desc: 'Gentle activities designed to ease anxiety.' },
                { icon: ShieldCheck, title: 'Private & consent-first', desc: 'AI transcription, captions and insights run only after both you and your client agree in the session.' },
              ].map(({ icon: Icon, title, desc }, i) => (
                <div
                  key={title}
                  className={`flex items-start gap-3 rounded-2xl p-4 hover-lift animate-fade-up stagger-${i + 1}`}
                  style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)', boxShadow: 'var(--glass-shadow)', backdropFilter: 'blur(8px)' }}
                >
                  <div
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
                    style={{ background: 'var(--sage-light)', color: 'var(--sage)' }}
                  >
                    <Icon className="h-5 w-5" />
                  </div>
                  <div>
                    <p className="font-semibold" style={{ color: 'var(--ink)' }}>{title}</p>
                    <p className="text-sm" style={{ color: 'var(--ink-muted)' }}>{desc}</p>
                  </div>
                </div>
              ))}
            </div>

            {/* Only claims the product enforces in code: invite-only guest
                access with waiting-room admission (GuestAdmissionGate), the
                link expiring when the session ends (410 from /api/invites),
                and WebRTC media, which is always encrypted in transit. */}
            <ul className="mt-4 space-y-2 text-sm" style={{ color: 'var(--ink)' }}>
              {[
                { icon: Link2, text: 'Clients don’t need an account: they join from a private invite link, and you admit them from the waiting room.' },
                { icon: Lock, text: 'An invite link stops working as soon as you end that session.' },
                { icon: ShieldCheck, text: 'Video and audio are encrypted in transit.' },
              ].map(({ icon: Icon, text }) => (
                <li key={text} className="flex items-start gap-2.5">
                  <Icon className="mt-0.5 h-4 w-4 shrink-0" style={{ color: 'var(--sage)' }} aria-hidden />
                  <span>{text}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>

        {/* Auth column */}
        <div className="flex flex-1 items-center justify-center px-4 py-10 lg:py-12">
      <Card className="w-full max-w-md border shadow-[var(--glass-shadow)] rounded-2xl bg-white dark:bg-[#16221e] animate-scale-in" style={{ borderColor: 'var(--glass-border)' }}>
        <CardHeader className="space-y-2 text-center pb-4">
          <CardTitle className="flex justify-center">
            <img
              src="/assests/staad-logo-horizontal.svg"
              alt="STAAD"
              style={{ height: 64, width: 'auto', display: 'block' }}
            />
          </CardTitle>
          <CardDescription className="font-medium" style={{ color: 'var(--ink-muted)' }}>
            {codeStep ? 'Confirm your email' : isLogin ? 'Therapist sign in' : 'Create your therapist account'}
          </CardDescription>
          {!codeStep && (
            <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
              Are you a client? Use the invite link your therapist sent you.
            </p>
          )}
        </CardHeader>
        <CardContent className="space-y-4">
          {codeStep ? (
          <form onSubmit={submitCode} className="space-y-4" noValidate>
            <div
              className="flex items-start gap-3 rounded-xl border p-3.5 text-sm"
              style={{ background: 'var(--glass-bg)', borderColor: 'var(--glass-border)', color: 'var(--ink)' }}
            >
              <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0" style={{ color: 'var(--sage)' }} aria-hidden />
              <p>
                {codeStep.sentTo ? (
                  <>We emailed a {codeStep.length}-digit code to <strong>{codeStep.sentTo}</strong>. Enter it below to confirm your email and finish creating your account.</>
                ) : (
                  <>To finish creating your account, we need to email you a code to confirm your email address.</>
                )}
              </p>
            </div>
            <div className="space-y-1">
              <Label htmlFor="signup-code" className="font-medium" style={{ color: 'var(--ink-muted)' }}>Confirmation code</Label>
              <Input
                id="signup-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]*"
                maxLength={codeStep.length}
                value={code}
                onChange={(e) => {
                  setCode(e.target.value.replace(/\D/g, '').slice(0, codeStep.length));
                  setCodeError(null);
                }}
                placeholder={'0'.repeat(codeStep.length)}
                aria-invalid={codeError ? true : undefined}
                aria-describedby={codeError ? 'signup-code-error' : 'signup-code-hint'}
                className="rounded-xl border text-center text-lg tracking-[0.5em] focus-visible:ring-[var(--sage)]/40"
                style={{ background: 'var(--glass-bg)', borderColor: codeError ? '#dc2626' : 'var(--glass-border)', color: 'var(--ink)' }}
              />
              {codeError ? (
                <p id="signup-code-error" role="alert" className="text-sm font-medium" style={{ color: '#dc2626' }}>
                  {codeError}
                </p>
              ) : (
                <p id="signup-code-hint" className="text-xs" style={{ color: 'var(--ink-muted)' }}>
                  The code expires in 10 minutes. Can’t find it? Check your spam folder.
                </p>
              )}
            </div>
            <Button
              type="submit"
              disabled={codeBusy || !codeStep.challenge}
              className="w-full transition-all rounded-xl py-5 font-semibold"
              style={{ background: 'var(--sage)', color: '#fff', border: 'none' }}
            >
              {codeBusy ? 'Please wait...' : 'Confirm email'}
            </Button>
            <div className="flex items-center justify-between text-xs">
              <button
                type="button"
                onClick={() => continueAfterSignIn(true)}
                disabled={codeBusy || resendIn > 0}
                className="font-semibold hover:underline disabled:no-underline disabled:opacity-60"
                style={{ color: 'var(--sage)' }}
              >
                {resendIn > 0 ? `Send a new code in ${resendIn}s` : codeStep.sentTo ? 'Send a new code' : 'Send code'}
              </button>
              <button
                type="button"
                onClick={cancelCodeStep}
                disabled={codeBusy}
                className="font-semibold hover:underline"
                style={{ color: 'var(--ink-muted)' }}
              >
                Use a different account
              </button>
            </div>
          </form>
          ) : (
          <>
          <form onSubmit={handleAuth} className="space-y-4" noValidate>
            <div className="space-y-1">
              <Label htmlFor="email" className="font-medium" style={{ color: 'var(--ink-muted)' }}>Email</Label>
              <Input 
                id="email" 
                type="email" 
                value={email} 
                onChange={(e) => {
                  setEmail(e.target.value);
                  clearError('email');
                }}
                required 
                autoComplete="email"
                placeholder="you@domain.com"
                aria-invalid={errors.email ? true : undefined}
                aria-describedby={errors.email ? 'email-error' : undefined}
                className="rounded-xl border focus-visible:ring-[var(--sage)]/40"
                style={{ background: 'var(--glass-bg)', borderColor: errors.email ? '#dc2626' : 'var(--glass-border)', color: 'var(--ink)' }}
              />
              {errors.email && (
                <p id="email-error" role="alert" className="text-sm font-medium" style={{ color: '#dc2626' }}>
                  {errors.email}
                </p>
              )}
            </div>
            <div className="space-y-1">
              <Label htmlFor="password" className="font-medium" style={{ color: 'var(--ink-muted)' }}>Password</Label>
              <div className="relative">
                <Input 
                  id="password" 
                  type={showPassword ? 'text' : 'password'} 
                  value={password} 
                  onChange={(e) => {
                    setPassword(e.target.value);
                    clearError('password');
                  }}
                  required 
                  maxLength={isLogin ? undefined : MAX_PASSWORD}
                  autoComplete={isLogin ? 'current-password' : 'new-password'}
                  aria-invalid={errors.password ? true : undefined}
                  aria-describedby={[errors.password ? 'password-error' : '', isLogin ? '' : 'password-hint'].filter(Boolean).join(' ') || undefined}
                  className="rounded-xl border pr-11 focus-visible:ring-[var(--sage)]/40"
                  style={{ background: 'var(--glass-bg)', borderColor: errors.password ? '#dc2626' : 'var(--glass-border)', color: 'var(--ink)' }}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  aria-pressed={showPassword}
                  aria-controls="password"
                  className="absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-r-xl"
                  style={{ color: 'var(--ink-muted)' }}
                >
                  {showPassword ? <EyeOff className="h-4 w-4" aria-hidden /> : <Eye className="h-4 w-4" aria-hidden />}
                </button>
              </div>
              {errors.password && (
                <p id="password-error" role="alert" className="text-sm font-medium" style={{ color: '#dc2626' }}>
                  {errors.password}
                </p>
              )}
              {isLogin ? (
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={handleForgotPassword}
                    disabled={loading}
                    className="text-xs font-semibold hover:underline"
                    style={{ color: 'var(--sage)' }}
                  >
                    Forgot password?
                  </button>
                </div>
              ) : (
                <div className="pt-1">
                  <PasswordChecklist id="password-hint" password={password} context={{ email }} />
                </div>
              )}
            </div>

            {!isLogin && (
              <div
                className="rounded-xl border p-3.5 space-y-3 text-xs leading-relaxed"
                style={{ background: 'var(--glass-bg)', borderColor: 'var(--glass-border)', color: 'var(--ink)' }}
              >
                <label className="flex items-start gap-2.5 cursor-pointer select-none">
                  <input
                    id="terms"
                    type="checkbox"
                    checked={termsAccepted}
                    onChange={(e) => {
                      setTermsAccepted(e.target.checked);
                      clearError('terms');
                    }}
                    aria-invalid={errors.terms ? true : undefined}
                    aria-describedby={errors.terms ? 'terms-error' : undefined}
                    className="mt-0.5 h-4 w-4 shrink-0 rounded-[3px] border border-white/40 bg-white accent-[var(--sage)] cursor-pointer"
                  />
                  <span>
                    I am 18 or older, and I have read and agree to the{' '}
                    <a href="/privacy" target="_blank" rel="noopener" className="underline underline-offset-2 font-medium hover:opacity-80" style={{ color: 'var(--sage-mid)' }}>
                      Privacy Policy
                    </a>{' '}
                    and{' '}
                    <a href="/terms" target="_blank" rel="noopener" className="underline underline-offset-2 font-medium hover:opacity-80" style={{ color: 'var(--sage-mid)' }}>
                      Terms &amp; Conditions
                    </a>
                    . <span style={{ color: 'var(--ink-muted)' }}>(Required)</span>
                  </span>
                </label>
                {errors.terms && (
                  <p id="terms-error" role="alert" className="text-sm font-medium" style={{ color: '#dc2626' }}>
                    {errors.terms}
                  </p>
                )}

                <label className="flex items-start gap-2.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={marketingOptIn}
                    onChange={(e) => setMarketingOptIn(e.target.checked)}
                    className="mt-0.5 h-4 w-4 shrink-0 rounded-[3px] border border-white/40 bg-white accent-[var(--sage)] cursor-pointer"
                  />
                  <span>
                    Email me product updates and news from STAAD.{' '}
                    <span style={{ color: 'var(--ink-muted)' }}>(Optional — you can unsubscribe any time.)</span>
                  </span>
                </label>
              </div>
            )}

            {errors.form && (
              <p id="form-error" role="alert" className="text-sm font-medium" style={{ color: '#dc2626' }}>
                {errors.form}
              </p>
            )}

            <Button 
              type="submit" 
              disabled={loading}
              className="w-full transition-all rounded-xl py-5 font-semibold"
              style={{ background: 'var(--sage)', color: '#fff', border: 'none' }}
            >
              {loading ? 'Please wait...' : isLogin ? 'Login' : 'Create Account'}
            </Button>
          </form>

          <div className="relative flex items-center justify-center my-4">
            <span className="absolute w-full border-t" style={{ borderColor: 'var(--glass-border)' }}></span>
            <span className="relative bg-white dark:bg-[#16221e] px-3 text-xs font-medium uppercase" style={{ color: 'var(--ink-muted)' }}>Or continue with</span>
          </div>

          <Button 
            type="button" 
            variant="outline" 
            onClick={handleGoogleAuth} 
            disabled={loading}
            className="w-full transition-all rounded-xl py-5 flex items-center justify-center gap-2"
            style={{ background: 'var(--glass-bg)', borderColor: 'var(--glass-border)', color: 'var(--ink)' }}
          >
            <svg className="h-5 w-5" viewBox="0 0 24 24">
              <path
                fill="#4285F4"
                d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
              />
              <path
                fill="#34A853"
                d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
              />
              <path
                fill="#FBBC05"
                d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
              />
              <path
                fill="#EA4335"
                d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
              />
            </svg>
            Google Auth
          </Button>
          </>
          )}
        </CardContent>
        <CardFooter className="flex-col gap-3 pt-2 pb-6">
          {!codeStep && <button 
            type="button"
            onClick={() => {
              setIsLogin(!isLogin);
              setErrors({});
            }} 
            className="text-sm font-semibold transition-all rounded-lg px-3 py-1.5"
            style={{ color: 'var(--sage)' }}
          >
            {isLogin ? "Don't have an account? Sign up" : 'Already have an account? Login'}
          </button>}
          <div
            className="w-full space-y-1.5 border-t pt-4 text-center text-xs"
            style={{ borderColor: 'var(--glass-border)', color: 'var(--ink-muted)' }}
          >
            <p className="font-semibold uppercase tracking-wide">Need help? Contact us</p>
            <a
              href={`mailto:${SUPPORT_EMAIL}`}
              className="inline-flex items-center gap-1.5 font-semibold hover:underline"
              style={{ color: 'var(--sage)' }}
            >
              <Mail className="h-3.5 w-3.5" /> {SUPPORT_EMAIL}
            </a>
            <p className="flex items-center justify-center gap-1.5">
              <Clock className="h-3.5 w-3.5" /> {SUPPORT_HOURS}
            </p>
            <p>
              <a href="/privacy" target="_blank" rel="noopener" className="font-semibold hover:underline" style={{ color: 'var(--sage)' }}>
                Privacy Policy
              </a>
              {' · '}
              <a href="/terms" target="_blank" rel="noopener" className="font-semibold hover:underline" style={{ color: 'var(--sage)' }}>
                Terms &amp; Conditions
              </a>
              {' · '}
              <a href="/privacy#contact" target="_blank" rel="noopener" className="font-semibold hover:underline" style={{ color: 'var(--sage)' }}>
                Grievances
              </a>
            </p>
          </div>
        </CardFooter>
      </Card>
        </div>
      </div>
      <SetPasswordDialog user={passwordFor} onDone={finishGoogleSignUp} />
    </div>
  );
}

export default function AuthPage() {
  return (
    <Suspense fallback={null}>
      <AuthForm />
    </Suspense>
  );
}

// Sign-up passwords follow lib/passwordPolicy.ts. Firebase itself only
// enforces the password policy set in the Firebase console
// (Authentication > Settings > Password policy).

type FieldErrors = { email?: string; password?: string; terms?: string; form?: string };

// Which field a Firebase auth error belongs under.
function authErrorFields(err: unknown, action: string): FieldErrors {
  const code = (err as { code?: string })?.code || '';
  const message = authErrorMessage(err, action);
  switch (code) {
    case 'auth/invalid-email':
    case 'auth/email-already-in-use':
      return { email: message };
    case 'auth/weak-password':
    case 'auth/password-does-not-meet-requirements':
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
    case 'auth/invalid-login-credentials':
      return { password: message };
    default:
      return { form: message };
  }
}

// Firebase errors read like "Firebase: Error (auth/invalid-credential)."; show a sentence instead.
function authErrorMessage(err: unknown, action: string) {
  const code = (err as { code?: string })?.code || '';
  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
    case 'auth/invalid-login-credentials':
      return 'That email and password don\'t match an account. Check them and try again.';
    case 'auth/invalid-email':
      return 'That email address doesn\'t look right. Check it and try again.';
    case 'auth/email-already-in-use':
      return 'An account with this email already exists. Sign in instead.';
    case 'auth/weak-password':
    case 'auth/password-does-not-meet-requirements':
      return 'That password is too weak. Make it longer and mix uppercase and lowercase letters, numbers and symbols.';
    case 'auth/too-many-requests':
      return 'Too many sign-in attempts. Wait a few minutes and try again.';
    case 'auth/user-disabled':
      return 'This account has been disabled. Contact support for help.';
    case 'auth/network-request-failed':
      return `We couldn't reach the server to ${action}. Check your internet connection and try again.`;
    case 'auth/popup-blocked':
      return 'Your browser blocked the Google sign-in window. Allow pop-ups for this site and try again.';
    default:
      return `We couldn't ${action}. Please try again.`;
  }
}
