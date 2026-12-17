'use client';

import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import dynamic from 'next/dynamic';
import { MotionConfig } from 'motion/react';
import { useAuthStore } from '@/store/useAuthStore';
import { useSessionStore } from '@/store/useSessionStore';
import { useParams, useRouter } from 'next/navigation';
import { doc, onSnapshot, updateDoc, getDoc } from 'firebase/firestore';
import { auth } from '@/lib/firebase';
import { db } from '@/lib/firestore';
import { Mic, MicOff, Camera, CameraOff, PhoneOff, Settings, Smile, X, GripHorizontal } from 'lucide-react';
import AIConsentBanner from '@/components/session/AIConsentBanner';
import { AIErrorBoundary } from '@/components/session/AIErrorBoundary';
import { useSessionTranscription } from '@/hooks/useSessionTranscription';
import { useAttentionScoring, type AttentionState } from '@/hooks/useAttentionScoring';
import type { AttentionSummary } from '@/lib/attention-scoring';
import { useVideoFrameStyle } from '@/hooks/useVideoTrackDimensions';
import { useTracks, VideoTrack, type TrackReference } from '@livekit/components-react';
import { Track } from 'livekit-client';
import StaadVideo, { useSessionRoom } from '@/components/StaadVideo';
import RemoteVideoArea from '@/components/RemoteVideoArea';
import LocalVideoPip from '@/components/LocalVideoPip';
import ConnectionQualityBadge from '@/components/session/ConnectionQualityBadge';
import VideoStatsBadge from '@/components/session/VideoStatsBadge';
import { SkillModuleView } from '@/components/GlassModulePanel';
import ReactionOverlay from '@/components/ReactionOverlay';
import { resolveAllowedModuleIds, isSkillModule, moduleName as moduleDisplayName } from '@/lib/modules';
import { isLaunchableModuleId } from '@/lib/moduleRegistry';
import { loadModuleSettings } from '@/hooks/useModuleSettings';
import { RC } from '@/components/session/roomTheme';
import type { SidebarPanel } from '@/components/session/sessionPanels';
import CaptionOverlay from '@/components/session/CaptionOverlay';
import TranslationSync from '@/components/session/TranslationSync';
import { useTranslationSettings, pairForRole, writeTranslationSettings } from '@/lib/translation';
import { useCaptionsOnVideo, writeCaptionsOnVideo } from '@/lib/captions';
import { clinicalDoc } from '@/lib/sessionClinical';
import SessionTopBar from '@/components/session/SessionTopBar';
import SessionBottomBar from '@/components/session/SessionBottomBar';
import AISuggestionToast from '@/components/session/AISuggestionToast';
import MoodToast from '@/components/session/MoodToast';
import type { AIInsight } from '@/lib/rag/types';
import WaitingLobby from '@/components/session/WaitingLobby';
import GuestAdmissionGate from '@/components/session/GuestAdmissionGate';
import { DeviceConsentProvider } from '@/components/session/DeviceConsent';
import LobbyRequests from '@/components/session/LobbyRequests';
import LivePresence from '@/components/session/LivePresence';
import { ModuleContent } from '@/components/GlassModulePanel';
import { apiFetch } from '@/lib/api';
import { logModuleEvent } from '@/lib/sessionEvents';
import { clearPracticeData } from '@/hooks/usePracticeData';
import ErrorScreen from '@/components/ErrorScreen';
import { toast } from '@/components/practice/ui';
import { apiErrorMessage, caughtErrorMessage } from '@/lib/apiError';
import { CrisisHelpButton } from '@/components/CrisisHelpline';
import { DeviceSettingsDialog, DeviceWarnBadge, deviceIssueShort, useDeviceToggles } from '@/components/session/mediaDevices';

// Popups and panels that are only opened on demand (or once a module /
// whiteboard starts) load in their own chunks, after the room is up.
const SkillDevLayout = dynamic(() => import('@/components/session/SkillDevLayout'), { ssr: false });
const AIAssistantPopup = dynamic(() => import('@/components/session/AIAssistantPopup'), { ssr: false });
const AINotesPopup = dynamic(() => import('@/components/session/AINotesPopup'), { ssr: false });
const CaptionsPopup = dynamic(() => import('@/components/session/CaptionsPopup'), { ssr: false });
const TherapyModulesPanel = dynamic(() => import('@/components/session/TherapyModulesPanel'), { ssr: false });
const ShareWhiteboardModal = dynamic(
  () => import('@/components/session/WhiteboardStage').then((m) => m.ShareWhiteboardModal),
  { ssr: false }
);
const StaadWhiteboard = dynamic(() => import('@/components/session/StaadWhiteboard'), { ssr: false });
const ModuleStage = dynamic(() => import('@/components/session/ModuleStage'), { ssr: false });

interface SessionState {
  sessionId: string;
  activeModuleId: string | null;
  status?: string;
  participants: Record<string, { uid: string; name: string; role: string; isOnline: boolean; lastSeen?: string }>;
  timestamps: { createdAt: string; updatedAt: string };
}

/* The room colour palette now lives in components/session/roomTheme.ts (same
   values) so the top bar, bottom bar and the swappable panels share one source. */

// Thin wrapper so the transcription hook runs INSIDE <StaadVideo>'s room
// context (it reads the LiveKit room via useSessionRoom). Renders nothing;
// it just relays the recording state up to the page for the status chip.
function TranscriptionBridge({
  sessionId,
  enabled,
  userRole,
  translateTo,
  onState,
}: {
  sessionId: string;
  enabled: boolean;
  userRole: 'therapist' | 'client';
  translateTo?: { therapist: string | null; client: string | null };
  onState: (s: { isRecording: boolean; chunkCount: number; error: string | null }) => void;
}) {
  const { isRecording, chunkCount, error, stopped } = useSessionTranscription({ sessionId, enabled, userRole, translateTo });
  useEffect(() => {
    onState({ isRecording, chunkCount, error });
  }, [isRecording, chunkCount, error, onState]);
  // Say so when captions stop, even with the Captions popup closed. A brief
  // reconnect stays quiet (the popup still shows it).
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => toast(error, stopped ? 'error' : 'warning'), stopped ? 0 : 15_000);
    return () => clearTimeout(timer);
  }, [error, stopped]);
  return null;
}

// Attention scoring, alongside transcription and gated by the SAME consent
// signal. Like <TranscriptionBridge> it must live inside <StaadVideo> to reach
// the LiveKit room, and renders nothing.
//
// The hook itself enforces therapist-only + client-track-only; passing
// userRole through keeps that decision in one place rather than duplicating the
// gate at the call site.
function AttentionBridge({
  sessionId,
  enabled,
  userRole,
  onState,
  summaryRef,
}: {
  sessionId: string;
  enabled: boolean;
  userRole: 'therapist' | 'client';
  onState: (s: AttentionState) => void;
  /** Lifts getSummary up so Analyse can send it with the insight request. */
  summaryRef: React.MutableRefObject<((windowMinutes?: number) => AttentionSummary | null) | null>;
}) {
  const { state, getSummary } = useAttentionScoring({ sessionId, enabled, userRole });
  useEffect(() => {
    onState(state);
  }, [state, onState]);
  useEffect(() => {
    summaryRef.current = getSummary;
    return () => {
      summaryRef.current = null;
    };
  }, [getSummary, summaryRef]);
  return null;
}

export default function SessionRoomPage() {
  // Next 15+ passes `params` as a Promise; read the route segment directly.
  const params = useParams<{ sessionId: string }>();
  const uid = useAuthStore((s) => s.uid);
  // Invite-link guests wait in the waiting room until the therapist admits
  // them; the room (and its Firestore/LiveKit access) only mounts after that.
  // Everyone joins with camera and microphone on (DeviceConsent.tsx).
  if (uid?.startsWith('guest:')) {
    const name = (typeof window !== 'undefined' && sessionStorage.getItem('guestName')) || 'Guest';
    return (
      <DeviceConsentProvider sessionId={params.sessionId}>
        <GuestAdmissionGate sessionId={params.sessionId} selfName={name}>
          <SessionRoom params={params} />
        </GuestAdmissionGate>
      </DeviceConsentProvider>
    );
  }
  return (
    <DeviceConsentProvider sessionId={params.sessionId}>
      <SessionRoom params={params} />
    </DeviceConsentProvider>
  );
}

