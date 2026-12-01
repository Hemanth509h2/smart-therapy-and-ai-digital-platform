'use client';

import React, { useEffect, useRef, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { toast } from './toast';

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');

type Icon = React.ComponentType<{ className?: string; style?: React.CSSProperties }>;

/* ─────────────────────────── surfaces ─────────────────────────── */




/* ─────────────────────────── chips ─────────────────────────── */






/* ─────────────────────────── data viz ─────────────────────────── */




/* ─────────────────────────── feedback ─────────────────────────── */

export const Spinner = ({ className }: { className?: string }) => (
  <Loader2 className={cx('animate-spin', className ?? 'h-5 w-5')} style={{ color: 'var(--ds-clay)' }} />
);


export function EmptyState({
  icon,
  title,
  body,
  children,
  compact,
}: {
  icon?: React.ReactNode;
  title: string;
  body?: React.ReactNode;
  children?: React.ReactNode;
  compact?: boolean;
}) {
  return (
    <div className={cx('flex flex-col items-center text-center', compact ? 'py-8' : 'py-14')}>
      {icon && <div className="mb-4">{icon}</div>}
      <p className="ds-title text-[22px]">{title}</p>
      {body && <p className="ds-muted mt-1.5 max-w-md text-[14px] leading-relaxed">{body}</p>}
      {children && <div className="mt-5 flex flex-wrap justify-center gap-3">{children}</div>}
    </div>
  );
}

// Errors are shown as Sileo toasts, not inline. Kept as a component so any
// remaining `<ErrorBanner message onRetry />` still surfaces its message: it
// toasts once per new message (with Retry as the toast button) and renders nothing.

/* ─────────────────────────── inputs ─────────────────────────── */


export function Field({
  label,
  htmlFor,
  hint,
  children,
}: {
  label: React.ReactNode;
  htmlFor?: string;
  hint?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div>
      <label className="ds-label" htmlFor={htmlFor}>
        {label}
      </label>
      {children}
      {hint && <p className="ds-muted mt-1 text-[12px]">{hint}</p>}
    </div>
  );
}

/* ─────────────────────────── popovers ─────────────────────────── */

/** Click-to-open popover that closes on outside click, Escape, or `close()`. */
export function Dropdown({
  trigger,
  children,
  align = 'right',
  width = 200,
}: {
  trigger: (props: { open: boolean; toggle: () => void }) => React.ReactNode;
  children: (close: () => void) => React.ReactNode;
  align?: 'left' | 'right';
  width?: number;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div className="relative" ref={ref}>
      {trigger({ open, toggle: () => setOpen((o) => !o) })}
      {open && (
        <div
          className={cx('ds-card animate-scale-in absolute top-full z-30 mt-1.5 p-1.5', align === 'right' ? 'right-0' : 'left-0')}
          style={{ minWidth: width, boxShadow: 'var(--ds-shadow-lg)' }}
        >
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

export interface MenuItem {
  label: string;
  icon?: Icon;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
  hidden?: boolean;
}


/* ─────────────────────────── dialogs & drawers ─────────────────────────── */

export function DsDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  wide,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  children?: React.ReactNode;
  footer?: React.ReactNode;
  wide?: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* `staad-ui` matters here: Radix portals this to <body>, outside the app
          shell, so without it none of the STAAD design tokens resolve. */}
      <DialogContent className={cx('staad-ui ds-dialog gap-0 p-0', wide ? 'sm:max-w-2xl' : 'sm:max-w-md')}>
        <div className="px-6 pb-4 pt-6 pr-12">
          <DialogTitle className="ds-title text-[25px] leading-tight">{title}</DialogTitle>
          {description && (
            <DialogDescription className="mt-1.5 text-[13.5px] leading-relaxed" style={{ color: 'var(--ds-muted)' }}>
              {description}
            </DialogDescription>
          )}
        </div>
        {children && <div className="max-h-[62vh] overflow-y-auto px-6 pb-5">{children}</div>}
        {footer && (
          <div
            className="flex flex-col-reverse gap-2 border-t px-6 py-4 sm:flex-row sm:justify-end"
            style={{ borderColor: 'var(--ds-border)' }}
          >
            {footer}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function Drawer({
  open,
  onClose,
  title,
  subtitle,
  children,
  wide,
}: {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  children: React.ReactNode;
  wide?: boolean;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true">
      <div aria-hidden="true" className="absolute inset-0 bg-black/25 backdrop-blur-[2px]" onClick={onClose} />
      <div
        className={cx('staad-ui animate-fade-in relative flex h-full w-full flex-col', wide ? 'max-w-xl' : 'max-w-md')}
        style={{ background: 'var(--ds-surface)', borderLeft: '1px solid var(--ds-border)' }}
      >
        <div className="flex items-start justify-between gap-3 border-b px-6 py-5" style={{ borderColor: 'var(--ds-border)' }}>
          <div className="min-w-0">
            <h2 className="ds-title text-[24px] leading-tight">{title}</h2>
            {subtitle && <p className="ds-muted mt-0.5 text-[13px]">{subtitle}</p>}
          </div>
          <button className="ds-icon-btn" onClick={onClose} aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-6 py-5">{children}</div>
      </div>
    </div>
  );
}

/* ─────────────────────────── toasts ─────────────────────────── */

// `toast` lives in its own small module (so AuthProvider and the root layout
// don't pull in this file); re-exported here for existing call sites. The
// <Toaster /> is mounted from components/LazyToaster.
export { toast };
