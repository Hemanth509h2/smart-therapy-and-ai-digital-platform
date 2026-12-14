'use client';

import { useEffect, useState } from 'react';
import { Loader2, MessageSquarePlus } from 'lucide-react';
import { useAuthStore } from '@/store/useAuthStore';
import { DsDialog, Field, toast } from '@/components/practice/ui';
import { Btn } from '@/components/staad/parts';
import { fullName } from '@/lib/practice';
import { apiFetch } from '@/lib/api';
import { caughtErrorMessage, toastApiError } from '@/lib/apiError';

const NEEDS = [
  ['sessions', 'Sessions a month'],
  ['clients', 'Active clients'],
  ['aiReports', 'AI session reports a month'],
  ['sttMinutes', 'Live-transcription minutes a month'],
] as const;
type Need = (typeof NEEDS)[number][0];
const blank: Record<Need, string> = { sessions: '', clients: '', aiReports: '', sttMinutes: '' };

/**
 * "Need a different plan?" on the Plans page. Sends the admin a support
 * ticket (category "Custom plan": the admin Support inbox + support email)
 * with what the professional needs. The admin then makes a plan just for them
 * (Admin > Plans, "Who can see it"), which shows up here marked "Made for you".
 */
export function PlanContactAdmin() {
  const { email, role, profile } = useAuthStore();
  const [open, setOpen] = useState(false);
  const [needs, setNeeds] = useState(blank);
  const [voice, setVoice] = useState(true);
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (open) {
      setNeeds(blank);
      setVoice(true);
      setMessage('');
    }
  }, [open]);

  const filled = NEEDS.some(([k]) => needs[k].trim()) || message.trim();

  const submit = async () => {
    if (!filled) return void toast('Tell us what you need: fill in a number or write a message.', 'warning');
    for (const [k, label] of NEEDS) {
      const v = needs[k].trim();
      if (v && !(Number.isInteger(Number(v)) && Number(v) >= 0)) return void toast(`${label} must be a whole number.`, 'warning');
    }
    const replyTo = email || profile?.email;
    if (!replyTo) return void toast('Your email has not loaded yet. Refresh the page and try again.', 'warning');
    const name = fullName(profile);
    const lines = [
      `${name || 'A professional'} (${replyTo}) is asking for a plan made for them.`,
      '',
      ...NEEDS.map(([k, label]) => `${label}: ${needs[k].trim() || 'not given'}`),
      `Voice (text-to-speech): ${voice ? 'yes' : 'no'}`,
      ...(message.trim() ? ['', message.trim()] : []),
      '',
      '---',
      'Make it in Admin > Plans > New plan, with "Who can see it" set to this professional.',
    ];
    setSending(true);
    try {
      const res = await apiFetch('/api/support', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          email: replyTo,
          role,
          category: 'Custom plan',
          subject: `Plan request from ${name || replyTo}`,
          message: lines.join('\n'),
        }),
      });
      if (!res.ok) {
        await toastApiError(res, 'send your request');
        return;
      }
      const data = await res.json().catch(() => ({}));
      toast(
        data.ref
          ? `Request ${data.ref} sent. The admin will email you, and your plan will appear on this page.`
          : 'Request sent. The admin will email you, and your plan will appear on this page.'
      );
      setOpen(false);
    } catch (e) {
      toast(caughtErrorMessage(e, 'send your request'), 'error');
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      <article className="card card--flat" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 16, justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', gap: 14, alignItems: 'flex-start', minWidth: 0, flex: '1 1 320px' }}>
          <span aria-hidden style={{ display: 'inline-flex', padding: 10, borderRadius: 999, background: 'var(--surface)', border: '1px solid var(--line)' }}>
            <MessageSquarePlus size={18} />
          </span>
          <div style={{ minWidth: 0 }}>
            <span className="plan__name" style={{ display: 'block' }}>Need a different plan?</span>
            <p className="mod__p">
              Tell the admin how many sessions, clients, AI reports and transcription minutes you need. They&apos;ll make a plan
              just for you, and it will appear here marked &ldquo;Made for you&rdquo;.
            </p>
          </div>
        </div>
        <Btn variant="primary" onClick={() => setOpen(true)}>
          Contact the admin
        </Btn>
      </article>

      <DsDialog
        open={open}
        onOpenChange={setOpen}
        title="Ask for a plan made for you"
        description="Fill in what you need; leave a box blank if you're not sure. The admin replies by email."
        footer={
          <>
            <button className="ds-btn ds-btn-ghost" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button className="ds-btn ds-btn-clay" onClick={submit} disabled={sending || !filled}>
              {sending && <Loader2 className="animate-spin" />}
              Send request
            </button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {NEEDS.map(([k, label]) => (
              <Field key={k} label={label} htmlFor={`pca-${k}`}>
                <input
                  id={`pca-${k}`}
                  className="ds-input"
                  type="number"
                  min={0}
                  step={1}
                  inputMode="numeric"
                  value={needs[k]}
                  onChange={(e) => setNeeds((n) => ({ ...n, [k]: e.target.value }))}
                />
              </Field>
            ))}
          </div>
          <label className="flex items-center gap-2 text-[13.5px]">
            <input type="checkbox" checked={voice} onChange={(e) => setVoice(e.target.checked)} />
            Include voice (spoken modules and read-aloud translation)
          </label>
          <Field label="Anything else?" htmlFor="pca-msg" hint="For example your budget, or a term of 3 months.">
            <textarea id="pca-msg" className="ds-input" rows={3} value={message} onChange={(e) => setMessage(e.target.value)} maxLength={3000} />
          </Field>
        </div>
      </DsDialog>
    </>
  );
}
