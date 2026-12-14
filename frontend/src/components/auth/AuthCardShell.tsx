'use client';

// The frame of the signed-out account pages (/forgot-password,
// /reset-password): the sign-in page's soft background, the logo linking back
// to /auth, and one centred card. Keeps those pages reading as one flow.

import React from 'react';
import Link from 'next/link';

export function AuthCardShell({ labelledBy, children }: { labelledBy: string; children: React.ReactNode }) {
  return (
    <div className="relative min-h-screen w-full overflow-hidden" style={{ background: 'var(--page-bg)' }}>
      <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
        <div
          className="blob animate-blob"
          style={{ top: '-12%', left: '-8%', width: '42vw', height: '42vw', background: 'radial-gradient(circle at 30% 30%, rgba(200, 96, 42, 0.18), transparent 70%)' }}
        />
        <div
          className="blob animate-blob"
          style={{ bottom: '-16%', right: '-10%', width: '46vw', height: '46vw', background: 'radial-gradient(circle at 70% 70%, rgba(156, 125, 89, 0.22), transparent 70%)', animationDelay: '-7s' }}
        />
      </div>

      <main className="relative z-10 flex min-h-screen flex-col items-center justify-center px-4 py-10">
        <Link href="/auth" aria-label="STAAD sign-in" className="mb-6">
          <img src="/assests/staad-logo-horizontal.svg" alt="STAAD" style={{ height: 56, width: 'auto', display: 'block' }} />
        </Link>

        <section
          className="w-full max-w-md rounded-2xl border bg-white p-6 animate-scale-in sm:p-8 dark:bg-[#16221e]"
          style={{ borderColor: 'var(--glass-border)', boxShadow: 'var(--glass-shadow)' }}
          aria-labelledby={labelledBy}
        >
          {children}
        </section>
      </main>
    </div>
  );
}

/** "Back to sign in" text link, as used under the forms. */
export function BackToSignIn({ icon }: { icon?: React.ReactNode }) {
  return (
    <div className="mt-5 flex justify-center">
      <Link href="/auth" className="inline-flex items-center gap-1.5 text-sm font-semibold hover:underline" style={{ color: 'var(--sage)' }}>
        {icon} Back to sign in
      </Link>
    </div>
  );
}
