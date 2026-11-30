'use client';

// One module on its own, in the same stage the session room uses, with no
// session, client or call behind it. Shared by the admin "Try module" page and
// the therapist's "Open module" page; each provisions its own private Firestore
// room (modules keep their state there) and passes its id in as `sessionId`.
// The LiveKit room is never connected: there is no call, only the module.

import { useEffect, useMemo, useState } from 'react';
import { RoomContext } from '@livekit/components-react';
import { Room } from 'livekit-client';
import { ChevronLeft, Lock, LockOpen } from 'lucide-react';
import { RC } from '@/components/session/roomTheme';
import ModuleStage from '@/components/session/ModuleStage';
import { ModuleContent, SkillModuleView } from '@/components/GlassModulePanel';
import { Spinner } from '@/components/admin/kit';
import { isSkillModule, type ModuleItem } from '@/lib/modules';

type Role = 'therapist' | 'client';

export default function ModulePreviewRoom({
  mod,
  sessionId,
  backLabel,
  onBack,
  badge = 'Preview',
  clientLabel = 'As patient',
}: {
  mod: ModuleItem;
  /** The private room's id; null while it is being provisioned. */
  sessionId: string | null;
  backLabel: string;
  onBack: () => void;
  badge?: string;
  clientLabel?: string;
}) {
  const room = useMemo(() => new Room(), []);
  const [viewAs, setViewAs] = useState<Role>('therapist');
  const [isLocked, setIsLocked] = useState(false);

  useEffect(() => () => void room.disconnect(), [room]);

  const toolBtn = (active = false): React.CSSProperties => ({
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    height: 36,
    padding: '0 12px',
    borderRadius: 10,
    border: `1px solid ${active ? RC.green : RC.border}`,
    background: active ? RC.tileActive : RC.panel,
    color: active ? RC.greenDark : RC.ink,
    fontSize: 13,
    fontWeight: 600,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  });

  // The role and lock change how most modules behave: the therapist drives,
  // the patient follows and is read-only while locked.
  const dark = isSkillModule(mod.id);
  const toolbar = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', flexShrink: 0 }}>
      <button onClick={onBack} style={toolBtn()}>
        <ChevronLeft size={16} /> {backLabel}
      </button>
      <div style={{ flex: 1, minWidth: 0, fontSize: 15, fontWeight: 700, color: dark ? '#fff' : RC.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {mod.emoji} {mod.name}
        <span style={{ marginLeft: 8, fontSize: 12, fontWeight: 600, color: dark ? 'rgba(255,255,255,0.65)' : RC.inkMuted }}>{badge}</span>
      </div>
      <div style={{ display: 'flex', gap: 4 }} role="group" aria-label="View as">
        {(['therapist', 'client'] as const).map((r) => (
          <button key={r} onClick={() => setViewAs(r)} style={toolBtn(viewAs === r)} aria-pressed={viewAs === r}>
            {r === 'therapist' ? 'As therapist' : clientLabel}
          </button>
        ))}
      </div>
      <button onClick={() => setIsLocked((l) => !l)} style={toolBtn(isLocked)} title="Therapist control: the patient can only watch while locked">
        {isLocked ? <Lock size={15} /> : <LockOpen size={15} />} {isLocked ? 'Locked' : 'Unlocked'}
      </button>
    </div>
  );

  return (
    <RoomContext.Provider value={room}>
      {!sessionId ? (
        <div className="flex h-screen items-center justify-center" style={{ background: RC.pageBg }}>
          <Spinner />
        </div>
      ) : dark ? (
        /* Skill modules get the dark full canvas of SkillDevLayout, minus its
           video bubbles and call controls (there is no call here). */
        <div style={{ width: '100vw', height: '100vh', background: '#101b18', display: 'flex', flexDirection: 'column', gap: 12, padding: '12px 16px' }}>
          {toolbar}
          <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', justifyContent: 'center', overflow: 'hidden' }}>
            <SkillModuleView key={viewAs} moduleId={mod.id} sessionId={sessionId} role={viewAs} isLocked={isLocked} />
          </div>
        </div>
      ) : (
        <div style={{ width: '100vw', height: '100vh', background: RC.pageBg, display: 'flex', flexDirection: 'column', gap: 12, padding: '12px 16px' }}>
          {toolbar}
          <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
            <ModuleStage
              activeModule={mod.id}
              timerStr={badge}
              onlineCount={1}
              isTherapist={viewAs === 'therapist'}
              isLocked={isLocked}
              onLockToggle={() => setIsLocked((l) => !l)}
              onClose={onBack}
            >
              <ModuleContent
                key={viewAs}
                activeModule={mod.id}
                sessionId={sessionId}
                role={viewAs}
                isLocked={isLocked}
                isTherapist={viewAs === 'therapist'}
              />
            </ModuleStage>
          </div>
        </div>
      )}
    </RoomContext.Provider>
  );
}
