'use client';

import { Suspense, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { usePracticeData } from '@/hooks/usePracticeData';
import { useAuthStore } from '@/store/useAuthStore';
import { StaadShell } from '@/components/staad/Shell';
import { TopBar } from '@/components/staad/TopBar';
import {
  Badge,
  Btn,
  Chips,
  EmptyCard,
  Notch,
  SearchBox,
  cx,
} from '@/components/staad/parts';
import { IconArrowRightXs, IconModules, IconPlus, IconSessions } from '@/components/staad/icons';
import { Play } from 'lucide-react';
import { toast } from '@/components/practice/ui';
import { AddClientDialog, StartSessionDialog } from '@/components/practice/dialogs';
import { MODULE_CATEGORIES, resolveAllowedModuleIds } from '@/lib/modules';
import { MODULE_DETAILS, type Approach } from '@/lib/moduleDetails';
import { useModuleSettings } from '@/hooks/useModuleSettings';
import { useActivePlan } from '@/hooks/useActivePlan';
import { promptForPlan } from '@/lib/api';
import { useErrorToast } from '@/components/practice/useErrorToast';

const CATEGORY_LABEL: Record<string, string> = {
  sld: 'SLD',
  adhd: 'ADHD',
  'anxiety-dep': 'Anxiety & Depression',
  id: 'Intellectual Disability',
  general: 'General Therapy',
  skill: 'Skill Development',
};

const META = MODULE_DETAILS;

interface ModuleCard {
  id: string;
  name: string;
  emoji: string;
  categoryId: string;
  category: string;
  blurb: string;
  focus: string;
  minutes: string;
  approaches: Approach[];
}

const MODULES: ModuleCard[] = MODULE_CATEGORIES.flatMap((cat) =>
  cat.modules.map((m) => ({
    id: m.id,
    name: m.name,
    emoji: m.emoji,
    categoryId: cat.id,
    category: CATEGORY_LABEL[cat.id] ?? cat.name,
    blurb: META[m.id]?.blurb ?? m.desc,
    focus: META[m.id]?.focus ?? '',
    minutes: META[m.id]?.minutes ?? '10–15',
    approaches: META[m.id]?.approaches ?? [],
  }))
);

const FILTER_OPTIONS = ['All', 'Saved', 'CBT', 'DBT', ...MODULE_CATEGORIES.map((c) => CATEGORY_LABEL[c.id] ?? c.name)];

export default function ModulesPage() {
  return (
    <Suspense fallback={null}>
      <ModulesInner />
    </Suspense>
  );
}

const SAVED_KEY = 'staad-saved-modules';

function ModulesInner() {
  const router = useRouter();
  const params = useSearchParams();
  const { uid, role } = useAuthStore();
  const { profile, sessions, clients, error, refresh } = usePracticeData();
  useErrorToast(error, refresh);

  useEffect(() => {
    if (!uid) router.push('/auth');
  }, [uid, router]);

  const isTherapist = role === 'THERAPIST';
  // Opening a module on its own (no session) needs an active plan. Without
  // one it isn't offered: the card starts a session as before. Unknown (still
  // loading) counts as allowed; /modules/try checks again.
  const hasPlan = useActivePlan(isTherapist ? profile?.id : undefined);
  const canOpenAlone = isTherapist && hasPlan !== false;
  // Using a module in a session starts one: with no active plan, offer a plan instead.
  const openLaunch = (m: { id: string; name: string }) =>
    hasPlan === false
      ? promptForPlan('You need an active plan to start a session. Choose a plan to continue.')
      : setLaunch(m);

  const [filter, setFilter] = useState('All');
  const [search, setSearch] = useState('');
  const [saved, setSaved] = useState<Set<string>>(new Set());
  const [launch, setLaunch] = useState<{ id: string; name: string } | null>(null);
  const [addOpen, setAddOpen] = useState(false);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(SAVED_KEY);
      if (raw) setSaved(new Set(JSON.parse(raw)));
    } catch {}
  }, []);

  const toggleSaved = (id: string) =>
    setSaved((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      try {
        localStorage.setItem(SAVED_KEY, JSON.stringify([...next]));
      } catch {}
      return next;
    });

  // Deep links from the dashboard toolkit: ?category=CBT or ?q=grounding
  useEffect(() => {
    const cat = params.get('category');
    const q = params.get('q');
    if (cat && FILTER_OPTIONS.includes(cat)) setFilter(cat);
    if (q) setSearch(q);
  }, [params]);

  // Therapists follow per-therapist permissions; clients can freely practice activities
  const allowed = useMemo(() => {
    if (!isTherapist) return new Set(MODULES.map((m) => m.id));
    return new Set(resolveAllowedModuleIds(profile));
  }, [isTherapist, profile]);
  // Modules an admin switched off globally are hidden; featured ones are badged.
  const { disabled, featured } = useModuleSettings();
  const available = useMemo(() => MODULES.filter((m) => !disabled.has(m.id)), [disabled]);

  const q = search.trim().toLowerCase();
  const filtered = available.filter((m) => {
    if (filter === 'Saved') return saved.has(m.id);
    if (filter === 'CBT' || filter === 'DBT') return m.approaches.includes(filter as 'CBT' | 'DBT');
    return filter === 'All' || m.category === filter;
  }).filter(
    (m) => !q || [m.name, m.blurb, m.focus, m.category, ...m.approaches].some((v) => v.toLowerCase().includes(q))
  );

  const counts: Record<string, number> = {
    All: available.length,
    Saved: saved.size,
    CBT: available.filter((m) => m.approaches.includes('CBT')).length,
    DBT: available.filter((m) => m.approaches.includes('DBT')).length,
  };

  const chipOptions = ['All', 'Saved', 'CBT', 'DBT', ...MODULE_CATEGORIES.map((c) => CATEGORY_LABEL[c.id] ?? c.name)].map(
    (key) => ({
      key,
      label: key,
      count: counts[key] ?? available.filter((m) => m.category === key).length,
    })
  );

  return (
    <StaadShell>
      <TopBar sessions={sessions} />

      <div className="phead">
        <div>
          <div className="eyebrow">{isTherapist ? 'Therapy toolkit' : 'Interactive Activities & Games'}</div>
          <h1 className="phead__title">{isTherapist ? 'Modules' : 'Activities & Games'}</h1>
          <p className="phead__lead">
            {canOpenAlone
              ? 'Open any module on its own to preview it or use it with a client in person, or run it live in a session.'
              : isTherapist
              ? 'Activities you can run live with a client in the session room.'
              : 'Interactive 3D games and exercises to build communication, focus, and life skills.'}
          </p>
        </div>
        <div className="phead__acts">
          {isTherapist && (
            <Btn icon={<IconPlus />} variant="primary" onClick={() => openLaunch({ id: '', name: '' })}>
              Start a Session
            </Btn>
          )}
        </div>
      </div>

      <div className="toolbar">
        <Chips value={filter} onChange={setFilter} options={chipOptions} />
        <span style={{ flex: 1 }} />
        <div style={{ maxWidth: 320, flex: 1, display: 'flex' }}>
          <SearchBox value={search} onChange={setSearch} placeholder="Search modules" label="Search modules" />
        </div>
      </div>

      {filtered.length === 0 ? (
        <EmptyCard
          mark={<IconModules />}
          title={filter === 'Saved' ? 'Nothing saved yet' : 'No modules match that'}
          body={
            filter === 'Saved'
              ? 'Save a module from any card to keep it here for quick access.'
              : 'Try a different search term or category.'
          }
          action={
            <Btn
              onClick={() => {
                setSearch('');
                setFilter('All');
              }}
            >
              Clear filters
            </Btn>
          }
        />
      ) : (
        <div className="grid3">
          {filtered.map((m) => {
            const locked = isTherapist ? !allowed.has(m.id) : false;
            const isSaved = saved.has(m.id);
            return (
              <article key={m.id} className={cx('card mod', locked && 'card--grey', isSaved && !locked && 'card--lime')}>
                <Notch width={52}>
                    <button
                      type="button"
                      className="nbtn arrow"
                      aria-label={locked ? `${m.name} is not enabled for your account` : `Open ${m.name}`}
                      onClick={() =>
                        locked
                          ? toast('That module is not enabled for your account yet.', 'error')
                          : canOpenAlone
                            // Opens the module on its own, no session needed.
                            ? router.push(`/modules/try/${m.id}`)
                            : openLaunch({ id: m.id, name: m.name })
                      }
                    >
                      <IconArrowRightXs />
                    </button>
                </Notch>

                <span className="mod__ic" aria-hidden>
                  <span style={{ fontSize: 24, lineHeight: '24px' }}>{m.emoji}</span>
                </span>

                <div>
                  <h3 className="mod__t">{m.name}</h3>
                  <p className="mod__p">{m.blurb}</p>
                </div>

                <div className="mod__foot">
                  <div className="mod__meta">
                    <span>{m.category}</span>
                    <span>{m.minutes} min</span>
                  </div>
                  <div className="mod__meta" style={{ gap: 8 }}>
                    {locked ? (
                      <Badge tone="gray">Locked</Badge>
                    ) : featured.has(m.id) ? (
                      <Badge tone="green">Featured</Badge>
                    ) : (
                      <span>{m.focus}</span>
                    )}
                    <button
                      type="button"
                      className="as-button"
                      aria-pressed={isSaved}
                      aria-label={isSaved ? `Remove ${m.name} from saved` : `Save ${m.name}`}
                      onClick={() => toggleSaved(m.id)}
                      style={{ fontSize: 11.5, fontWeight: 700, textDecoration: 'underline' }}
                    >
                      {isSaved ? 'Saved' : 'Save'}
                    </button>
                  </div>
                  {canOpenAlone && !locked && (
                    // Try: open the module on its own (no session, no client).
                    // Use in session: pick a client and start a live session.
                    <div className="mod__acts">
                      <Btn
                        sm
                        variant={isSaved ? 'onlime' : 'primary'}
                        icon={<Play size={14} aria-hidden />}
                        onClick={() => router.push(`/modules/try/${m.id}`)}
                        aria-label={`Try ${m.name}`}
                      >
                        Try
                      </Btn>
                      <Btn
                        sm
                        icon={<IconSessions />}
                        onClick={() => openLaunch({ id: m.id, name: m.name })}
                        aria-label={`Use in session: ${m.name}`}
                      >
                        Use in session
                      </Btn>
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      <StartSessionDialog
        open={!!launch}
        onOpenChange={(open) => !open && setLaunch(null)}
        clients={clients}
        sessions={sessions}
        moduleId={launch?.id || undefined}
        onAddClient={() => {
          setLaunch(null);
          setAddOpen(true);
        }}
      />
      <AddClientDialog open={addOpen} onOpenChange={setAddOpen} onCreated={refresh} />
    </StaadShell>
  );
}
