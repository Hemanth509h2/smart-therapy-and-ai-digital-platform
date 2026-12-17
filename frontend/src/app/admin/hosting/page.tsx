'use client';

// Admin > Settings > Database & hosting: live storage of both databases and
// the CPU, memory and disk of the machines the frontend, backend and AI
// service run on (GET /api/admin/usage/infra, which needs the settings
// permission). Moved here from Usage & cost, which is for the selected period.

import React from 'react';
import { Cpu, Database, HardDrive, MemoryStick, Server } from 'lucide-react';
import { AdminPage, Badge, Btn, Card, ErrorBanner, Section, Spinner, useAdminQuery } from '@/components/admin/kit';
import { fmtBytes as bytes, inr, num } from '@/lib/adminApi';

interface DbUsage {
  label: string;
  holds: string;
  ok: boolean;
  bytes: number;
  limitBytes: number;
  connections: number;
  tableCount: number;
  rows: number;
  tables: { name: string; rows: number; bytes: number }[];
}

interface Infra {
  checkedAt: string;
  databases: DbUsage[];
  // Frontend, backend and AI service, each reporting its own machine.
  servers: ServerReport[];
  fixed: { hostingMonthlyInr: number; databaseMonthlyInr: number };
}

interface HostStats {
  platform: string;
  hosting: 'server' | 'vercel';
  cpus: number;
  load: number[];
  uptimeSec: number;
  memory: { total: number; free: number };
  disk: { total: number; free: number } | null;
  container: { used: number; limit: number | null } | null;
  process: { runtime: string; uptimeSec: number; rss: number };
}

type ServerReport =
  | { name: string; ok: true; stats: HostStats }
  // hosting 'cloudflare': a Worker, with no machine of its own to measure.
  | { name: string; ok: false; reason: string; hosting?: 'cloudflare'; workers?: WorkerStats; workersNote?: string };

// A Worker's traffic over the last 24 hours, from Cloudflare's analytics
// (backend-express/src/lib/admin/workers-stats.ts). Times in milliseconds.
interface WorkerStats {
  script: string;
  periodHours: number;
  requests: number;
  errors: number;
  subrequests: number;
  cpuP50Ms: number;
  cpuP99Ms: number;
  wallP50Ms: number;
  wallP99Ms: number;
}

