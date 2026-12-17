'use client';

// The "offline" UI state, for every page: a small bar at the bottom of the
// screen while the browser has no connection. Nothing on the page is cleared,
// so people keep what they were reading; the bar only says that new data and
// saving will wait for the connection. When it comes back, the bar says so
// briefly and goes away.

import { useEffect, useState } from 'react';
import { Wifi, WifiOff } from 'lucide-react';

type State = 'online' | 'offline' | 'back';

export default function OfflineBanner() {
  const [state, setState] = useState<State>('online');

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const goOffline = () => {
      clearTimeout(timer);
      setState('offline');
    };
    const goOnline = () => {
      setState((s) => (s === 'offline' ? 'back' : 'online'));
      clearTimeout(timer);
      timer = setTimeout(() => setState('online'), 3000);
    };
    if (!navigator.onLine) goOffline();
    window.addEventListener('offline', goOffline);
    window.addEventListener('online', goOnline);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('offline', goOffline);
      window.removeEventListener('online', goOnline);
    };
  }, []);

  if (state === 'online') return null;
  const offline = state === 'offline';

  return (
    <div
      role="status"
      aria-live="polite"
      className="offline-banner"
      style={{
        position: 'fixed',
        left: '50%',
        bottom: 16,
        transform: 'translateX(-50%)',
        zIndex: 1000,
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        maxWidth: 'calc(100vw - 32px)',
        padding: '10px 16px',
        borderRadius: 999,
        background: offline ? '#1f2937' : '#15803d',
        color: '#fff',
        fontSize: 13,
        fontWeight: 600,
        boxShadow: '0 8px 24px rgba(0,0,0,0.25)',
      }}
    >
      {offline ? <WifiOff size={16} aria-hidden /> : <Wifi size={16} aria-hidden />}
      <span>
        {offline
          ? "You're offline. What's on screen stays here; saving and new data will wait for the connection."
          : 'Back online.'}
      </span>
      <style>{`
        .offline-banner { animation: offline-in 0.2s ease-out; }
        @keyframes offline-in { from { opacity: 0; transform: translate(-50%, 8px); } to { opacity: 1; transform: translate(-50%, 0); } }
        @media (prefers-reduced-motion: reduce) { .offline-banner { animation: none; } }
      `}</style>
    </div>
  );
}