function SessionRoom({ params }: { params: { sessionId: string } }) {
  const sessionId = params.sessionId;

  const { uid, role, profile } = useAuthStore();
  const { setActiveSessionId, setTherapistControl } = useSessionStore();
  const router = useRouter();

  const isTherapist = role === 'THERAPIST';

  const [sessionState, setSessionState] = useState<SessionState | null>(null);
  // Firebase uids of the others connected to the video room, from LiveKit
  // (see <LivePresence>); null until this browser is connected.
  const [liveUids, setLiveUids] = useState<Set<string> | null>(null);
  const [activeModule, setActiveModule] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [sessionEnded, setSessionEnded] = useState(false);
  // The server refused to start the session: the therapist has no active plan.
  const [planBlocked, setPlanBlocked] = useState(false);
  // The session whose room documents this browser can read: set by the first
  // successful liveSessions snapshot. Every other Firestore listener on this
  // page waits for it. Security rules refuse reads until the server has
  // provisioned the room (PATCH action=start, which can take several seconds),
  // and Firestore never retries a refused listener: one attached too early
  // stays dead for the whole call (no consent, participants or modules).
  const [readySessionId, setReadySessionId] = useState<string | null>(null);
  const roomReady = readySessionId === sessionId;
  const [endedSession, setEndedSession] = useState<{
    clientName: string; therapistName: string; scheduledAt?: string; startedAt?: string; endedAt?: string;
  } | null>(null);
  const [reactionBarOpen, setReactionBarOpen] = useState(false);
  const [isLocked, setIsLocked] = useState(true);
  const [elapsed, setElapsed] = useState(0);
  const startTime = useRef(Date.now());
  const [showConfirm, setShowConfirm] = useState(false);
  const [isModuleActive, setIsModuleActive] = useState(false);

  /* ---- Swappable right sidebar: one of four panels, or none ---- */
  const [activePanel, setActivePanel] = useState<SidebarPanel>(null);
  const [showModulesPopup, setShowModulesPopup] = useState(false);
  // AI Assistant & AI Notes are now floating popups instead of sidebar panels
  const [showAssistantPopup, setShowAssistantPopup] = useState(false);
  const [showNotesPopup, setShowNotesPopup] = useState(false);
  const [showCaptionsPopup, setShowCaptionsPopup] = useState(false);
  // Live captions, for both people: one switch the therapist sets in the
  // Captions popup (lib/captions.ts). Off stops speech-to-text entirely.
  // Null while the setting loads, and treated as off until then.
  const captionsOnVideo = useCaptionsOnVideo(roomReady ? sessionId : '') === true;
  const changeCaptionsOnVideo = (on: boolean) => writeCaptionsOnVideo(sessionId, on);
  const [screenSharing, setScreenSharing] = useState(false);
  // Microphone / camera / speaker picker (Settings button, both roles).
  const [showDeviceSettings, setShowDeviceSettings] = useState(false);
  const [shareWhiteboardAsk, setShareWhiteboardAsk] = useState(false);
  const whiteboardPromptedRef = useRef(false);

  /* Guest joining via an invite link (anonymous Firebase sign-in) has no
     profile row — the /join page stashed the invite's display name for us. */
  const [guestName, setGuestName] = useState<string | null>(null);
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('guest') === '1') {
      setGuestName(sessionStorage.getItem('guestName') || 'Guest');
    }
  }, []);
  const displayName = profile ? `${profile.firstName} ${profile.lastName}` : (guestName || 'User');
  // Whiteboard collaboration state lives in liveSessions alongside
  // activeModuleId/therapistControl, so the client can mirror the board the same
  // way it mirrors a launched module. `shared` is the "Share Whiteboard?" answer.
  const [whiteboardShared, setWhiteboardShared] = useState(false);
  const [whiteboardOpenRemote, setWhiteboardOpenRemote] = useState(false);

  const publishWhiteboardState = (active: boolean, shared: boolean) => {
    if (!isTherapist) return;
    updateDoc(doc(db, 'liveSessions', sessionId), {
      whiteboard: { active, shared },
      'timestamps.updatedAt': new Date().toISOString(),
    }).catch(() => {
      // Only sharing is worth a message; closing/hiding just mirrors state.
      if (active && shared) toast('Could not share the whiteboard with your client. Check your connection.', 'error');
    });
  };

  // Clicking the bar button for the open panel closes it; clicking a different
  // one swaps the content directly (no close-first step).
  const selectPanel = (panel: Exclude<SidebarPanel, null>) => {
    // Modules / Assistant / Notes clear activePanel, which hides the board
    // locally — tell the client too, or it stays stuck on the whiteboard.
    if (panel !== 'whiteboard' && activePanel === 'whiteboard') {
      publishWhiteboardState(false, whiteboardShared);
    }
    if (panel === 'modules') {
      setShowModulesPopup((open) => !open);
      setActivePanel(null);
      return;
    }
    setShowModulesPopup(false);

    // AI Assistant and Notes are now floating popups — toggle them independently.
    if (panel === 'assistant') {
      setShowAssistantPopup((open) => !open);
      setActivePanel(null);
      return;
    }
    if (panel === 'notes') {
      setShowNotesPopup((open) => !open);
      setActivePanel(null);
      return;
    }

    const next = activePanel === panel ? null : panel;
    setActivePanel(next);
    // First time the therapist opens the whiteboard, ask about collaboration.
    if (next === 'whiteboard' && !whiteboardPromptedRef.current) {
      whiteboardPromptedRef.current = true;
      setShareWhiteboardAsk(true);
    }
    // Opening or leaving the board changes what the client should see.
    const wasWhiteboard = activePanel === 'whiteboard';
    const isWhiteboard = next === 'whiteboard';
    if (isWhiteboard !== wasWhiteboard) publishWhiteboardState(isWhiteboard, whiteboardShared);
  };

  const closeWhiteboard = () => {
    setActivePanel(null);
    publishWhiteboardState(false, whiteboardShared);
  };
  const [aiInsight, setAiInsight] = useState<any>(null);
  const [analyseLoading, setAnalyseLoading] = useState(false);
  const analyseLoadingRef = useRef(false);
  // getSummary from the attention hook, set by <AttentionBridge>.
  const attentionSummaryRef = useRef<((windowMinutes?: number) => AttentionSummary | null) | null>(null);
  const [analyseCooldown, setAnalyseCooldown] = useState(false);
  // Newest insight not yet dismissed, shown as a toast over the video.
  const [suggestion, setSuggestion] = useState<AIInsight | null>(null);
  const dismissSuggestion = useCallback(() => setSuggestion(null), []);
  // generatedAt of the insight last seen on the session doc (undefined until
  // the first snapshot), so only insights made after the room opened toast.
  const insightSeenAt = useRef<number | undefined>(undefined);
  const [showConsentBanner, setShowConsentBanner] = useState(true);
  const [consentStatus, setConsentStatus] = useState<{ therapist: boolean; client: boolean } | null>(null);
  const [myConsent, setMyConsent] = useState<boolean | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  // Participant thumbnails live in a floating popup instead of a fixed strip.
  const [showParticipants, setShowParticipants] = useState(false);
  // Draggable popup position (viewport px). null = not placed yet; it gets a
  // default top-right spot the first time it opens, then remembers where it was dragged.
  const [participantsPos, setParticipantsPos] = useState<{ x: number; y: number } | null>(null);
  const participantsDrag = useRef<{ dx: number; dy: number } | null>(null);
  const participantsPanelRef = useRef<HTMLDivElement>(null);
  // Resizable popup: the tile width drives every tile (height keeps a 5:3 ratio).
  const [participantTileW, setParticipantTileW] = useState(200);
  const participantsResize = useRef<{ x: number; y: number; w: number } | null>(null);
  const PARTICIPANT_TILE_MIN = 140;
  const PARTICIPANT_TILE_MAX = 640;
  const participantTileH = Math.round(participantTileW * 0.6);

  // Client-side participants popup (mirrors doctor side but with swapped video roles):
  // - client's own video stays fixed; doctor's video is resizable.
  const [showParticipantsClient, setShowParticipantsClient] = useState(false);
  const [participantsPosClient, setParticipantsPosClient] = useState<{ x: number; y: number } | null>(null);
  const participantsDragClient = useRef<{ dx: number; dy: number } | null>(null);
  const participantsPanelRefClient = useRef<HTMLDivElement>(null);
  const [participantTileWClient, setParticipantTileWClient] = useState(200);
  const participantTileHClient = Math.round(participantTileWClient * 0.6);
  const PARTICIPANT_TILE_MIN_CLIENT = 140;
  const PARTICIPANT_TILE_MAX_CLIENT = 640;

  const onParticipantsResizeStart = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    participantsResize.current = { x: e.clientX, y: e.clientY, w: participantTileW };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onParticipantsResizeMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = participantsResize.current;
    if (!r || !participantsPos) return;
    const dx = e.clientX - r.x;
    const dyAsW = (e.clientY - r.y) / 0.6; // vertical drag, converted to width
    const delta = Math.abs(dx) >= Math.abs(dyAsW) ? dx : dyAsW;
    // Don't let the popup grow past the right edge of the screen.
    const maxByViewport = window.innerWidth - participantsPos.x - 22 - 8;
    setParticipantTileW(
      Math.round(Math.min(Math.max(PARTICIPANT_TILE_MIN, r.w + delta), PARTICIPANT_TILE_MAX, maxByViewport))
    );
  };
  const onParticipantsResizeEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    participantsResize.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };

  // Client-side resize handle start.
  const onParticipantsResizeStartClient = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    participantsResize.current = { x: e.clientX, y: e.clientY, w: participantTileWClient };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onParticipantsResizeMoveClient = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = participantsResize.current;
    if (!r || !participantsPosClient) return;
    const dx = e.clientX - r.x;
    const dyAsW = (e.clientY - r.y) / 0.6; // vertical drag, converted to width
    const delta = Math.abs(dx) >= Math.abs(dyAsW) ? dx : dyAsW;
    // Don't let the popup grow past the right edge of the screen.
    const maxByViewport = window.innerWidth - participantsPosClient.x - 22 - 8;
    setParticipantTileWClient(
      Math.round(Math.min(Math.max(PARTICIPANT_TILE_MIN_CLIENT, r.w + delta), PARTICIPANT_TILE_MAX_CLIENT, maxByViewport))
    );
  };
  const onParticipantsResizeEndClient = (e: React.PointerEvent<HTMLDivElement>) => {
    participantsResize.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };

  // Client-side drag handle start.
  const onParticipantsDragStartClient = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button')) return; // let the close button click
    if (!participantsPosClient) return;
    participantsDragClient.current = { dx: e.clientX - participantsPosClient.x, dy: e.clientY - participantsPosClient.y };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onParticipantsDragMoveClient = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = participantsDragClient.current;
    if (!d) return;
    setParticipantsPosClient(clampToViewportClient(e.clientX - d.dx, e.clientY - d.dy));
  };
  const onParticipantsDragEndClient = (e: React.PointerEvent<HTMLDivElement>) => {
    participantsDragClient.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };

  const clampToViewportClient = (x: number, y: number) => {
    const el = participantsPanelRefClient.current;
    const w = el?.offsetWidth ?? participantTileWClient + 22;
    const h = el?.offsetHeight ?? 160;
    return {
      x: Math.min(Math.max(8, x), window.innerWidth - w - 8),
      y: Math.min(Math.max(8, y), window.innerHeight - h - 8),
    };
  };

  const clampToViewport = (x: number, y: number) => {
    const el = participantsPanelRef.current;
    const w = el?.offsetWidth ?? participantTileW + 22;
    const h = el?.offsetHeight ?? 160;
    return {
      x: Math.min(Math.max(8, x), window.innerWidth - w - 8),
      y: Math.min(Math.max(8, y), window.innerHeight - h - 8),
    };
  };

  const toggleParticipants = () => {
    if (!showParticipants && !participantsPos) {
      setParticipantsPos({ x: window.innerWidth - participantTileW - 22 - 24, y: 110 });
    }
    setShowParticipants((v) => !v);
  };

  const toggleParticipantsClient = () => {
    if (!showParticipantsClient && !participantsPosClient) {
      setParticipantsPosClient({ x: window.innerWidth - participantTileWClient - 22 - 24, y: 110 });
    }
    setShowParticipantsClient((v) => !v);
  };

  const onParticipantsDragStart = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button')) return; // let the close button click
    if (!participantsPos) return;
    participantsDrag.current = { dx: e.clientX - participantsPos.x, dy: e.clientY - participantsPos.y };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onParticipantsDragMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = participantsDrag.current;
    if (!d) return;
    setParticipantsPos(clampToViewport(e.clientX - d.dx, e.clientY - d.dy));
  };
  const onParticipantsDragEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    participantsDrag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };

  // Keep the popup on-screen when the window is resized / full-screen toggles.
  useEffect(() => {
    if (!showParticipants) return;
    const onResize = () => setParticipantsPos((p) => (p ? clampToViewport(p.x, p.y) : p));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [showParticipants]);

  // Keep the client-side popup on-screen when the window is resized / full-screen toggles.
  useEffect(() => {
    if (!showParticipantsClient) return;
    const onResize = () => setParticipantsPosClient((p) => (p ? clampToViewport(p.x, p.y) : p));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [showParticipantsClient]);

  const toggleFullscreen = () => {
    if (typeof document === 'undefined') return;
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  };

  // The room should open in full screen. Browsers block programmatic fullscreen
  // without a user gesture, so we try immediately and also fall back to the first
  // interaction. The toggle button lets the user return to the normal view.
  useEffect(() => {
    const onFsChange = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onFsChange);
    const tryFs = () => {
      if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen?.().catch(() => {});
      }
    };
    tryFs();
    const onFirstGesture = () => tryFs();
    window.addEventListener('pointerdown', onFirstGesture, { once: true });
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      window.removeEventListener('pointerdown', onFirstGesture);
    };
  }, []);

  const handleModuleLaunch = async (moduleId: string, moduleName: string) => {
    const synced = await handleModuleSwitch(moduleId);
    setShowModulesPopup(false);
    setActivePanel(null);
    if (synced) toast(`${moduleName} launched`, 'success');
    // Log module usage for the admin dashboard (best-effort).
    if (synced && isTherapist && profile?.id) {
      apiFetch('/api/usage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ therapistId: profile.id, type: 'MODULE_LAUNCH', label: moduleId, sessionId }),
      }).catch(() => {});
    }
  };

  const handleModuleClose = async () => {
    if (!isTherapist) return;
    if (activeModule) {
      logModuleEvent(sessionId, { module: activeModule, type: 'module_closed', detail: 'Module closed' });
    }
    try {
      const response = await apiFetch(`/api/sessions/${sessionId}/module`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ moduleId: null }),
      });
      if (!response.ok) throw new Error(await apiErrorMessage(response, 'close the module'));
    } catch {
      toast('Could not close the module. Check your connection and try again.', 'error');
    }
  };

  useEffect(() => {
    const interval = setInterval(() => {
      setElapsed(Math.floor((Date.now() - startTime.current) / 1000));
    }, 1000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    if (!uid) {
      router.push('/auth');
      return;
    }

    setActiveSessionId(sessionId);

    // The room documents are provisioned SERVER-SIDE (see
    // backend-express/src/lib/sessions/session-provisioning.ts, called from PATCH /api/sessions/{id}).
    //
    // They used to be created here, in the browser. They no longer can be:
    // security rules authorise every session read/write against
    // `liveSessions/{id}.allowedUids`, which is derived from Postgres and may
    // only be written by the server. A client that could create the document
    // could mint its own entitlement, so `allow create` is `false` for both
    // collections.
    //
    // Joining therefore means: ask the server to provision, THEN register
    // ourselves as a participant. The listener below is attached at once (on a
    // rejoin the room already exists, so there is no need to wait). On a new
    // session the rules refuse it until provisioning is done, and Firestore
    // never retries a refused listener, so it is attached once more after the
    // join below has finished.
    let cancelled = false;
    let unsubscribe = () => {};
    const joinSession = async () => {
      try {
        // Capped like endSessionOnServer: a hung request must not keep the
        // room on the loading screen (the call itself doesn't need Firestore).
        const res = await Promise.race([
          apiFetch(`/api/sessions/${sessionId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'start' }),
          }),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 15_000)),
        ]);
        if (cancelled) return;
        if (res.status === 402) {
          setPlanBlocked(true);
          return;
        }
      } catch {
        // Provisioning failure is surfaced by the participant write below
        // failing; the room simply stays in its loading state.
      }

      if (cancelled) return;
      // Only after provisioning, so the document exists and we are entitled.
      await updateDoc(doc(db, 'liveSessions', sessionId), {
        [`participants.${uid}`]: {
          uid,
          name: displayName,
          role: isTherapist ? 'therapist' : 'client',
          isOnline: true,
          lastSeen: new Date().toISOString(),
        },
      }).catch(() => {});
    };

    // Provision server-side, then register as a participant. This also
    // promotes the Prisma session SCHEDULED -> ACTIVE, which is why the
    // separate 'start' effect that used to live below is gone: it is the same
    // call, and firing it twice raced with provisioning.
    const joined = joinSession();

    const sessionRef = doc(db, 'liveSessions', sessionId);
    let retried = false;
    const subscribe = () => {
      unsubscribe = onSnapshot(
      sessionRef,
      (snapshot) => {
        if (snapshot.exists()) {
          const data = snapshot.data() as SessionState & { therapistControl?: boolean };
          // Readable now: the page's other listeners may attach.
          setReadySessionId(sessionId);
          setSessionState(data);
          // The other participant ended the call → leave the room and show details.
          if (data.status === 'ended' && !isTherapist) {
            setSessionEnded(true);
          }
          setActiveModule(data.activeModuleId);
          if (typeof data.therapistControl === 'boolean') {
            setIsLocked(data.therapistControl);
          }
          const wb = (data as { whiteboard?: { active?: boolean; shared?: boolean } }).whiteboard;
          setWhiteboardShared(wb?.shared === true);
          setWhiteboardOpenRemote(wb?.active === true);
          if (!isTherapist && data.participants) {
            const therapist = Object.values(data.participants).find(p => p.role === 'therapist');
            setTherapistControl(therapist?.isOnline || false);
          }
        }
        setLoading(false);
      },
      (err) => {
        // Refused before the server had provisioned the room: try once more
        // after the join has finished (the loading screen stays up meanwhile).
        if (!retried) {
          retried = true;
          joined.then(() => {
            if (!cancelled) subscribe();
          });
          return;
        }
        // Still refused (rules/provisioning, e.g. no Google access from the
        // server on a broken network). This must not wedge the room on the
        // loading screen: the LiveKit call itself doesn't depend on Firestore.
        console.error('Live session listener failed:', err);
        setLoading(false);
      }
      );
    };
    subscribe();

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [sessionId, uid, role, profile, router, setActiveSessionId, setTherapistControl, isTherapist, displayName]);

  useEffect(() => {
    setIsModuleActive(activeModule !== null);
  }, [activeModule]);

  // Deep link from the Therapy Modules page: /session/{id}?module={moduleId}
  // launches that module once the room document exists. Therapist-only, once.
  const autoLaunchedRef = useRef(false);
  useEffect(() => {
    if (!isTherapist || !sessionState || autoLaunchedRef.current) return;
    const requested = new URLSearchParams(window.location.search).get('module');
    if (!requested) return;
    autoLaunchedRef.current = true;
    if (!resolveAllowedModuleIds(profile).includes(requested)) {
      toast('That module is not included in your plan', 'warning');
      return;
    }
    // Modules an admin switched off globally can't be launched by link either.
    loadModuleSettings().then(({ disabled }) => {
      if (disabled.has(requested)) toast('That module is currently unavailable', 'warning');
      else handleModuleLaunch(requested, moduleDisplayName(requested));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTherapist, sessionState, profile]);

  useEffect(() => {
    // Not before the room is readable (see readySessionId): a refused
    // listener is never retried, and consent would then never arrive.
    if (!uid || !roomReady) return;

    const sessionRef = doc(db, 'sessions', sessionId);

    getDoc(sessionRef).then((snap) => {
      if (snap.exists()) {
        const aiConsent = snap.data()?.aiConsent ?? {};
        const myKey = isTherapist ? 'therapist' : 'client';
        if (aiConsent[myKey] != null) {
          setShowConsentBanner(false);
          setMyConsent(aiConsent[myKey]);
        }
      }
    }).catch((e) => console.error('Consent read failed:', e));

    const unsub = onSnapshot(sessionRef, (snap) => {
      if (snap.exists()) {
        const data = snap.data();
        const aiConsent = data?.aiConsent ?? {};
        setConsentStatus(aiConsent);
        // Diagnostic (booleans only): a pending local write that later flips back
        // to false means the server rejected/rolled back the consent write.
        console.log(
          `[Consent] therapist=${aiConsent.therapist ?? 'unset'} client=${aiConsent.client ?? 'unset'} ` +
          `pendingWrite=${snap.metadata.hasPendingWrites} fromCache=${snap.metadata.fromCache}`
        );

        const myKey = isTherapist ? 'therapist' : 'client';
        if (aiConsent[myKey] != null) {
          setShowConsentBanner(false);
        }
      }
    }, (e) => console.error('Consent listener failed:', e));

    // The AI insight is professional-only: it lives in the therapist-only
    // sessions/{id}/private/clinical doc (lib/sessionClinical.ts), which the
    // client can't read.
    const unsubInsight = isTherapist
      ? onSnapshot(clinicalDoc(sessionId), (snap) => {
          const insight = snap.data()?.aiInsight;
          if (insight) setAiInsight({
            ...insight,
            module: isLaunchableModuleId(insight.module) ? insight.module : '',
          });
          // Each new insight from Analyse shows as a
          // suggestion toast, but not one that was already there when the
          // room opened.
          const at = insight?.generatedAt ?? 0;
          if (insightSeenAt.current !== undefined && at && at !== insightSeenAt.current) {
            setSuggestion(insight);
          }
          insightSeenAt.current = at;
        }, () => {})
      : () => {};

    return () => {
      unsub();
      unsubInsight();
    };
  }, [sessionId, uid, isTherapist, roomReady]);

  // Resolves false when the switch could not reach the shared session (the
  // module then opens on the therapist's screen only).
  const handleModuleSwitch = async (moduleId: string): Promise<boolean> => {
    if (!isTherapist) return false;
    if (!resolveAllowedModuleIds(profile).includes(moduleId) || !isLaunchableModuleId(moduleId)) {
      toast('This module is not included in your plan.', 'warning');
      return false;
    }
    try {
      const response = await apiFetch(`/api/sessions/${sessionId}/module`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ moduleId }),
      });
      if (!response.ok) throw new Error(await apiErrorMessage(response, 'launch the module'));
      // Log only after the backend accepts and applies the authorized launch.
      if (moduleId !== activeModule) {
        logModuleEvent(sessionId, { module: moduleId, type: 'module_opened', detail: 'Module opened' });
      }
      return true;
    } catch (e) {
      toast(caughtErrorMessage(e, 'launch the module'), 'error');
      return false;
    }
  };

  const handleLockToggle = async () => {
    const next = !isLocked;
    setIsLocked(next);
    await updateDoc(doc(db, 'liveSessions', sessionId), {
      therapistControl: next,
      'timestamps.updatedAt': new Date().toISOString(),
    }).catch(() => {
      setIsLocked(!next);
      toast(next ? 'Could not lock controls. Try again.' : 'Could not unlock controls. Try again.', 'error');
    });
  };

  // The copilot, run only from the Analyse button (never automatically). The
  // result arrives through the sessions/{id} listener above, which shows it.
  const handleAnalyse = async () => {
    if (analyseLoadingRef.current || analyseCooldown) return;
    analyseLoadingRef.current = true;
    setAnalyseLoading(true);
    try {
      const res = await apiFetch('/api/ai-insight', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          therapistId: uid,
          // Numbers only (lib/attention-scoring.ts), over the same 5 minutes
          // the insight reads of the transcript. Null when camera analysis is
          // off or has too little data; the AI is then told it's unavailable.
          attention: attentionSummaryRef.current?.(5) ?? null,
        }),
      });
      if (!res.ok) throw new Error(await apiErrorMessage(res, 'analyse the session'));
      setAnalyseCooldown(true);
      setTimeout(() => setAnalyseCooldown(false), 30000);
    } catch (e) {
      console.error('Analyse error:', e);
      toast(caughtErrorMessage(e, 'analyse the session'), 'error');
    } finally {
      analyseLoadingRef.current = false;
      setAnalyseLoading(false);
    }
  };

  const handleLaunchModule = async (moduleSlug: string) => {
    setShowModulesPopup(false);
    setActivePanel(null);
    if (await handleModuleSwitch(moduleSlug)) toast(`Launching ${moduleDisplayName(moduleSlug)}`, 'info');
  };

  const handleConsent = async (given: boolean) => {
    setMyConsent(given);
    const roleKey = isTherapist ? 'therapist' : 'client';
    const write = () => updateDoc(doc(db, 'sessions', sessionId), { [`aiConsent.${roleKey}`]: given });
    try {
      try {
        await write();
      } catch (e) {
        // The rules tell therapist from client by the token's role claim; a
        // token minted before the claim was set reads as the client side.
        // Refresh it and try once more (GET /api/users/profile repairs a
        // missing claim).
        if ((e as { code?: string })?.code !== 'permission-denied') throw e;
        await apiFetch('/api/users/profile').catch(() => {});
        await auth.currentUser?.getIdToken(true);
        await write();
      }
    } catch (e) {
      console.error('Consent write failed:', e);
      toast('Could not save your AI consent choice. Try again.', 'error');
    }
    setShowConsentBanner(false);
  };

  // Therapist only: marks the session COMPLETED in the database (so it moves
  // into the client's history and stops showing as "Live") and expires the
  // client's invite link. Awaited by the confirm dialog BEFORE leaving: this
  // used to be fire-and-forget right before the redirect, but apiFetch first
  // waits for the sign-in token (a network refresh once the call has run for
  // an hour), so the redirect usually won and the request was never sent.
  const endSessionOnServer = async (): Promise<boolean> => {
    try {
      const res = await Promise.race([
        apiFetch(`/api/sessions/${sessionId}?action=end`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'end' }),
        }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 15_000)),
      ]);
      return res.ok;
    } catch {
      return false;
    }
  };

  const handleLeaveSession = () => {
    // The dashboard, schedule and client pages keep a shared copy of the
    // sessions (usePracticeData, fresh for 60s). It still holds this session as
    // upcoming/live; drop it so the next page loads the ended state instead of
    // showing the session under Today's Schedule.
    clearPracticeData();
    // Leave FIRST, clean up in the background. Every call below is
    // fire-and-forget: on slow/offline networks awaiting them can hang for a
    // long time (Firestore queues writes while offline; the PATCH hits Prisma
    // + Google provisioning), which made the End call button look dead.
    // Only the therapist ends the session. A client leaving just goes offline:
    // the room stays open and their invite link keeps working, so they can
    // rejoin until the therapist ends the call.
    if (uid) {
      updateDoc(doc(db, 'liveSessions', sessionId), {
        [`participants.${uid}.isOnline`]: false,
        ...(isTherapist ? { status: 'ended' } : {}),
        'timestamps.updatedAt': new Date().toISOString(),
      }).catch(() => {});
    }
    // The session itself was already completed on the server by
    // endSessionOnServer (awaited in the confirm dialog before this runs).
    // Log transcription volume for the admin dashboard (therapist side, best-effort).
    if (isTherapist && profile?.id && transcription.chunkCount > 0) {
      apiFetch('/api/usage', {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ therapistId: profile.id, type: 'TRANSCRIPTION', count: transcription.chunkCount, sessionId }),
      }).catch(() => {});
    }
    // Kick off the end-of-session AI report while the transcript is still fresh
    // in Firestore (the cleanup cron clears transcripts after 24h). `keepalive`
    // lets the request outlive the imminent redirect; the server route runs the
    // LLM generation to completion independently of this page.
    if (isTherapist) {
      apiFetch('/api/session-report', {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      }).catch(() => {});
    }
    setActiveSessionId(null);
    if (typeof window !== 'undefined') {
      // Guests (invite link) have no account or dashboard: never send them to
      // the login page. /session-ended signs the throwaway guest out.
      if (auth.currentUser?.uid?.startsWith('guest:')) {
        // Carry the invite link's token so /session-ended can offer "Rejoin".
        let invite = '';
        try {
          invite = sessionStorage.getItem('inviteToken') || '';
        } catch {}
        window.location.href = `/session-ended?left=1${invite ? `&invite=${encodeURIComponent(invite)}` : ''}`;
      } else if (isTherapist) {
        // The dashboard asks the therapist how the call went (SessionFeedbackDialog).
        window.location.href = `/?feedback=${encodeURIComponent(sessionId)}`;
      } else {
        window.location.href = '/';
      }
    }
  };

  // Who is online comes from the video room once it is connected: the
  // Firestore isOnline flag stays true when the other person closes the tab
  // or leaves faster than their "offline" write can finish, which kept
  // showing a client who had left as still in the call.
  const storedParticipants = sessionState?.participants || {};
  const participants = liveUids
    ? Object.fromEntries(
        Object.entries(storedParticipants).map(([key, p]) => [key, { ...p, isOnline: p.uid === uid || liveUids.has(p.uid) }])
      )
    : storedParticipants;
  const onlineCount = Object.values(participants).filter((p) => p.isOnline).length;
  const clientParticipant = Object.values(participants).find((p) => p.role === 'client');
  const clientName = clientParticipant?.name || 'Client';

  const participantName = isTherapist ? clientName : (Object.values(participants).find((p) => p.role === 'therapist')?.name || 'Therapist');
  // The participants popup shows exactly two tiles: you, and the person on the
  // other side of the call. `participants` keeps every uid that ever joined (a
  // guest rejoining gets a new uid, and a closed tab never flips isOnline back
  // to false), so listing it raw showed the same remote video several times.
  // Keep only the most recently joined online participant of the other role.
  const popupParticipants = (() => {
    const all = Object.values(participants);
    const self = all.find((p) => p.uid === uid);
    const peer = all
      .filter((p) => p.uid !== uid && p.isOnline && p.role !== (isTherapist ? 'therapist' : 'client'))
      .sort((a, b) => (b.lastSeen ?? '').localeCompare(a.lastSeen ?? ''))[0];
    return [self, peer].filter((p): p is NonNullable<typeof p> => !!p);
  })();
  const minutes = Math.floor(elapsed / 60);
  const seconds = elapsed % 60;
  const timerStr = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;

  const userRole = isTherapist ? 'therapist' as const : 'client' as const;

  // Live-translation languages for this session. `source` is what this
  // participant speaks, `target` is what they read.
  const translationSettings = useTranslationSettings(roomReady ? sessionId : '');
  const translationPair = pairForRole(translationSettings, userRole);

  const therapistConsented = consentStatus?.therapist === true;
  const clientConsented = consentStatus?.client === true;
  const bothConsented = therapistConsented && clientConsented;
  // Dev test mode: let transcription run with just the therapist present+consented
  // so the pipeline can be verified solo (no second participant needed).
  // Solo-testing escape hatch: lets transcription run with only the therapist
  // present. It BYPASSES CLIENT CONSENT, so it is hard-gated to non-production
  // builds — leaving the flag set to true in a production environment must never
  // be able to start recording a child who has not consented.
  const sttTestMode =
    process.env.NEXT_PUBLIC_STT_TEST_MODE === 'true' &&
    process.env.NODE_ENV !== 'production';
  // Also needs the therapist's Live captions switch: off stops speech-to-text.
  const transcriptionEnabled = (sttTestMode ? therapistConsented : bothConsented) && captionsOnVideo;
  // The transcription hook needs the LiveKit room from <StaadVideo>'s context,
  // so it must run INSIDE that provider — see <TranscriptionBridge> rendered in
  // the JSX below. We lift just the bits we display/use back up to here.
  const [transcription, setTranscription] = useState<{ isRecording: boolean; chunkCount: number; error: string | null }>({
    isRecording: false,
    chunkCount: 0,
    error: null,
  });
  // Attention scoring shares the transcription consent gate. NOTE: it does NOT
  // honour sttTestMode — that escape hatch bypasses client consent, and running
  // face tracking on someone who hasn't consented is not an acceptable
  // dev-convenience trade. Attention scoring therefore requires real consent
  // from both sides, in every environment.
  const attentionEnabled = bothConsented;
  // Live translation sends each participant's audio to a speech-to-text agent,
  // so it is an AI feature too: it runs only once both sides have consented,
  // whatever the therapist's translation toggle says. Until then no language
  // attributes go into the token or to the room, which keeps the agent off.
  // The Live captions switch stops it too, as the agent is speech-to-text as well.
  const translationActive = translationSettings.enabled && bothConsented && captionsOnVideo;
  const effectiveTranslation = useMemo(
    () => ({ ...translationSettings, enabled: translationActive }),
    [translationSettings, translationActive]
  );
  // Live translation of the in-browser captions: each speaker's lines go into
  // the language the OTHER participant speaks (ai/stt/translate.py). Null =
  // English captions, as before.
  const sttTranslateTo = useMemo(
    () =>
      translationActive
        ? { therapist: translationSettings.client, client: translationSettings.therapist }
        : { therapist: null, client: null },
    [translationActive, translationSettings.client, translationSettings.therapist]
  );
  // Spoken translation on THIS device, set by the therapist in the Captions
  // popup: the language this participant reads, or null. Off when both speak
  // the same language (there is nothing to translate, only a repeat).
  const speakTranslationsIn =
    translationActive &&
    translationSettings.therapist !== translationSettings.client &&
    (isTherapist ? translationSettings.speakToTherapist : translationSettings.speakToClient)
      ? (isTherapist ? translationSettings.therapist : translationSettings.client)
      : null;
  const [attention, setAttention] = useState<AttentionState>({
    status: 'idle',
    score: null,
    faceDetected: false,
    analyzedIdentity: null,
    error: null,
    mood: null,
    moodAlert: null,
  });
  // Mood notifications: each new moodAlert from the attention hook shows once,
  // unless the therapist muted them for this session.
  const [moodToast, setMoodToast] = useState<AttentionState['moodAlert']>(null);
  const [moodMuted, setMoodMuted] = useState(false);
  const dismissMoodToast = useCallback(() => setMoodToast(null), []);
  const muteMoodToasts = useCallback(() => {
    setMoodMuted(true);
    setMoodToast(null);
  }, []);
  useEffect(() => {
    if (attention.moodAlert && !moodMuted) setMoodToast(attention.moodAlert);
  }, [attention.moodAlert, moodMuted]);
  // Consent withdrawn (or analysis stopped): take down any notification at once.
  useEffect(() => {
    if (attention.status === 'idle') setMoodToast(null);
  }, [attention.status]);

  // Observability for the attention feature. No UI surface is introduced here
  // (the session layout is deliberately untouched) — this just makes the score
  // and, crucially, WHICH feed produced it, visible while verifying.
  useEffect(() => {
    if (attention.status === 'idle') return;
    console.log(
      `[Attention] status=${attention.status} score=${attention.score ?? '—'} ` +
        `face=${attention.faceDetected} source=${attention.analyzedIdentity ?? 'none'}` +
        (attention.error ? ` error=${attention.error}` : '')
    );
  }, [attention]);

  // The therapist drives the sidebar from the bottom bar. The client has no
  // panel controls, so — exactly as before — the client's sidebar simply mirrors
  // whatever module the therapist has launched.
  // A SHARED board opens on the client too; a private one never does — that is
  // what "Keep Private" enforces, alongside StaadWhiteboard not syncing at all.
  const sidebarPanel: SidebarPanel = isTherapist
    ? activePanel
    : whiteboardOpenRemote && whiteboardShared
      ? 'whiteboard'
      : isModuleActive
        ? 'modules'
        : null;
  const whiteboardMode = sidebarPanel === 'whiteboard';
  // An active module now takes the wide canvas instead of the 420px sidebar, so
  // the therapist keeps the top bar, bottom bar and the other panels while it
  // runs. Skill Development modules are deliberately excluded — they use
  // SkillDevLayout's chrome-free full-screen space by design (handled above).
  const moduleMode = isModuleActive && !isSkillModule(activeModule) && !whiteboardMode;
  // The participants popup stays available in module mode (it is the only place
  // the feeds show there); whiteboard also keeps it available so participants
  // can be viewed in the draggable popup alongside the board.
  const participantsPopupAvailable = true;
  const selfName = profile || guestName ? displayName : 'You';

  // Doctor side: auto-open the participants popup so the client's live video is
  // always in view: once when the room loads, and again whenever a module
  // starts (the module takes the main canvas, so the popup is the only place the
  // client's feed shows). The doctor can still move or close it.
  useEffect(() => {
    if (!isTherapist || loading || !participantsPopupAvailable) return;
    setParticipantsPos((p) => p ?? { x: window.innerWidth - participantTileW - 22 - 24, y: 110 });
    setShowParticipants(true);
  }, [isTherapist, loading, moduleMode, participantsPopupAvailable]);

  // Client side: auto-open the participants popup so the therapist's video is
  // always in view. The client can still move or close it.
  useEffect(() => {
    if (isTherapist || loading || !participantsPopupAvailable) return;
    setParticipantsPosClient((p) => p ?? { x: window.innerWidth - participantTileWClient - 22 - 24, y: 110 });
    setShowParticipantsClient(true);
  }, [isTherapist, loading, moduleMode, participantsPopupAvailable]);

  // When the doctor ends the session, pull the session row once to show details.
  useEffect(() => {
    if (!sessionEnded) return;
    apiFetch(`/api/sessions/${sessionId}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d?.session) return;
        const s = d.session;
        setEndedSession({
          clientName: s.client ? `${s.client.firstName ?? ''} ${s.client.lastName ?? ''}`.trim() : 'Client',
          therapistName: s.therapist ? `${s.therapist.firstName ?? ''} ${s.therapist.lastName ?? ''}`.trim() : 'Therapist',
          scheduledAt: s.scheduledAt,
          startedAt: s.startedAt,
          endedAt: s.endedAt,
        });
      })
      .catch(() => {});
  }, [sessionEnded, sessionId]);

  // When the therapist ends the call the client's window closes straight away.
  // Browsers only let script close a tab that script opened, and clients
  // usually arrive from a WhatsApp link, so if the tab is still here a moment
  // later it is replaced (no Back into the room) with a plain "session ended"
  // page. Must sit above the early returns — hooks can't be called conditionally.
  useEffect(() => {
    if (!sessionEnded || isTherapist) return;
    // Don't sign the guest out here: AuthProvider would bounce a signed-out
    // user to /auth before the fallback below runs. /session-ended does it.
    window.close();
    const fallback = setTimeout(() => window.location.replace('/session-ended'), 300);
    return () => clearTimeout(fallback);
  }, [sessionEnded, isTherapist]);

  if (planBlocked) {
    return (
      <ErrorScreen
        code="402"
        title={isTherapist ? 'You need an active plan' : "This session can't start yet"}
        message={
          isTherapist
            ? 'Sessions can only be started on an active plan. Choose a plan from the Plans page, then come back to this session.'
            : 'Your therapist needs to sort out their account before this session can start. Please check with them.'
        }
      />
    );
  }

  if (loading) {
    return (
      <div className="flex h-screen w-screen items-center justify-center" style={{ background: '#0d1614' }}>
        <div className="text-center">
          <div className="h-10 w-10 animate-spin rounded-full border-2 border-t-transparent mx-auto" style={{ borderColor: 'var(--sage-mid)', borderTopColor: 'transparent' }} />
          <p className="mt-4 font-medium" style={{ color: 'rgba(255,255,255,0.82)', fontSize: 14 }}>Joining session room...</p>
        </div>
      </div>
    );
  }

  if (sessionEnded) {
    const mins =
      endedSession?.startedAt && endedSession?.endedAt
        ? Math.max(0, Math.round((new Date(endedSession.endedAt).getTime() - new Date(endedSession.startedAt).getTime()) / 60000))
        : null;

    const done = () => {
      if (auth.currentUser?.uid?.startsWith('guest:')) {
        window.location.href = '/session-ended';
      } else {
        window.location.href = '/';
      }
    };

    return (
      <div className="flex h-screen w-screen items-center justify-center px-4" style={{ background: '#0d1614' }}>
        <div className="w-full max-w-md rounded-2xl p-8 text-center" style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)' }}>
          <h1 className="text-xl font-semibold" style={{ color: '#fff' }}>Session ended</h1>
          <p className="mt-2 text-sm" style={{ color: 'rgba(255,255,255,0.82)' }}>
            The therapist has ended the session. Here are the details:
          </p>
          {endedSession && (
            <dl className="mt-6 space-y-3 text-left text-sm" style={{ color: 'rgba(255,255,255,0.82)' }}>
              <div className="flex justify-between"><dt>Client</dt><dd style={{ color: '#fff' }}>{endedSession?.clientName ?? '—'}</dd></div>
              <div className="flex justify-between"><dt>Therapist</dt><dd style={{ color: '#fff' }}>{endedSession?.therapistName ?? '—'}</dd></div>
              <div className="flex justify-between"><dt>Date</dt><dd style={{ color: '#fff' }}>{endedSession?.scheduledAt ? new Date(endedSession.scheduledAt).toLocaleString() : '—'}</dd></div>
              <div className="flex justify-between"><dt>Duration</dt><dd style={{ color: '#fff' }}>{mins != null ? `${mins} min` : '—'}</dd></div>
            </dl>
          )}
          <button
            onClick={done}
            className="mt-8 w-full rounded-xl py-3 font-semibold"
            style={{ background: 'var(--sage)', color: '#fff', border: 'none' }}
          >
            {isTherapist ? 'Done' : 'Close'}
          </button>
        </div>
      </div>
    );
  }

  return (
    // Skill modules animate with motion; honour the OS "reduce motion" setting.
    <MotionConfig reducedMotion="user">
    <StaadVideo
      sessionId={sessionId}
      userName={displayName}
      role={isTherapist ? 'therapist' : 'client'}
      // Signed into the access token as participant attributes; this is how the
      // translation agent knows which STT model to run on this person's audio
      // and which language to caption them in.
      //
      // Omitted while captions are off, which is also the agent's off switch:
      // with no language attribute it skips the track entirely rather than
      // transcribing on a GPU for output nobody is showing.
      sourceLang={translationActive ? translationPair.source : undefined}
      targetLang={translationActive ? translationPair.target : undefined}
      waitingScreen={<WaitingLobby therapistName={participantName} selfName={displayName} />}
      peerName={participantName}
    >
      {/* Renders translated captions published by the translation agent on the
          lk.transcription topic. Inside the room provider, like the bridges. */}
      {/* Shown whenever transcription is consent-enabled (Sarvam captions) or the
          translation agent is on. Previously gated on the translation toggle
          alone (default off), which hid every Sarvam caption. */}
      <CaptionOverlay
        enabled={transcriptionEnabled || translationActive}
        sessionId={sessionId}
        store={isTherapist}
        // "Live captions" in the therapist's Captions popup, for both screens.
        visible={captionsOnVideo}
        viewerRole={userRole}
        speakLanguage={speakTranslationsIn}
      />
      {/* Applies caption-language changes to the room without reconnecting. */}
      {isTherapist && <TranslationSync sessionId={sessionId} settings={effectiveTranslation} />}
      {/* Reports who is really connected; drives every "online" display. */}
      <LivePresence onChange={setLiveUids} />
      {/* Runs the Sarvam pipeline inside the room provider so it can access the
          LiveKit room; reports recording state up to this page for the chip. */}
      <TranscriptionBridge
        sessionId={sessionId}
        enabled={transcriptionEnabled}
        userRole={userRole}
        translateTo={sttTranslateTo}
        onState={setTranscription}
      />
      {/* Observes the CLIENT's incoming camera track only, in the therapist's
          browser only, and writes the score to sessions/{id}/rawSessionLog.
          Analyse also sends a numeric summary of it with the insight request. */}
      <AttentionBridge
        sessionId={sessionId}
        enabled={attentionEnabled}
        userRole={userRole}
        onState={setAttention}
        summaryRef={attentionSummaryRef}
      />
      {/* Skill Development modules take over the whole room with their own
          full-canvas layout. Every other module falls through to the normal
          session room layout below, unchanged. */}
      {isSkillModule(activeModule) ? (
        <>
          <SkillDevLayout
            sessionId={sessionId}
            userRole={userRole}
            selfName={selfName}
            otherName={participantName}
            onExit={handleModuleClose}
            onEndCall={() => setShowConfirm(true)}
          >
            <SkillModuleView
              moduleId={activeModule}
              sessionId={sessionId}
              role={userRole}
              isLocked={isLocked}
            />
          </SkillDevLayout>
          {/* No top bar in this layout: float the waiting-room control instead. */}
          {isTherapist && <LobbyRequests sessionId={sessionId} liveUids={liveUids} floating />}
          {showConfirm && (
            <ConfirmEndDialog
              onCancel={() => setShowConfirm(false)}
              onConfirmed={handleLeaveSession}
              onEndOnServer={isTherapist ? endSessionOnServer : undefined}
              isTherapist={isTherapist}
            />
          )}
        </>
      ) : (
      <div style={{ width: '100vw', height: '100vh', background: RC.pageBg, overflow: 'hidden', position: 'relative', display: 'flex' }}>
        {/* ===== MAIN COLUMN ===== */}
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', padding: '12px 16px', gap: 12 }}>
          {/* ---- STEP 1: top bar — logo · encrypted-connection badge · spacer · timer · session info ---- */}
          <SessionTopBar
            timerStr={timerStr}
            startedAt={startTime.current}
            sessionId={sessionId}
            onlineCount={onlineCount}
            // Timer action handlers
            onToggleParticipants={isTherapist ? toggleParticipants : toggleParticipantsClient}
            showParticipants={isTherapist ? showParticipants : showParticipantsClient}
            onToggleFullscreen={toggleFullscreen}
            isFullscreen={isFullscreen}
            isTherapist={isTherapist}
            participantsPopupAvailable={participantsPopupAvailable}
            waitingRoom={isTherapist ? <LobbyRequests sessionId={sessionId} liveUids={liveUids} /> : undefined}
          />

            {isTherapist && participantsPopupAvailable && showParticipants && participantsPos && (
              <div
                ref={participantsPanelRef}
                style={{ position: 'fixed', left: participantsPos.x, top: participantsPos.y, zIndex: 40, display: 'flex', flexDirection: 'column', gap: 8, padding: 10, maxHeight: 'calc(100vh - 16px)', background: RC.panel, border: `1px solid ${RC.border}`, borderRadius: 16, boxShadow: '0 12px 32px rgba(0,0,0,0.18)' }}
              >
                {/* Drag handle — grab the header to move the popup */}
                <div
                  onPointerDown={onParticipantsDragStart}
                  onPointerMove={onParticipantsDragMove}
                  onPointerUp={onParticipantsDragEnd}
                  onPointerCancel={onParticipantsDragEnd}
                  title="Drag to move"
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12.5, fontWeight: 600, color: RC.ink, padding: '2px 2px', cursor: 'grab', userSelect: 'none', touchAction: 'none' }}
                >
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <GripHorizontal size={15} color={RC.inkMuted} />
                    Participants
                  </span>
                  <button
                    onClick={() => setShowParticipants(false)}
                    title="Close"
                    style={{ border: 'none', background: 'transparent', color: RC.inkMuted, cursor: 'pointer', display: 'flex', padding: 2 }}
                  >
                    <X size={15} />
                  </button>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minHeight: 0, overflowY: 'auto' }}>
                  {popupParticipants.map((p) =>
                    p.uid === uid ? (
                      // Doctor: resizing only grows/shrinks the CLIENT's tile; the
                      // doctor's own self-view stays at the default small size.
                      <LocalVideoPip
                        key={p.uid}
                        docked
                        width={isTherapist ? 200 : participantTileW}
                        height={isTherapist ? 120 : participantTileH}
                      />
                    ) : (
                      <RemoteParticipantThumb key={p.uid} name={p.name} online={p.isOnline} width={participantTileW} height={participantTileH} />
                    )
                  )}
                </div>

                {/* Resize handle — drag the bottom-right corner to resize */}
                <div
                  onPointerDown={onParticipantsResizeStart}
                  onPointerMove={onParticipantsResizeMove}
                  onPointerUp={onParticipantsResizeEnd}
                  onPointerCancel={onParticipantsResizeEnd}
                  onDoubleClick={() => setParticipantTileW(200)}
                  title="Drag to resize (double-click to reset)"
                  style={{ position: 'absolute', right: 2, bottom: 2, width: 18, height: 18, cursor: 'nwse-resize', touchAction: 'none', zIndex: 2, display: 'flex', alignItems: 'flex-end', justifyContent: 'flex-end', padding: 3 }}
                >
                  <svg width="10" height="10" viewBox="0 0 10 10" style={{ display: 'block' }}>
                    <path d="M9 1L1 9M9 5L5 9" stroke={RC.inkMuted} strokeWidth="1.5" strokeLinecap="round" />
                  </svg>
                </div>
              </div>
            )}

            {/* Client-side participants popup (mirrors doctor side but with swapped video roles):
               - client's own video stays fixed; doctor's video is resizable.
               - client can drag to move and resize the doctor's video tile. */}
            {(!isTherapist && participantsPopupAvailable && showParticipantsClient && participantsPosClient) && (
              <div
                ref={participantsPanelRefClient}
                style={{ position: 'fixed', left: participantsPosClient.x, top: participantsPosClient.y, zIndex: 40, display: 'flex', flexDirection: 'column', gap: 8, padding: 10, maxHeight: 'calc(100vh - 16px)', background: RC.panel, border: `1px solid ${RC.border}`, borderRadius: 16, boxShadow: '0 12px 32px rgba(0,0,0,0.18)' }}
              >
                {/* Drag handle — grab the header to move the popup */}
                <div
                  onPointerDown={onParticipantsDragStartClient}
                  onPointerMove={onParticipantsDragMoveClient}
                  onPointerUp={onParticipantsDragEndClient}
                  onPointerCancel={onParticipantsDragEndClient}
                  title="Drag to move"
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12.5, fontWeight: 600, color: RC.ink, padding: '2px 2px', cursor: 'grab', userSelect: 'none', touchAction: 'none' }}
                >
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <GripHorizontal size={15} color={RC.inkMuted} />
                    Participants
                  </span>
                  <button
                    onClick={() => setShowParticipantsClient(false)}
                    title="Close"
                    style={{ border: 'none', background: 'transparent', color: RC.inkMuted, cursor: 'pointer', display: 'flex', padding: 2 }}
                  >
                    <X size={15} />
                  </button>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minHeight: 0, overflowY: 'auto' }}>
                  {popupParticipants.map((p) =>
                    p.uid === uid ? (
                      // Client: own video stays fixed; doctor's video is resizable.
                      <LocalVideoPip
                        key={p.uid}
                        docked
                        width={200}
                        height={120}
                      />
                    ) : (
                      <RemoteParticipantThumb
                        key={p.uid}
                        name={p.name}
                        online={p.isOnline}
                        width={participantTileWClient}
                        height={participantTileHClient}
                      />
                    )
                  )}
                </div>

                {/* Resize handle — drag the bottom-right corner to resize doctor's video */}
                <div
                  onPointerDown={onParticipantsResizeStartClient}
                  onPointerMove={onParticipantsResizeMoveClient}
                  onPointerUp={onParticipantsResizeEndClient}
                  onPointerCancel={onParticipantsResizeEndClient}
                  title="Drag to resize doctor's video (double-click to reset)"
                  style={{ position: 'absolute', right: 2, bottom: 2, width: 18, height: 18, cursor: 'nwse-resize', touchAction: 'none', zIndex: 2, display: 'flex', alignItems: 'flex-end', justifyContent: 'flex-end', padding: 3 }}
                >
                  <svg width="10" height="10" viewBox="0 0 10 10" style={{ display: 'block' }}>
                    <path d="M9 1L1 9M9 5L5 9" stroke={RC.inkMuted} strokeWidth="1.5" strokeLinecap="round" />
                  </svg>
                </div>
              </div>
            )}

          {/* ---- Main canvas: patient video, or the whiteboard taking it over ---- */}
          <div style={{ flex: 1, minWidth: 0, minHeight: 0, position: 'relative', display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
              {whiteboardMode ? (
                /* Excalidraw inside the whiteboard shell. Only the therapist can
                   close it; the client's view follows the therapist. */
                <StaadWhiteboard
                  sessionId={sessionId}
                  role={userRole}
                  isShared={whiteboardShared}
                  isLocked={isLocked}
                  selfName={selfName}
                  otherName={participantName}
                  onClose={isTherapist ? closeWhiteboard : () => {}}
                  onFullscreen={toggleFullscreen}
                  onEndCall={() => setShowConfirm(true)}
                />
              ) : moduleMode ? (
                <ModuleStage
                  activeModule={activeModule}
                  selfName={selfName}
                  otherName={participantName}
                  timerStr={timerStr}
                  onlineCount={onlineCount}
                  isTherapist={isTherapist}
                  isLocked={isLocked}
                  onLockToggle={handleLockToggle}
                  onClose={handleModuleClose}
                >
                  <ModuleContent
                    activeModule={activeModule}
                    sessionId={sessionId}
                    role={userRole}
                    isLocked={isLocked}
                    isTherapist={isTherapist}
                  />
                </ModuleStage>
              ) : (
                /* Rounded green video card */
                <div style={{ position: 'absolute', inset: 0, borderRadius: 24, overflow: 'hidden', background: RC.videoBg, border: `2px solid ${RC.green}`, boxShadow: `0 0 0 5px ${RC.greenSoft}, 0 18px 44px rgba(20,40,30,0.18)` }}>
                  <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
                    <RemoteVideoArea participantName={participantName} />
                  </div>

                  {/* Timer pill (top-left over video) — timer + online count */}
                  <div style={{ position: 'absolute', top: 14, left: 14, zIndex: 15, display: 'flex', alignItems: 'center', gap: 8, padding: '5px 12px', borderRadius: 20, background: 'rgba(255,255,255,0.92)', backdropFilter: 'blur(8px)', boxShadow: '0 4px 14px rgba(0,0,0,0.18)' }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: RC.red, display: 'inline-block' }} />
                    <span style={{ fontSize: 12, fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: RC.ink, fontFamily: 'monospace' }}>{timerStr}</span>
                    <span style={{ width: 1, height: 12, background: 'rgba(0,0,0,0.12)', display: 'inline-block' }} />
                    <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 600, color: RC.greenDark }}>
                      <span style={{ width: 7, height: 7, borderRadius: '50%', background: RC.green, display: 'inline-block' }} />
                      {onlineCount} online
                    </span>
                  </div>

                  {/* Floating pill control bar — patient only. The therapist's
                      controls live in the restructured bottom bar (below). */}
                  {!isTherapist && (
                    <PillControls
                      onEndClick={() => setShowConfirm(true)}
                      reactionBarOpen={reactionBarOpen}
                      onToggleReactions={() => setReactionBarOpen((o) => !o)}
                      onOpenSettings={() => setShowDeviceSettings(true)}
                    />
                  )}
                </div>
              )}

              <ReactionOverlay sessionId={sessionId} open={reactionBarOpen} onOpenChange={setReactionBarOpen} />

              {/* Mood notification: camera cues from the client's face, on change */}
              {isTherapist && moodToast && (
                <MoodToast
                  key={moodToast.at}
                  reading={moodToast}
                  onDismiss={dismissMoodToast}
                  onMute={muteMoodToasts}
                />
              )}

              {/* AI suggestion: each new copilot insight */}
              {isTherapist && suggestion && (
                <AISuggestionToast
                  key={suggestion.generatedAt}
                  insight={suggestion}
                  onLaunchModule={handleLaunchModule}
                  onOpenDetails={() => setShowAssistantPopup(true)}
                  onDismiss={dismissSuggestion}
                />
              )}
            </div>

            {/* ---- STEP 7: restructured bottom bar (therapist) ---- */}
            {isTherapist && (
              <SessionBottomBar
                activePanel={activePanel}
                onSelectPanel={selectPanel}
                modulesOpen={showModulesPopup}
                onToggleModules={() => selectPanel('modules')}
                onEndCall={() => setShowConfirm(true)}
                reactionBarOpen={reactionBarOpen}
                onToggleReactions={() => setReactionBarOpen((o) => !o)}
                isLocked={isLocked}
                onToggleLock={handleLockToggle}
                screenSharing={screenSharing}
                onToggleScreenShare={() => setScreenSharing((s) => !s)}
                showBackToVideo={whiteboardMode || moduleMode}
                onBackToVideo={() => (whiteboardMode ? closeWhiteboard() : handleModuleClose())}
                captionsOpen={showCaptionsPopup}
                onToggleCaptions={() => setShowCaptionsPopup((open) => !open)}
                onOpenSettings={() => setShowDeviceSettings(true)}
              />
            )}
          </div>
        </div>

        {/* ---- STEP 2: swappable right sidebar — now only used for whiteboard if needed ---- */}
        {/* AI Assistant Popup — floating, draggable */}
        {showAssistantPopup && (
          <AIErrorBoundary>
            <AIAssistantPopup
              insight={aiInsight}
              live={transcription.isRecording}
              analyseLoading={analyseLoading}
              analyseDisabled={!bothConsented || analyseCooldown || analyseLoading}
              onAnalyse={handleAnalyse}
              onLaunchModule={handleLaunchModule}
              onClose={() => setShowAssistantPopup(false)}
            />
          </AIErrorBoundary>
        )}

        {/* AI Notes Popup — floating, draggable */}
        {showNotesPopup && (
          <AINotesPopup
            sessionId={sessionId}
            sessionStartedAt={startTime.current}
            insight={aiInsight}
            onClose={() => setShowNotesPopup(false)}
            planAgent={
              isTherapist
                ? {
                    allowedModuleIds: resolveAllowedModuleIds(profile),
                    clientName: Object.values(participants).find((p) => p.role === 'client')?.name,
                    onLaunchModule: handleLaunchModule,
                  }
                : undefined
            }
          />
        )}

        {/* Captions Popup — every caption stored for this session */}
        {isTherapist && showCaptionsPopup && (
          <CaptionsPopup
            sessionId={sessionId}
            live={transcription.isRecording || translationActive}
            problem={transcription.error}
            translation={translationSettings}
            onTranslationChange={(patch) => writeTranslationSettings(sessionId, patch)}
            liveOnVideo={captionsOnVideo}
            onLiveOnVideoChange={changeCaptionsOnVideo}
            onClose={() => setShowCaptionsPopup(false)}
          />
        )}

        {isTherapist && showModulesPopup && (
          <TherapyModulesPanel
            allowedModuleIds={resolveAllowedModuleIds(profile)}
            activeModuleId={activeModule}
            onLaunch={handleModuleLaunch}
            onClose={() => setShowModulesPopup(false)}
          />
        )}

        {/* Share Whiteboard? — first whiteboard activation */}
        {shareWhiteboardAsk && (
          <ShareWhiteboardModal
            onKeepPrivate={() => {
              setShareWhiteboardAsk(false);
              setWhiteboardShared(false);
              publishWhiteboardState(true, false);
            }}
            onShare={() => {
              setShareWhiteboardAsk(false);
              setWhiteboardShared(true);
              publishWhiteboardState(true, true);
            }}
          />
        )}

        {/* ===== AI CONSENT MODAL ===== */}
        <AIErrorBoundary>
          {showConsentBanner && (
            <AIConsentBanner
              userRole={userRole}
              onConsent={handleConsent}
              otherPartyConsented={
                userRole === 'therapist'
                  ? clientConsented
                  : therapistConsented
              }
            />
          )}
        </AIErrorBoundary>

        {/* Confirm dialog */}
        {showConfirm && (
          <ConfirmEndDialog
            onCancel={() => setShowConfirm(false)}
            onConfirmed={handleLeaveSession}
            onEndOnServer={isTherapist ? endSessionOnServer : undefined}
            isTherapist={isTherapist}
          />
        )}
      </div>
      )}

      <style>{`
        @keyframes pulse {
          0%, 100% { opacity: 1; }
          50% { opacity: 0.3; }
        }
      `}</style>
      <DeviceSettingsDialog open={showDeviceSettings} onOpenChange={setShowDeviceSettings} />
      {/* Client only: crisis helplines, always reachable but out of the way. */}
      {!isTherapist && (
        <div style={{ position: 'fixed', left: 16, bottom: 16, zIndex: 35 }}>
          <CrisisHelpButton />
        </div>
      )}
    </StaadVideo>
    </MotionConfig>
  );
}

