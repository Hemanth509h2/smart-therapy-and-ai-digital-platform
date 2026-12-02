'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowRight, Info, Megaphone, TriangleAlert, X } from 'lucide-react';
import { apiFetch } from '@/lib/api';

/**
 * The website banner an admin publishes from Admin → Messages (system alert,
 * announcement or info). Shown at the top of signed-in pages and on the
 * sign-in page. A dismissible banner stays hidden for that viewer until an
 * admin publishes a new one (each publish has a new id).
 */

export type BannerTone = 'alert' | 'announcement' | 'info';
export interface SiteBannerData {
  id: string;
  tone: BannerTone;
  title: string | null;
  message: string;
  linkLabel: string | null;
  linkUrl: string | null;
  dismissible: boolean;
  endsAt: string | null;
}

export const BANNER_TONES: Record<BannerTone, { label: string; icon: React.ReactNode; bg: string; border: string; accent: string }> = {
  alert: {
    label: 'System alert',
    icon: <TriangleAlert className="h-4 w-4" />,
    bg: 'rgba(217,119,6,0.13)',
    border: 'rgba(217,119,6,0.38)',
    accent: '#d97706',
  },
  announcement: {
    label: 'Announcement',
    icon: <Megaphone className="h-4 w-4" />,
    bg: 'var(--sage-light)',
    border: 'var(--glass-border)',
    accent: 'var(--sage)',
  },
  info: {
    label: 'Info',
    icon: <Info className="h-4 w-4" />,
    bg: 'var(--glass-bg)',
    border: 'var(--glass-border)',
    accent: 'var(--ink-muted)',
  },
};

/** How the banner looks; used on the website and as the admin preview. */
export function BannerView({ banner, onDismiss, className }: { banner: Omit<SiteBannerData, 'id' | 'endsAt'>; onDismiss?: () => void; className?: string }) {
  const t = BANNER_TONES[banner.tone];
  const external = !!banner.linkUrl && !banner.linkUrl.startsWith('/');
  const linkClass = 'inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-xs font-bold transition-opacity hover:opacity-85';
  const linkStyle = { background: t.accent, color: banner.tone === 'info' ? 'var(--bg, #fff)' : '#fff' };
  return (
    <div
      role="status"
      className={`flex items-start gap-3 rounded-2xl px-4 py-3 sm:items-center ${className ?? ''}`}
      style={{ background: t.bg, border: `1px solid ${t.border}`, color: 'var(--ink)' }}
    >
      <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full sm:mt-0" style={{ background: t.accent, color: banner.tone === 'info' ? 'var(--bg, #fff)' : '#fff' }}>
        {t.icon}
      </span>
      <div className="min-w-0 flex-1 text-sm leading-snug sm:flex sm:items-center sm:gap-4">
        <p className="min-w-0 flex-1 break-words">
          {banner.title && <strong className="font-bold">{banner.title} </strong>}
          <span style={{ color: banner.title ? 'var(--ink-muted)' : 'var(--ink)' }}>{banner.message}</span>
        </p>
        {banner.linkUrl && (
          <div className="mt-2 sm:mt-0">
            {external ? (
              <a href={banner.linkUrl} target="_blank" rel="noopener noreferrer" className={linkClass} style={linkStyle}>
                {banner.linkLabel || 'Learn more'} <ArrowRight className="h-3.5 w-3.5" />
              </a>
            ) : (
              <Link href={banner.linkUrl} className={linkClass} style={linkStyle}>
                {banner.linkLabel || 'Learn more'} <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            )}
          </div>
        )}
      </div>
      {banner.dismissible && onDismiss && (
        <button type="button" onClick={onDismiss} aria-label="Dismiss this notice" className="shrink-0 rounded-full p-1 transition-opacity hover:opacity-70" style={{ color: 'var(--ink-muted)' }}>
          <X className="h-4 w-4" />
        </button>
      )}
    </div>
  );
}

// One fetch shared by every page for a minute, so moving between pages
// doesn't ask the server again each time.
let cache: { at: number; banner: SiteBannerData | null } | null = null;
let inflight: Promise<SiteBannerData | null> | null = null;
const TTL_MS = 60_000;
export const BANNER_CHANGED_EVENT = 'staad:site-banner-changed';

function loadBanner(force = false): Promise<SiteBannerData | null> {
  if (!force && cache && Date.now() - cache.at < TTL_MS) return Promise.resolve(cache.banner);
  if (!force && inflight) return inflight;
  inflight = apiFetch('/api/banner', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : { banner: null }))
    .then((d) => {
      const banner = (d?.banner ?? null) as SiteBannerData | null;
      cache = { at: Date.now(), banner };
      return banner;
    })
    .catch(() => null) // a missing banner must never break a page
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** Tells every SiteBanner on the page to fetch again (after an admin publishes or removes one). */
export function refreshSiteBanner() {
  cache = null;
  window.dispatchEvent(new Event(BANNER_CHANGED_EVENT));
}

const dismissKey = (id: string) => `staad:banner-dismissed:${id}`;

export function SiteBanner({ className }: { className?: string }) {
  const [banner, setBanner] = useState<SiteBannerData | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let live = true;
    const load = (force: boolean) =>
      loadBanner(force).then((b) => {
        if (!live) return;
        setBanner(b);
        let hidden = false;
        try {
          hidden = !!b && b.dismissible && localStorage.getItem(dismissKey(b.id)) === '1';
        } catch {}
        setDismissed(hidden);
      });
    load(false);
    const onChange = () => load(true);
    window.addEventListener(BANNER_CHANGED_EVENT, onChange);
    return () => {
      live = false;
      window.removeEventListener(BANNER_CHANGED_EVENT, onChange);
    };
  }, []);

  // Hide it the moment its end time passes, even if the page stays open.
  useEffect(() => {
    if (!banner?.endsAt) return;
    const ms = new Date(banner.endsAt).getTime() - Date.now();
    if (ms <= 0) {
      setBanner(null);
      return;
    }
    const t = setTimeout(() => setBanner(null), Math.min(ms, 2_147_000_000));
    return () => clearTimeout(t);
  }, [banner]);

  if (!banner || dismissed) return null;
  const dismiss = () => {
    try {
      localStorage.setItem(dismissKey(banner.id), '1');
    } catch {}
    setDismissed(true);
  };
  return <BannerView banner={banner} onDismiss={dismiss} className={className} />;
}
