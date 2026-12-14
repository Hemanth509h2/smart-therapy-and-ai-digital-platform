import { Router } from 'express';
import { sessionTherapistStatus } from '@/lib/core/links';
import { redisGet, redisKey, redisSetLater } from '@/lib/core/redis';
import { requireAuth } from '@/lib/http/apiAuth';
import { errorResponse, notYourProfile } from '@/lib/http/apiError';
import { rejectIfLimited } from '@/lib/http/rateLimit';
import { handle, send } from '@/lib/http/reply';
import { TranscriptCryptoError } from '@/lib/sessions/transcript-crypto';
import {
  appendSessionLogs,
  checkAIConsent,
  readSessionLogs,
  type StoredCaption,
  type TranscriptChunk,
} from '@/lib/sessions/transcript-store';

export const router = Router();

// ---- /api/sessions/:sessionId/logs ---------------------------------------------
//
// The session's spoken words: transcript lines (speech-to-text) and finished
// captions. The therapist's browser sends them here in small batches instead
// of writing Firestore directly, so the server can encrypt them at rest
// (lib/sessions/transcript-store.ts). The same therapist reads them back,
// decrypted, with GET. Only the session's therapist may do either: the client
// and guests never see the stored transcript.

const MAX_BATCH = 50;
const MAX_TEXT = 5000;

// "This uid is this session's therapist" and "both sides consented", cached
// briefly: the browser posts every second or so during a call.
const OWNER_TTL_MS = 5 * 60 * 1000;
const CONSENT_TTL_MS = 30 * 1000;
const ownerCache = new Map<string, number>();
const consentCache = new Map<string, number>();
function remember(cache: Map<string, number>, key: string, ttl: number) {
  if (cache.size > 5000) cache.clear();
  cache.set(key, Date.now() + ttl);
}
const fresh = (cache: Map<string, number>, key: string) => (cache.get(key) ?? 0) > Date.now();

async function sessionTherapistCheck(uid: string, sessionId: string): Promise<'ok' | 'missing' | 'forbidden'> {
  const key = `${uid}|${sessionId}`;
  if (fresh(ownerCache, key)) return 'ok';
  const status = await sessionTherapistStatus(uid, sessionId);
  if (status === 'ok') remember(ownerCache, key, OWNER_TTL_MS);
  return status;
}

// Same dev-only bypass as /api/stt-token, never in production.
const sttTestMode = () => process.env.NEXT_PUBLIC_STT_TEST_MODE === 'true' && process.env.NODE_ENV !== 'production';

