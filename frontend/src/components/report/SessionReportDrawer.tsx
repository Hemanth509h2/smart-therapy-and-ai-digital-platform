'use client';

import { useEffect, useRef, useState } from 'react';
import { EmptyState, toast } from '@/components/practice/ui';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import SessionReportView from '@/components/report/SessionReportView';
import { Loader2, Sparkles, RefreshCw, Pencil, Save } from 'lucide-react';
import { fmtListDate, fullName, type PracticeSession } from '@/lib/practice';
import { apiFetch } from '@/lib/api';
import { apiErrorMessage, caughtErrorMessage } from '@/lib/apiError';

// View / generate / edit the AI session report for one session. Shared by the
// Sessions list and the client profile's Session History tab.
//
// Generation runs in the background on the server (it can take longer than a
// request may stay open): POST /api/session-report answers 202 with a `job`,
// and this polls GET /api/session-report until the job is done or failed.

const POLL_MS = 3000;
// The server marks a job that outlived its process as failed after a few
// minutes; stop polling a little after that regardless.
const POLL_LIMIT_MS = 6 * 60 * 1000;

interface ReportJob {
  status: 'pending' | 'done' | 'failed';
  startedAt: number;
  finishedAt?: number;
  error?: string;
}

async function fetchReport(sessionId: string): Promise<{ report: any; stats: any; job: ReportJob | null }> {
  const r = await apiFetch(`/api/session-report?sessionId=${sessionId}`);
  if (r.status === 404) return { report: null, stats: null, job: null }; // not generated yet
  if (!r.ok) throw new Error(await apiErrorMessage(r, 'load the session report'));
  const d = await r.json();
  return { report: d.report ?? null, stats: d.stats ?? null, job: d.job ?? null };
}
export default function SessionReportDrawer({
  session,
  onClose,
}: {
  session: PracticeSession | null;
  onClose: () => void;
}) {
  const [report, setReport] = useState<any>(null);
  const [reportStats, setReportStats] = useState<any>(null);
  const [reportLoading, setReportLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [savingReport, setSavingReport] = useState(false);

  // Which session the drawer shows now: a poll for another session stops.
  const currentId = useRef<string | null>(null);

  // Poll until the background job finishes, then show its report.
  const pollJob = async (sessionId: string, announce: boolean) => {
    setGenerating(true);
    const until = Date.now() + POLL_LIMIT_MS;
    try {
      while (currentId.current === sessionId) {
        await new Promise((r) => setTimeout(r, POLL_MS));
        if (currentId.current !== sessionId) return;
        const d = await fetchReport(sessionId);
        if (d.job?.status === 'pending' && Date.now() < until) continue;
        if (d.job?.status === 'failed') throw new Error(d.job.error || "We couldn't generate the report. Please try again.");
        if (d.job?.status === 'pending') throw new Error('The report is taking longer than expected. Check back in a few minutes.');
        setReport(d.report);
        setReportStats(d.stats);
        if (announce) toast('The session report was generated.');
        return;
      }
    } catch (e) {
      if (currentId.current === sessionId) toast(caughtErrorMessage(e, 'generate the report'), 'error');
    } finally {
      if (currentId.current === sessionId) setGenerating(false);
    }
  };

  useEffect(() => {
    setEditing(false);
    setReport(null);
    setGenerating(false);
    currentId.current = session?.id ?? null;
    if (!session) return;
    const sessionId = session.id;
    setReportLoading(true);
    fetchReport(sessionId)
      .then((d) => {
        if (currentId.current !== sessionId) return;
        setReport(d.report);
        setReportStats(d.stats);
        // Still being generated (e.g. started when the call ended): wait for it.
        if (d.job?.status === 'pending') pollJob(sessionId, false);
      })
      .catch((e) => {
        setReport(null);
        toast(caughtErrorMessage(e, 'load the session report'), 'error');
      })
      .finally(() => setReportLoading(false));
    return () => {
      currentId.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  const generateReport = async (sessionId: string) => {
    setGenerating(true);
    try {
      const res = await apiFetch('/api/session-report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      });
      if (!res.ok) throw new Error(await apiErrorMessage(res, 'generate the report'));
      const data = await res.json();
      if (data.job) {
        // 202: started (or already running) in the background.
        await pollJob(sessionId, true);
        return;
      }
      setReport(data.report);
      setReportStats(data.stats);
      toast('The session report was generated.');
      setGenerating(false);
    } catch (e) {
      toast(caughtErrorMessage(e, 'generate the report'), 'error');
      setGenerating(false);
    }
  };

  const saveReport = async () => {
    if (!session || !report) return;
    setSavingReport(true);
    try {
      const res = await apiFetch('/api/session-report', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: session.id, content: draft }),
      });
      if (!res.ok) throw new Error(await apiErrorMessage(res, 'save your changes to the report'));
      const data = await res.json();
      setReport(data.report);
      setEditing(false);
      toast('Your changes to the report were saved.');
    } catch (e) {
      toast(caughtErrorMessage(e, 'save your changes to the report'), 'error');
    } finally {
      setSavingReport(false);
    }
  };

  return (
    <Dialog open={!!session} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        showCloseButton
        className="staad-ui ds-dialog flex flex-col gap-0 overflow-hidden p-0"
        style={{
          width: 'min(960px, calc(100vw - 32px))',
          maxWidth: 'none',
          maxHeight: 'calc(100dvh - 32px)',
        }}
      >
        <div className="shrink-0 border-b px-6 py-5" style={{ borderColor: 'var(--ds-border)' }}>
          <DialogTitle className="ds-title text-[24px] leading-tight">Session report</DialogTitle>
          {session && (
            <p className="ds-muted mt-0.5 text-[13px]">
              {fullName(session.client)} · {fmtListDate(session.scheduledAt)}
            </p>
          )}
        </div>
        <div className="min-h-0 overflow-y-auto px-6 py-5">
          {reportLoading || generating ? (
          <div className="flex flex-col items-center justify-center gap-3 py-16">
            <Loader2 className="h-7 w-7 animate-spin" style={{ color: 'var(--ds-clay)' }} />
            <p className="ds-muted text-[13.5px]">{generating ? 'Generating report…' : 'Loading…'}</p>
          </div>
        ) : !report ? (
          <EmptyState compact title="No report yet" body="Generate an AI draft from the session transcript and notes.">
            {session && (
              <button className="ds-btn ds-btn-clay" onClick={() => generateReport(session.id)}>
                <Sparkles className="h-4 w-4" /> Generate report
              </button>
            )}
          </EmptyState>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="ds-muted text-[12px]">
                {report.editedByTherapist ? 'Edited by therapist' : 'AI-generated draft'}
                {report.model ? ` · ${report.model}` : ''}
              </span>
              {!editing && session && (
                <div className="flex gap-2">
                  <button className="ds-btn ds-btn-sm ds-btn-outline" onClick={() => generateReport(session.id)}>
                    <RefreshCw className="h-4 w-4" /> Regenerate
                  </button>
                  <button
                    className="ds-btn ds-btn-sm ds-btn-clay"
                    onClick={() => {
                      setDraft(report.content);
                      setEditing(true);
                    }}
                  >
                    <Pencil className="h-4 w-4" /> Edit
                  </button>
                </div>
              )}
            </div>
            {editing ? (
              <>
                <textarea
                  value={draft}
                  autoFocus
                  onChange={(e) => setDraft(e.target.value)}
                  className="ds-input leading-relaxed"
                  style={{ minHeight: '60vh', resize: 'vertical' }}
                  aria-label="Report content"
                />
                <div className="flex justify-end gap-2">
                  <button className="ds-btn ds-btn-sm ds-btn-ghost" onClick={() => setEditing(false)}>
                    Cancel
                  </button>
                  <button className="ds-btn ds-btn-sm ds-btn-clay" onClick={saveReport} disabled={savingReport}>
                    {savingReport ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Save
                  </button>
                </div>
              </>
            ) : (
              <div className="rounded-2xl p-5" style={{ background: '#ffffff', border: '1px solid var(--ds-border)' }}>
                <SessionReportView
                  content={report.content}
                  stats={reportStats}
                  meta={{
                    clientName: fullName(session?.client) || undefined,
                    dateLabel: new Date(report.generatedAt || session?.scheduledAt || Date.now()).toLocaleDateString('en-GB', {
                      day: 'numeric',
                      month: 'long',
                      year: 'numeric',
                    }),
                    statusLabel: report.editedByTherapist ? 'Edited by therapist' : 'AI-generated draft',
                  }}
                />
              </div>
            )}
          </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
