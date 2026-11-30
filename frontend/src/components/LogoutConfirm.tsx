'use client';

import React, { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { DsDialog } from '@/components/practice/ui';

/**
 * "Are you sure you want to log out?" asked before signing out, so a stray
 * click on Logout doesn't end the session. Used by both app shells
 * (components/staad/Shell.tsx and components/layout/Sidebar.tsx).
 */
export default function LogoutConfirm({
  open,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const logOut = async () => {
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
      onOpenChange(false);
    }
  };
  return (
    <DsDialog
      open={open}
      onOpenChange={(next) => !busy && onOpenChange(next)}
      title="Log out?"
      description="Are you sure you want to log out? You'll need to sign in again to continue."
      footer={
        <>
          <button type="button" className="ds-btn ds-btn-ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="ds-btn ds-btn-danger" onClick={logOut} disabled={busy}>
            {busy && <Loader2 className="animate-spin" />}
            Log out
          </button>
        </>
      }
    />
  );
}