// Memory, then Redis (shared by all instances), then Firestore. Only a yes
// is cached, for CONSENT_TTL_MS.
async function consented(sessionId: string): Promise<boolean> {
  if (sttTestMode() || fresh(consentCache, sessionId)) return true;
  const rk = redisKey('ai-consent', sessionId);
  if ((await redisGet(rk)) !== '1') {
    if (!(await checkAIConsent(sessionId))) return false;
    redisSetLater(rk, '1', CONSENT_TTL_MS);
  }
  remember(consentCache, sessionId, CONSENT_TTL_MS);
  return true;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isText = (v: unknown, max = MAX_TEXT): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

// Same shapes the Firestore rules used to check when the browser wrote them.
function parseLine(v: unknown): TranscriptChunk | null {
  if (!v || typeof v !== 'object') return null;
  const l = v as Record<string, unknown>;
  if (!isText(l.text) || (l.speaker !== 'therapist' && l.speaker !== 'client') || !isNum(l.timestamp)) return null;
  if (l.sessionMinute !== undefined && !isNum(l.sessionMinute)) return null;
  return { text: l.text.trim(), speaker: l.speaker, timestamp: l.timestamp, sessionMinute: isNum(l.sessionMinute) ? l.sessionMinute : 0 };
}

function parseCaption(v: unknown): StoredCaption | null {
  if (!v || typeof v !== 'object') return null;
  const c = v as Record<string, unknown>;
  if (!isText(c.id, 200) || !isText(c.speaker, 120) || !isText(c.text) || !isNum(c.at)) return null;
  if (c.original !== undefined && c.original !== '' && !isText(c.original)) return null;
  return { id: c.id, speaker: c.speaker, text: c.text.trim(), original: typeof c.original === 'string' ? c.original : '', at: c.at };
}

const ENCRYPTION_UNAVAILABLE = {
  error: "Live transcripts can't be saved right now: transcript encryption is switched on but its key isn't set up on the server. Ask an admin to check TRANSCRIPT_ENCRYPTION_KEY.",
  code: 'TRANSCRIPT_ENCRYPTION_UNAVAILABLE',
};

// POST { transcript?: TranscriptChunk[], captions?: StoredCaption[] }
router.post('/sessions/:sessionId/logs', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    if (await rejectIfLimited(res, { name: 'session-logs-write', limit: 1500, windowMs: 10 * 60 * 1000 }, auth.uid)) return;

    const sessionId = req.params.sessionId;
    const who = await sessionTherapistCheck(auth.uid, sessionId);
    if (who === 'missing') return res.status(404).json({ error: 'This session no longer exists. It may have been deleted.' });
    if (who === 'forbidden') return send(res, notYourProfile('this session'));

    const body = req.body ?? {};
    const rawLines: unknown[] = Array.isArray(body.transcript) ? body.transcript : [];
    const rawCaptions: unknown[] = Array.isArray(body.captions) ? body.captions : [];
    if (!rawLines.length && !rawCaptions.length) return res.status(400).json({ error: 'Nothing to save.' });
    if (rawLines.length > MAX_BATCH || rawCaptions.length > MAX_BATCH) {
      return res.status(400).json({ error: `Send at most ${MAX_BATCH} lines and ${MAX_BATCH} captions at a time.` });
    }
    const lines = rawLines.map(parseLine);
    const captions = rawCaptions.map(parseCaption);
    if (lines.includes(null) || captions.includes(null)) {
      return res.status(400).json({ error: 'A transcript line or caption was not in the expected format.' });
    }

    // Spoken words are stored only with both participants' AI consent.
    if (!(await consented(sessionId))) {
      return res.status(403).json({
        error: 'Both you and the client need to allow AI features before the transcript can be saved.',
        code: 'AI_CONSENT_REQUIRED',
      });
    }

    try {
      await appendSessionLogs(sessionId, lines as TranscriptChunk[], captions as StoredCaption[]);
    } catch (e: any) {
      if (e instanceof TranscriptCryptoError) return res.status(503).json(ENCRYPTION_UNAVAILABLE);
      // Firestore NOT_FOUND: the room hasn't been started (provisioned) yet.
      if (e?.code === 5) return res.status(409).json({ error: 'This session has not started yet, so there is nothing to add the transcript to.' });
      throw e;
    }
    return res.json({ saved: { transcript: lines.length, captions: captions.length } });
  } catch (error: any) {
    return send(res, errorResponse(error, 'Session logs save error'));
  }
}));

// GET ?transcriptFrom=N&captionsFrom=M
//   -> { transcript, captions, totals: { transcript, captions } }, decrypted.
// The offsets skip entries the browser already has; see readSessionLogs.
router.get('/sessions/:sessionId/logs', handle(async (req, res) => {
  try {
    const auth = await requireAuth(req);
    if (!auth.ok) return send(res, auth.response);
    if (await rejectIfLimited(res, { name: 'session-logs-read', limit: 600, windowMs: 10 * 60 * 1000 }, auth.uid)) return;

    const sessionId = req.params.sessionId;
    const who = await sessionTherapistCheck(auth.uid, sessionId);
    if (who === 'missing') return res.status(404).json({ error: 'This session no longer exists. It may have been deleted.' });
    if (who === 'forbidden') return send(res, notYourProfile('this session'));

    res.set('Cache-Control', 'no-store');
    const offset = (v: unknown) => {
      const n = Number(v);
      return Number.isInteger(n) && n > 0 ? n : 0;
    };
    return res.json(await readSessionLogs(sessionId, {
      transcript: offset(req.query.transcriptFrom),
      captions: offset(req.query.captionsFrom),
    }));
  } catch (error: any) {
    if (error instanceof TranscriptCryptoError) return res.status(503).json(ENCRYPTION_UNAVAILABLE);
    return send(res, errorResponse(error, 'Session logs read error'));
  }
}));