const msText = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${n < 10 ? n.toFixed(1) : Math.round(n)} ms`);

function WorkerFigures({ w }: { w: WorkerStats }) {
  const errorRate = w.requests ? (w.errors / w.requests) * 100 : 0;
  const tiles = [
    { label: `Requests (${w.periodHours} h)`, value: num(w.requests), hint: `${num(w.subrequests)} calls out (database, APIs)` },
    {
      label: 'Errors',
      value: num(w.errors),
      hint: w.requests ? `${errorRate < 0.1 && w.errors ? '<0.1' : errorRate.toFixed(1)}% of requests` : 'No requests',
      bad: errorRate >= 1,
    },
    { label: 'CPU per request', value: msText(w.cpuP50Ms), hint: `median · slowest 1%: ${msText(w.cpuP99Ms)}` },
    { label: 'Response time', value: msText(w.wallP50Ms), hint: `median · slowest 1%: ${msText(w.wallP99Ms)}` },
  ];
  return (
    <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
      {tiles.map((t) => (
        <div key={t.label} className="space-y-0.5">
          <div className="text-xs font-semibold" style={{ color: 'var(--ink-muted)' }}>{t.label}</div>
          <div className="text-lg font-bold tabular-nums" style={{ color: t.bad ? '#dc2626' : 'var(--ink)' }}>{t.value}</div>
          <div className="text-xs" style={{ color: 'var(--ink-muted)' }}>{t.hint}</div>
        </div>
      ))}
    </div>
  );
}

function duration(sec: number) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  return d ? `${d}d ${h}h` : `${h}h ${Math.floor((sec % 3600) / 60)}m`;
}


export default function AdminHostingPage() {
  return (
    <AdminPage
      title="Database & hosting"
      description="Database storage and the servers STAAD runs on, live right now."
      permission="settings"
    >
      <InfraSection />
    </AdminPage>
  );
}

// One machine: the frontend's, the backend's or the AI service's.
function ServerCard({ server }: { server: ServerReport }) {
  const s = server.ok ? server.stats : null;
  const vercel = s?.hosting === 'vercel';
  const cloudflare = !server.ok && server.hosting === 'cloudflare';
  return (
    <Card className="space-y-4">
      <div className="flex items-start gap-2">
        <Server className="mt-0.5 h-4 w-4" style={{ color: 'var(--ink-muted)' }} />
        <div className="flex-1">
          <h3 className="text-sm font-semibold" style={{ color: 'var(--ink)' }}>{server.name} server</h3>
          <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
            {cloudflare
              ? `Cloudflare Workers · serverless${!server.ok && server.workers ? ` · Worker "${server.workers.script}", last ${server.workers.periodHours} hours` : ''}`
              : !s
              ? 'Not reporting'
              : vercel
                // Each request may run on a different short-lived function, so
                // these numbers describe whichever one answered.
                ? `Vercel serverless function · ${s.platform} · numbers are for the instance that answered`
                : `${s.platform} · up ${duration(s.uptimeSec)}`}
          </p>
        </div>
        {cloudflare ? <Badge tone="neutral">Cloudflare Workers</Badge> : !server.ok && <Badge tone="warn">No data</Badge>}
      </div>
      {cloudflare && !server.ok ? (
        server.workers ? (
          <WorkerFigures w={server.workers} />
        ) : (
          <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>{server.workersNote ?? server.reason}</p>
        )
      ) : !s ? (
        <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>{!server.ok && server.reason}</p>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <div className="space-y-1">
            <div className="flex items-center gap-1.5 text-xs font-semibold" style={{ color: 'var(--ink)' }}>
              <Cpu className="h-3.5 w-3.5" /> CPU
            </div>
            <Meter label={`Load (1 min) on ${s.cpus} cores`} used={s.load[0]} total={s.cpus} format={(n) => n.toFixed(2)} />
            <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>5 min {s.load[1]} · 15 min {s.load[2]}</p>
          </div>
          <div className="space-y-1">
            <div className="flex items-center gap-1.5 text-xs font-semibold" style={{ color: 'var(--ink)' }}>
              <MemoryStick className="h-3.5 w-3.5" /> Memory
            </div>
            <Meter label={vercel ? 'Function' : 'Whole server'} used={s.memory.total - s.memory.free} total={s.memory.total} format={bytes} />
            {s.container && s.container.limit && <Meter label="Container" used={s.container.used} total={s.container.limit} format={bytes} />}
            <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
              {s.process.runtime} process {bytes(s.process.rss)} · restarted {duration(s.process.uptimeSec)} ago
            </p>
          </div>
          <div className="space-y-1">
            <div className="flex items-center gap-1.5 text-xs font-semibold" style={{ color: 'var(--ink)' }}>
              <HardDrive className="h-3.5 w-3.5" /> Disk
            </div>
            {s.disk ? (
              <Meter label="Server disk" used={s.disk.total - s.disk.free} total={s.disk.total} format={bytes} />
            ) : (
              <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
                {vercel ? 'None: Vercel functions have no disk of their own.' : 'Not available.'}
              </p>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}

function InfraSection() {
  const { data, loading, error, reload } = useAdminQuery<Infra>('/api/admin/usage/infra', 'load database and hosting usage');

  return (
    <Section
      title="Database & hosting"
      description="Live right now."
      actions={<Btn size="sm" variant="ghost" loading={loading} onClick={reload}>Refresh</Btn>}
    >
      {error && <ErrorBanner message={error} onRetry={reload} />}
      {!data ? (
        loading ? <div className="flex justify-center py-10"><Spinner /></div> : null
      ) : (
        <>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {data.databases.map((db) => (
              <Card key={db.label} className="space-y-3">
                <div className="flex items-start gap-2">
                  <Database className="mt-0.5 h-4 w-4" style={{ color: 'var(--ink-muted)' }} />
                  <div className="flex-1">
                    <h3 className="text-sm font-semibold" style={{ color: 'var(--ink)' }}>{db.label}</h3>
                    <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>{db.holds}</p>
                  </div>
                  {!db.ok && <Badge tone="bad">Could not read</Badge>}
                </div>
                <Meter label="Storage" used={db.bytes} total={db.limitBytes} format={bytes} />
                <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs" style={{ color: 'var(--ink-muted)' }}>
                  <span>{num(db.tableCount)} tables</span>
                  <span>~{num(db.rows)} rows</span>
                  <span>{num(db.connections)} open connections</span>
                </div>
                {db.tables.length > 0 && (
                  <table className="w-full text-xs tabular-nums">
                    <thead>
                      <tr style={{ color: 'var(--ink-muted)' }}>
                        <th className="py-1 text-left font-semibold">Largest tables</th>
                        <th className="py-1 text-right font-semibold">Rows</th>
                        <th className="py-1 text-right font-semibold">Size</th>
                      </tr>
                    </thead>
                    <tbody style={{ color: 'var(--ink)' }}>
                      {db.tables.map((tb) => (
                        <tr key={tb.name} style={{ borderTop: '1px solid var(--glass-border)' }}>
                          <td className="py-1">{tb.name}</td>
                          <td className="py-1 text-right">{num(tb.rows)}</td>
                          <td className="py-1 text-right">{bytes(tb.bytes)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </Card>
            ))}
          </div>

          <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
            Hosting {inr(data.fixed.hostingMonthlyInr)}/month in total.
          </p>
          {data.servers.map((server) => (
            <ServerCard key={server.name} server={server} />
          ))}
        </>
      )}
    </Section>
  );
}

function Meter({ label, used, total, format }: { label: string; used: number; total: number; format: (n: number) => string }) {
  const pct = total > 0 ? Math.min(100, (used / total) * 100) : 0;
  const color = pct >= 90 ? '#dc2626' : pct >= 75 ? '#b45309' : 'var(--sage)';
  return (
    <div className="space-y-1">
      <div className="flex justify-between text-xs" style={{ color: 'var(--ink-muted)' }}>
        <span>{label}</span>
        <span className="tabular-nums">
          {format(used)} / {format(total)} ({Math.round(pct)}%)
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full" style={{ background: 'var(--glass-border)' }} role="meter" aria-label={label} aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
        <div className="h-full rounded-full" style={{ width: `${pct}%`, background: color }} />
      </div>
    </div>
  );
}