/* ===== PILL CONTROLS — mic / camera / end / react / settings =====
   The patient's floating control cluster over the video. The therapist's
   controls now live in <SessionBottomBar>. */
function PillControls({
  onEndClick,
  reactionBarOpen,
  onToggleReactions,
  onOpenSettings,
}: {
  onEndClick: () => void;
  reactionBarOpen: boolean;
  onToggleReactions: () => void;
  onOpenSettings: () => void;
}) {
  // Toggles route device failures (blocked / missing / busy) into the shared
  // notice instead of throwing; a failed device keeps a warning badge.
  const { isMicrophoneEnabled, isCameraEnabled, toggleMic, toggleCamera: toggleCam, micIssue, cameraIssue } = useDeviceToggles();

  const circle = (active = false): React.CSSProperties => ({
    width: 46,
    height: 46,
    borderRadius: '50%',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    border: 'none',
    cursor: 'pointer',
    background: active ? RC.tileActive : RC.tile,
    color: active ? RC.greenDark : RC.ink,
    transition: 'all 0.15s',
  });

  const containerStyle: React.CSSProperties = { position: 'absolute', bottom: 18, left: '50%', transform: 'translateX(-50%)', zIndex: 20, display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', borderRadius: 999, background: 'rgba(255,255,255,0.95)', backdropFilter: 'blur(12px)', boxShadow: '0 10px 30px rgba(0,0,0,0.22)' };

  return (
    <div style={containerStyle}>
      <button
        title={micIssue ? deviceIssueShort('mic', micIssue) : isMicrophoneEnabled ? 'Mute' : 'Unmute'}
        aria-label={`${isMicrophoneEnabled ? 'Mute' : 'Unmute'}${micIssue ? ` (${deviceIssueShort('mic', micIssue)})` : ''}`}
        aria-pressed={!isMicrophoneEnabled}
        onClick={toggleMic}
        style={{ ...circle(), position: 'relative', background: !isMicrophoneEnabled ? RC.redSoft : RC.tile, color: !isMicrophoneEnabled ? RC.red : RC.ink }}
      >
        {isMicrophoneEnabled ? <Mic size={19} /> : <MicOff size={19} />}
        {micIssue && <DeviceWarnBadge />}
      </button>
      <button
        title={cameraIssue ? deviceIssueShort('camera', cameraIssue) : isCameraEnabled ? 'Stop camera' : 'Start camera'}
        aria-label={`${isCameraEnabled ? 'Stop camera' : 'Start camera'}${cameraIssue ? ` (${deviceIssueShort('camera', cameraIssue)})` : ''}`}
        aria-pressed={!isCameraEnabled}
        onClick={toggleCam}
        style={{ ...circle(), position: 'relative', background: !isCameraEnabled ? RC.redSoft : RC.tile, color: !isCameraEnabled ? RC.red : RC.ink }}
      >
        {isCameraEnabled ? <Camera size={19} /> : <CameraOff size={19} />}
        {cameraIssue && <DeviceWarnBadge />}
      </button>
      <button title="Reactions" aria-label="Reactions" aria-pressed={reactionBarOpen} onClick={onToggleReactions} style={circle(reactionBarOpen)}>
        <Smile size={19} />
      </button>
      <button title="End call" aria-label="End call" onClick={onEndClick} style={{ ...circle(), width: 54, height: 54, background: RC.red, color: '#fff', boxShadow: '0 6px 16px rgba(255,90,95,0.4)' }}>
        <PhoneOff size={21} />
      </button>
      <button title="Audio & video settings" aria-label="Audio and video settings" aria-haspopup="dialog" onClick={onOpenSettings} style={circle(false)}>
        <Settings size={19} />
      </button>
    </div>
  );
}

/* ===== PARTICIPANT THUMBNAIL — top strip ===== */
function ParticipantThumb({ name, online, self, width = 200, height = 120 }: { name: string; online: boolean; self: boolean; width?: number; height?: number }) {
  return (
    <div style={{ position: 'relative', width, height, borderRadius: 14, flexShrink: 0, overflow: 'hidden', background: '#f3f5f8', border: `1px solid ${RC.border}`, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ width: 60, height: 60, borderRadius: '50%', background: RC.greenSoft, border: `2px solid ${RC.green}`, display: 'flex', alignItems: 'center', justifyContent: 'center', color: RC.greenDark, fontSize: 24, fontWeight: 600 }}>
        {name?.charAt(0)?.toUpperCase() || '?'}
      </div>
      <div style={{ position: 'absolute', bottom: 7, left: 9, display: 'flex', alignItems: 'center', gap: 5, padding: '3px 9px', borderRadius: 10, background: 'rgba(255,255,255,0.92)', fontSize: 12.5, fontWeight: 600, color: RC.ink, maxWidth: 'calc(100% - 18px)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        <span style={{ width: 6, height: 6, borderRadius: '50%', background: online ? RC.green : RC.inkMuted }} />
        {self ? 'You' : name}
      </div>
    </div>
  );
}

/* ===== REMOTE PARTICIPANT TILE — participants popup =====
   Shows the participant's live camera when we can find it, otherwise falls back
   to the initial-letter thumbnail. LiveKit identities are display names (see
   backend /api/livekit-token), so we match on name; if that fails and there is
   exactly one remote camera (the normal 1:1 session), we use that one.
   Shows VideoStatsBadge (resolution, fps, bitrate) on hover — same as doctor side.
   Auto-resizes to match incoming video's actual aspect ratio. */
function RemoteParticipantThumb({ name, online, width = 200, height = 120 }: { name: string; online: boolean; width?: number; height?: number }) {
  const tracks = useTracks([{ source: Track.Source.Camera, withPlaceholder: false }], { onlySubscribed: true });
  const remote = tracks.filter((t) => !t.participant.isLocal);
  const track =
    remote.find((t) => t.participant.identity === name || t.participant.name === name) ??
    (remote.length === 1 ? remote[0] : undefined);

  const [hover, setHover] = useState(false);
  
  // Auto-resize frame to match incoming video's actual aspect ratio
  const videoStyle = useVideoFrameStyle(track as TrackReference | undefined, width / height);

  if (!track) return <ParticipantThumb name={name} online={online} self={false} width={width} height={height} />;

  return (
    <div
      style={{ position: 'relative', width, flexShrink: 0, overflow: 'hidden', background: 'linear-gradient(135deg, #1a2e28, #142420)', border: `2px solid ${RC.green}`, borderRadius: 14 }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <div style={videoStyle}>
        <VideoTrack trackRef={track as TrackReference} style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
      </div>
      <ConnectionQualityBadge participant={track.participant} style={{ position: 'absolute', top: 6, right: 7 }} />
      {hover && (
        <VideoStatsBadge
          track={track.publication?.track}
          style={{ position: 'absolute', top: 6, right: 42, zIndex: 2 }}
        />
      )}
      <div style={{ position: 'absolute', bottom: 7, left: 9, display: 'flex', alignItems: 'center', gap: 5, padding: '3px 9px', borderRadius: 10, background: 'rgba(255,255,255,0.92)', fontSize: 12.5, fontWeight: 600, color: RC.ink, maxWidth: 'calc(100% - 18px)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        <span style={{ width: 6, height: 6, borderRadius: '50%', background: online ? RC.green : RC.inkMuted }} />
        {name}
      </div>
    </div>
  );
}

/* ===== CONFIRM END DIALOG ===== */
function ConfirmEndDialog({
  onCancel,
  onConfirmed,
  onEndOnServer,
  isTherapist,
}: {
  onCancel: () => void;
  onConfirmed: () => void;
  /** Therapist only: completes the session on the server; false = failed. */
  onEndOnServer?: () => Promise<boolean>;
  isTherapist: boolean;
}) {
  const { disconnect } = useSessionRoom();
  const [ending, setEnding] = useState(false);
  const [failed, setFailed] = useState(false);

  // The therapist stays in the call until the server confirms, so a failed
  // request can be retried instead of leaving the session "Live" for good.
  const handleEnd = async (skipServer = false) => {
    if (onEndOnServer && !skipServer) {
      setEnding(true);
      setFailed(false);
      const ok = await onEndOnServer();
      setEnding(false);
      if (!ok) {
        setFailed(true);
        return;
      }
    }
    disconnect();
    onConfirmed();
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,0.6)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 100,
      }}
    >
      <div
        style={{
          background: 'var(--glass-strong)',
          backdropFilter: 'blur(20px)',
          borderRadius: 16,
          padding: '24px 28px',
          border: '1px solid var(--glass-border)',
          maxWidth: 320,
          textAlign: 'center',
        }}
      >
        <p style={{ color: 'var(--ink)', fontSize: 14, fontWeight: 500, marginBottom: isTherapist ? 6 : 16 }}>
          End this session?
        </p>
        {/* Only the therapist ending it expires the link (see handleLeaveSession). */}
        {isTherapist && !failed && (
          <p style={{ color: 'var(--ink-muted)', fontSize: 12, marginBottom: 16 }}>
            The call ends for everyone and the patient&apos;s join link stops working.
          </p>
        )}
        {failed && (
          <p role="alert" style={{ color: '#e05252', fontSize: 12, marginBottom: 16 }}>
            We couldn&apos;t reach the server to end the session, so it still shows as live and the
            patient&apos;s link still works. Check your connection and try again.
          </p>
        )}
        <div className="flex gap-2 justify-center">
          <button
            onClick={onCancel}
            style={{
              padding: '8px 20px',
              borderRadius: 8,
              border: '1px solid var(--glass-border)',
              background: 'transparent',
              color: 'var(--ink-muted)',
              fontSize: 12,
              cursor: 'pointer',
            }}
          >
            Cancel
          </button>
          {failed && (
            <button
              onClick={() => handleEnd(true)}
              title="Leave the call. The session stays live: end it later from Start a new session."
              style={{
                padding: '8px 14px',
                borderRadius: 8,
                border: '1px solid var(--glass-border)',
                background: 'transparent',
                color: 'var(--ink-muted)',
                fontSize: 12,
                cursor: 'pointer',
              }}
            >
              Leave anyway
            </button>
          )}
          <button
            onClick={() => handleEnd()}
            disabled={ending}
            style={{
              padding: '8px 20px',
              borderRadius: 8,
              border: 'none',
              background: 'var(--accent-bg)',
              color: 'var(--accent)',
              fontSize: 12,
              fontWeight: 600,
              cursor: ending ? 'default' : 'pointer',
              opacity: ending ? 0.7 : 1,
            }}
          >
            {ending ? 'Ending…' : failed ? 'Try again' : 'End'}
          </button>
        </div>
      </div>
    </div>
  );
}
