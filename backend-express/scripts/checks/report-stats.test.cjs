// Checks the session report's quantitative section (lib/reports/stats.ts).
// Run after `npm run build`:  node scripts/checks/report-stats.test.cjs
//
// - talk, turns and silence are counted from the transcript
// - module time comes from open/close events; open/close aren't activities
// - accuracy from right/wrong answers, the activity's own %, or score/max
// - moods, call-plan progress, measures and history pass through
// - with nothing captured, figures are null, never a made-up 0
const assert = require('assert');
const path = require('path');

const { computeReportStats, snapshotOf } = require(path.join(__dirname, '../../dist/lib/reports/stats.js'));

const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
const min = (m, s = 0) => T0 + m * 60000 + s * 1000;
const line = (speaker, text, m, s = 0) => ({ speaker, text, timestamp: min(m, s), sessionMinute: m });
const ev = (module, type, m, metrics) => ({ module, type, detail: type, timestamp: min(m), ...(metrics ? { metrics } : {}) });

const inputs = {
  transcript: [
    line('therapist', 'Hello how are you today', 0),
    line('client', 'I am okay', 0, 20),
    line('client', 'a bit worried about school', 0, 30),
    line('therapist', 'Tell me more', 1),
    line('unknown', 'mumble', 1, 10),
    // minute 2 and 3: nobody spoke
    line('client', 'there is a maths test tomorrow and I feel sick', 4),
  ],
  moduleEvents: [
    ev('emotion-detective', 'module_opened', 5),
    ev('emotion-detective', 'emotion_identified', 6, { correct: true }),
    ev('emotion-detective', 'emotion_identified', 7, { correct: false }),
    ev('emotion-detective', 'emotion_identified', 8, { correct: true }),
    ev('emotion-detective', 'emotion_identified', 9, { correct: true }),
    ev('emotion-detective', 'level_completed', 10),
    ev('n-back-challenge', 'module_opened', 15),        // closes emotion-detective at 15
    ev('n-back-challenge', 'completed', 18, { accuracyPct: 80, score: 8, errors: 2 }),
    ev('n-back-challenge', 'completed', 20, { accuracyPct: 60, score: 6, errors: 4 }),
    ev('n-back-challenge', 'module_closed', 21),
    ev('grounding-game', 'module_opened', 30),          // still open at the end (40)
    ev('grounding-game', 'completed', 32, { mood: 'worried', moodWhen: 'before' }),
    ev('grounding-game', 'mood_check', 33, { mood: 'calm', moodWhen: 'after' }),
    ev('drag-drop-sorting', 'completed', 35, { score: 3, max: 4 }),  // never opened: no time
  ],
  therapistNotes: [{ content: 'n1', timestamp: '' }],
  callPlan: { tasks: [{ id: 'a', text: 'x', done: true }, { id: 'b', text: 'y' }, { id: 'c', text: 'z', done: true }] },
};

const history = [{ sessionId: 'old', date: '2026-11-24T10:00:00.000Z', minutes: 40, clientSharePct: 20, activityEvents: 3, moduleAccuracy: { 'emotion-detective': 50 } }];
const ctx = {
  session: { scheduledAt: new Date(min(-5)), startedAt: new Date(min(0)), endedAt: new Date(min(40)) },
  measures: [{ metricType: 'MOOD_SCORE', value: 6, unit: 'scale_1_10' }],
  history,
};

const s = computeReportStats(inputs, ctx);

assert.strictEqual(s.version, 2);
// Talk (v1 figures unchanged).
assert.strictEqual(s.talk.therapistWords, 8);
assert.strictEqual(s.talk.clientWords, 3 + 5 + 10);
assert.strictEqual(s.talk.totalLines, 6);
assert.strictEqual(s.durationMinutes, 5);

// Timing.
assert.deepStrictEqual(
  { actual: s.timing.actualMinutes, late: s.timing.lateStartMinutes },
  { actual: 40, late: 5 });

// Conversation: client lines at 0:20 and 0:30 are one turn; 'unknown' is left out.
assert.strictEqual(s.conversation.therapistTurns, 2);
assert.strictEqual(s.conversation.clientTurns, 2);
assert.strictEqual(s.conversation.longestClientTurnWords, 10);
assert.strictEqual(s.conversation.avgClientWordsPerTurn, 9);
assert.strictEqual(s.conversation.silentMinutes, 2);
assert.strictEqual(s.conversation.unattributedLines, 1);

// Activities don't count open/close markers.
assert.strictEqual(s.activityTotal, 10);
const mod = (id) => s.modules.find((m) => m.module === id);
assert.strictEqual(mod('emotion-detective').minutes, 10);
assert.deepStrictEqual(mod('emotion-detective').answers, { correct: 3, total: 4 });
assert.strictEqual(mod('emotion-detective').accuracyPct, 75);
assert.strictEqual(mod('emotion-detective').completions, 1);
assert.strictEqual(mod('n-back-challenge').minutes, 6);
assert.strictEqual(mod('n-back-challenge').accuracyPct, 70);
assert.strictEqual(mod('n-back-challenge').bestScore, 8);
assert.strictEqual(mod('n-back-challenge').errors, 6);
assert.strictEqual(mod('grounding-game').minutes, 10);
assert.strictEqual(mod('drag-drop-sorting').minutes, null);
assert.strictEqual(mod('drag-drop-sorting').accuracyPct, 75);
assert.strictEqual(mod('drag-drop-sorting').errors, null);

// Moods, in order, with the session minute.
assert.deepStrictEqual(s.moods.map((m) => [m.minute, m.mood, m.when]), [[32, 'worried', 'before'], [33, 'calm', 'after']]);

assert.deepStrictEqual(s.callPlan, { tasksDone: 2, tasksTotal: 3 });
assert.deepStrictEqual(s.measures, ctx.measures);
assert.deepStrictEqual(s.history, history);

// Snapshot for the next session's comparison.
const snap = snapshotOf(s, 'this', new Date(min(0)));
assert.strictEqual(snap.minutes, 40);
assert.strictEqual(snap.moduleAccuracy['emotion-detective'], 75);
assert.strictEqual(snap.moduleAccuracy['grounding-game'], undefined);
// v1 stats (no timing, no modules) still snapshot.
const v1 = { version: 1, durationMinutes: 30, talk: { clientSharePct: 40 }, activityTotal: 2 };
assert.deepStrictEqual(snapshotOf(v1, 'v1', null), { sessionId: 'v1', date: null, minutes: 30, clientSharePct: 40, activityEvents: 2, moduleAccuracy: {} });

// Nothing captured: nulls and empties, no invented zeros.
const empty = computeReportStats({ transcript: [], moduleEvents: [], therapistNotes: [], callPlan: null });
assert.strictEqual(empty.talk.captured, false);
assert.strictEqual(empty.durationMinutes, null);
assert.strictEqual(empty.conversation, null);
assert.strictEqual(empty.timing.actualMinutes, null);
assert.strictEqual(empty.callPlan, null);
assert.deepStrictEqual(empty.modules, []);
assert.deepStrictEqual(empty.history, []);

console.log('report-stats: all checks passed');
