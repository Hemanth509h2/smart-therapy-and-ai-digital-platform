'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { apiFetch } from '@/lib/api';
import { SUPPORT_EMAIL as DEFAULT_SUPPORT_EMAIL } from '@/content/help';

const SUPPORT_EMAIL_CHANGED = 'staad:support-email-changed';
const SupportEmailContext = createContext(DEFAULT_SUPPORT_EMAIL);

export function announceSupportEmailChange(email: string) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SUPPORT_EMAIL_CHANGED, { detail: email }));
  }
}

export function SupportContactProvider({ children }: { children: ReactNode }) {
  const [email, setEmail] = useState(DEFAULT_SUPPORT_EMAIL);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const res = await apiFetch('/api/support/contact');
        if (!res.ok) return;
        const data = await res.json();
        if (active && typeof data.email === 'string' && data.email.includes('@')) setEmail(data.email);
      } catch {
        // Keep the built-in contact while the public settings request retries.
      }
    };
    const changed = (event: Event) => {
      const value = (event as CustomEvent<unknown>).detail;
      if (typeof value === 'string') setEmail(value.trim() || DEFAULT_SUPPORT_EMAIL);
    };
    load();
    const interval = window.setInterval(load, 60_000);
    window.addEventListener(SUPPORT_EMAIL_CHANGED, changed);
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener(SUPPORT_EMAIL_CHANGED, changed);
    };
  }, []);

  return <SupportEmailContext.Provider value={email}>{children}</SupportEmailContext.Provider>;
}

export function useSupportEmail() {
  return useContext(SupportEmailContext);
}
