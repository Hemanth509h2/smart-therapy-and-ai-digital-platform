'use client';

import React, { useEffect, useState } from 'react';
import { PanelTop } from 'lucide-react';
import { Badge, Btn, CARD, Checkbox, cx, Field, Input, Modal, Textarea } from '@/components/admin/kit';
import { adminFetch } from '@/lib/adminApi';
import { caughtErrorMessage } from '@/lib/apiError';
import { toast } from '@/components/practice/ui';
import { BANNER_TONES, BannerView, refreshSiteBanner, type BannerTone, type SiteBannerData } from '@/components/SiteBanner';

type Stored = SiteBannerData & { updatedAt: string };
type State = { banner: Stored | null; live: boolean };

const fmt = (iso: string) => new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

/** "2026-12-07T14:30" for a datetime-local input, in the viewer's time zone. */
function toLocalInput(iso: string | null) {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Card on Admin → Messages: what the website banner shows now, with Edit / Remove. */
export function BannerCard() {
  const [state, setState] = useState<State | null>(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);

  const load = () => {
    setFailed(false);
    adminFetch<State>('/api/admin/banner', { action: 'load the website banner' })
      .then(setState)
      .catch((e) => {
        setFailed(true);
        toast(caughtErrorMessage(e, 'load the website banner'), 'error');
      });
  };
  useEffect(load, []);

  const remove = async () => {
    setRemoving(true);
    try {
      const res = await adminFetch<State>('/api/admin/banner', { method: 'DELETE', action: 'remove the banner' });
      setState(res);
      refreshSiteBanner();
      toast('Banner removed from the website.');
    } catch (e) {
      toast(caughtErrorMessage(e, 'remove the banner'), 'error');
    } finally {
      setRemoving(false);
    }
  };

  const b = state?.banner ?? null;
  const live = !!state?.live;

  return (
    <div className={cx(CARD, 'flex flex-col gap-3 p-6')}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex h-11 w-11 items-center justify-center rounded-full" style={{ background: 'var(--sage-light)', color: 'var(--sage)' }}>
          <PanelTop className="h-5 w-5" />
        </div>
        {state && (live ? <Badge tone="good">Live on the website</Badge> : b ? <Badge tone="neutral">Ended</Badge> : <Badge tone="neutral">Off</Badge>)}
      </div>
      <p className="font-heading text-lg" style={{ color: 'var(--ink)' }}>Website banner</p>

      {!state ? (
        <p className="flex-1 text-sm" style={{ color: 'var(--ink-muted)' }}>
          {failed ? (
            <>
              Couldn't load the banner.{' '}
              <button type="button" onClick={load} className="font-semibold underline" style={{ color: 'var(--sage)' }}>Retry</button>
            </>
          ) : (
            'Loading…'
          )}
        </p>
      ) : b ? (
        <div className="flex-1 space-y-2">
          <BannerView banner={b} />
          <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
            {BANNER_TONES[b.tone].label} · {b.endsAt ? `${live ? 'Ends' : 'Ended'} ${fmt(b.endsAt)}` : 'Shows until you remove it'} · {b.dismissible ? 'People can close it' : "People can't close it"}
          </p>
        </div>
      ) : (
        <p className="flex-1 text-sm" style={{ color: 'var(--ink-muted)' }}>
          A notice at the top of every page of the website and the sign-in page, for alerts, announcements or news. Nothing is showing right now.
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        <Btn icon={<PanelTop className="h-4 w-4" />} onClick={() => setEditing(true)} disabled={!state}>
          {b ? (live ? 'Edit banner' : 'Publish a new banner') : 'Create banner'}
        </Btn>
        {b && (
          <Btn variant="danger" onClick={remove} loading={removing}>
            {live ? 'Take down' : 'Clear'}
          </Btn>
        )}
      </div>

      <BannerModal
        open={editing}
        current={live ? b : null}
        onClose={() => setEditing(false)}
        onSaved={(s) => {
          setState(s);
          setEditing(false);
        }}
      />
    </div>
  );
}

const TONE_HINT: Record<BannerTone, string> = {
  alert: 'Outages, maintenance, security',
  announcement: 'New features, events, news',
  info: 'Tips and general notices',
};

function BannerModal({ open, current, onClose, onSaved }: { open: boolean; current: Stored | null; onClose: () => void; onSaved: (s: State) => void }) {
  const [tone, setTone] = useState<BannerTone>('alert');
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [linkLabel, setLinkLabel] = useState('');
  const [linkUrl, setLinkUrl] = useState('');
  const [hasEnd, setHasEnd] = useState(false);
  const [endsAt, setEndsAt] = useState('');
  const [dismissible, setDismissible] = useState(true);
  const [saving, setSaving] = useState(false);

  // Start from the live banner when editing, or a blank one.
  useEffect(() => {
    if (!open) return;
    setTone(current?.tone ?? 'alert');
    setTitle(current?.title ?? '');
    setMessage(current?.message ?? '');
    setLinkLabel(current?.linkLabel ?? '');
    setLinkUrl(current?.linkUrl ?? '');
    setHasEnd(!!current?.endsAt);
    setEndsAt(toLocalInput(current?.endsAt ?? null));
    setDismissible(current?.dismissible ?? true);
  }, [open, current]);

  const linkBad = !!linkUrl.trim() && !/^(https?:\/\/|\/(?!\/))/i.test(linkUrl.trim());
  const endBad = hasEnd && (!endsAt || new Date(endsAt).getTime() <= Date.now());
  const missing = !message.trim() ? 'Write the banner message' : linkBad ? 'Fix the link' : endBad ? 'Pick an end time in the future' : null;

  const publish = async () => {
    setSaving(true);
    try {
      const res = await adminFetch<State>('/api/admin/banner', {
        method: 'PUT',
        json: {
          tone,
          title,
          message,
          linkLabel,
          linkUrl,
          dismissible,
          endsAt: hasEnd && endsAt ? new Date(endsAt).toISOString() : null,
        },
        action: 'publish the banner',
      });
      refreshSiteBanner();
      toast(current ? 'Banner updated on the website.' : 'Banner is live on the website.');
      onSaved(res);
    } catch (e) {
      toast(caughtErrorMessage(e, 'publish the banner'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => !saving && onClose()}
      wide
      title={current ? 'Edit website banner' : 'Website banner'}
      description="Shown at the top of every page of the website and on the sign-in page, until you take it down or it ends."
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          {missing && <span className="mr-auto text-xs" style={{ color: 'var(--ink-muted)' }}>{missing}</span>}
          <Btn variant="ghost" onClick={onClose} disabled={saving}>Cancel</Btn>
          <Btn icon={<PanelTop className="h-4 w-4" />} onClick={publish} loading={saving} disabled={!!missing}>
            {current ? 'Update banner' : 'Publish banner'}
          </Btn>
        </div>
      }
    >
      <div className="space-y-4 pt-1">
        <div className="space-y-1.5">
          <p className="text-sm font-semibold" style={{ color: 'var(--ink-muted)' }}>Kind</p>
          <div role="radiogroup" aria-label="Kind of banner" className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {(Object.keys(BANNER_TONES) as BannerTone[]).map((k) => {
              const t = BANNER_TONES[k];
              const selected = tone === k;
              return (
                <button
                  key={k}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setTone(k)}
                  className="flex items-center gap-2.5 rounded-xl px-3 py-2.5 text-left transition-colors"
                  style={{ background: selected ? t.bg : 'var(--glass-bg)', border: `1.5px solid ${selected ? t.accent : 'var(--glass-border)'}`, color: 'var(--ink)' }}
                >
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full" style={{ background: t.accent, color: k === 'info' ? 'var(--bg, #fff)' : '#fff' }}>
                    {t.icon}
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-semibold">{t.label}</span>
                    <span className="block truncate text-xs" style={{ color: 'var(--ink-muted)' }}>{TONE_HINT[k]}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)]">
          <Field label="Title (optional)">
            <Input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} maxLength={80} placeholder="e.g. Scheduled maintenance" />
          </Field>
          <div className="space-y-1">
            <div className="flex items-baseline justify-between">
              <label htmlFor="banner-message" className="text-sm font-semibold" style={{ color: 'var(--ink-muted)' }}>Message</label>
              <span className="text-xs tabular-nums" style={{ color: message.length > 270 ? '#b45309' : 'var(--ink-muted)' }}>{message.length}/300</span>
            </div>
            <Textarea id="banner-message" rows={2} value={message} onChange={(e) => setMessage(e.target.value)} maxLength={300} placeholder="e.g. STAAD will be offline on Sunday, 2–3 AM IST." />
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)]">
          <Field label="Button text (optional)">
            <Input value={linkLabel} onChange={(e) => setLinkLabel(e.target.value)} maxLength={40} placeholder="Learn more" disabled={!linkUrl.trim()} />
          </Field>
          <Field label="Button link (optional)" hint={linkBad ? 'Start with https:// or with / for a page on STAAD, e.g. /plans.' : 'A web address, or a page on STAAD like /plans.'}>
            <Input value={linkUrl} onChange={(e) => setLinkUrl(e.target.value)} maxLength={500} placeholder="https://… or /plans" style={linkBad ? { borderColor: '#dc2626' } : undefined} />
          </Field>
        </div>

        <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
          <div className="space-y-1.5">
            <p className="text-sm font-semibold" style={{ color: 'var(--ink-muted)' }}>Show until</p>
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Show until"
                value={hasEnd ? 'time' : 'removed'}
                onChange={(e) => setHasEnd(e.target.value === 'time')}
                className="rounded-xl px-3 py-2.5 text-sm focus-visible:outline-none"
                style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)', color: 'var(--ink)' }}
              >
                <option value="removed">I take it down</option>
                <option value="time">A date and time</option>
              </select>
              {hasEnd && (
                <Input type="datetime-local" aria-label="End time" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} min={toLocalInput(new Date().toISOString())} style={{ width: 'auto' }} />
              )}
            </div>
          </div>
          <div className="pb-2.5">
            <Checkbox checked={dismissible} onChange={setDismissible} label="Let people close it" />
          </div>
        </div>

        <div className="space-y-1.5">
          <p className="text-sm font-semibold" style={{ color: 'var(--ink-muted)' }}>Preview</p>
          <div className="rounded-2xl p-3" style={{ background: 'var(--bg, transparent)', border: '1px dashed var(--glass-border)' }}>
            <BannerView
              banner={{
                tone,
                title: title.trim() || null,
                message: message.trim() || 'Your message appears here.',
                linkLabel: linkLabel.trim() || null,
                linkUrl: !linkBad && linkUrl.trim() ? linkUrl.trim() : null,
                dismissible,
              }}
              onDismiss={() => {}}
            />
          </div>
          <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
            {dismissible ? 'People who close it won\'t see it again until you publish a change.' : 'Stays on every page until it ends or you take it down.'}
          </p>
        </div>
      </div>
    </Modal>
  );
}
