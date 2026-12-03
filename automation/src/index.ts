// staad-automation: the n8n workflows in ../n8n, rebuilt as Cloudflare Workflows.
//
//   01 daily doctor schedule  DailyScheduleWorkflow   schedule in wrangler.jsonc (07:00 India time)
//   02 session reminders      RemindersWorkflow       schedule in wrangler.jsonc (every 15 minutes)
//   03 send session link      SessionLinkWorkflow     POST /send-session-link {"sessionId"}
//   04 doctor chatbot         DoctorChatbotWorkflow   WhatsApp webhook GET/POST /whatsapp
//
// HTTP routes:
//   GET  /                         {"status":"ok"}
//   POST /send-session-link        header x-staad-webhook-secret; also at
//                                  /webhook/staad-send-session-link (n8n's path)
//   GET  /whatsapp                 Meta's webhook verification
//   POST /whatsapp                 Meta's message events (signed with the app secret)
//   POST /run/daily-schedule       run 01 now   } header x-staad-webhook-secret,
//   POST /run/reminders            run 02 now   } for testing
import type { Env } from './env';
import { hmacSha256Hex, isAlreadyExists, json, safeEqual, sha256Hex } from './lib/util';

export { ChatMemory } from './chat-memory';
export { DailyScheduleWorkflow } from './workflows/daily-schedule';
export { DoctorChatbotWorkflow } from './workflows/doctor-chatbot';
export { RemindersWorkflow } from './workflows/reminders';
export { SessionLinkWorkflow } from './workflows/session-link';

// Chatbot instances hold client details in their step history: keep them a
// short time. A WhatsApp message older than this is not answered (Meta
// re-delivers failed webhooks for days).
const CHATBOT_RETENTION = { successRetention: '1 day', errorRetention: '3 days' } as const;
const MAX_MESSAGE_AGE_S = 60 * 60;

function hasSecret(request: Request, env: Env): boolean {
  return safeEqual(request.headers.get('x-staad-webhook-secret'), env.WEBHOOK_SECRET);
}

async function sendSessionLink(request: Request, env: Env): Promise<Response> {
  if (!hasSecret(request, env)) return json({ error: 'Forbidden' }, 403);
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Send JSON: {"sessionId": "..."}' }, 400);
  }
  const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
  if (!sessionId || sessionId.length > 200) return json({ error: 'Give the sessionId.' }, 400);
  const instance = await env.SESSION_LINK.create({ params: { sessionId } });
  return json({ ok: true, id: instance.id }, 202);
}

async function runNow(env: Env, workflow: Workflow): Promise<Response> {
  const instance = await workflow.create();
  return json({ ok: true, id: instance.id }, 202);
}

function verifyWhatsApp(url: URL, env: Env): Response {
  const p = url.searchParams;
  if (p.get('hub.mode') === 'subscribe' && safeEqual(p.get('hub.verify_token'), env.WHATSAPP_VERIFY_TOKEN)) {
    return new Response(p.get('hub.challenge') ?? '', { status: 200 });
  }
  return new Response('Forbidden', { status: 403 });
}

type WaMessage = { id?: string; from?: string; timestamp?: string; type?: string; text?: { body?: string } };

async function whatsAppEvent(request: Request, env: Env): Promise<Response> {
  const raw = await request.text();
  const signature = request.headers.get('x-hub-signature-256')?.replace(/^sha256=/, '');
  if (!env.WHATSAPP_APP_SECRET || !safeEqual(signature, await hmacSha256Hex(env.WHATSAPP_APP_SECRET, raw))) {
    return new Response('Forbidden', { status: 403 });
  }
  let payload: any;
  try {
    payload = JSON.parse(raw);
  } catch {
    return new Response('ok'); // signed but unreadable: nothing to do, don't make Meta retry
  }

  const now = Date.now() / 1000;
  const starts: Promise<unknown>[] = [];
  for (const entry of payload?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const value = change?.value;
      // Delivery/read statuses, and messages to another number on the same app, are ignored.
      if (change?.field !== 'messages' || value?.metadata?.phone_number_id !== env.WHATSAPP_PHONE_NUMBER_ID) continue;
      for (const m of (value.messages ?? []) as WaMessage[]) {
        // As in n8n, only text messages get an answer.
        if (m.type !== 'text' || !m.id || !m.from || !m.text?.body?.trim()) continue;
        if (now - Number(m.timestamp ?? now) > MAX_MESSAGE_AGE_S) continue;
        // One instance per WhatsApp message id, so a re-delivered webhook is
        // answered once. Message ids contain characters instance ids can't.
        const id = `wa-${await sha256Hex(m.id)}`;
        starts.push(
          env.DOCTOR_CHATBOT.create({ id, params: { from: m.from, text: m.text.body }, retention: CHATBOT_RETENTION }).catch((err) => {
            if (!isAlreadyExists(err)) throw err;
          }),
        );
      }
    }
  }
  const results = await Promise.allSettled(starts);
  // Nothing started (Workflows unavailable): let Meta retry later.
  if (results.some((r) => r.status === 'rejected')) {
    console.error('[whatsapp] could not start a chatbot instance');
    return new Response('retry', { status: 500 });
  }
  return new Response('ok');
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname.replace(/\/+$/, '') || '/'}`;
    switch (route) {
      case 'GET /':
        return json({ status: 'ok' });
      case 'POST /send-session-link':
      case 'POST /webhook/staad-send-session-link':
        return sendSessionLink(request, env);
      case 'GET /whatsapp':
        return verifyWhatsApp(url, env);
      case 'POST /whatsapp':
        return whatsAppEvent(request, env);
      case 'POST /run/daily-schedule':
        return hasSecret(request, env) ? runNow(env, env.DAILY_SCHEDULE) : json({ error: 'Forbidden' }, 403);
      case 'POST /run/reminders':
        return hasSecret(request, env) ? runNow(env, env.REMINDERS) : json({ error: 'Forbidden' }, 403);
      default:
        return json({ error: 'Not found' }, 404);
    }
  },
} satisfies ExportedHandler<Env>;
