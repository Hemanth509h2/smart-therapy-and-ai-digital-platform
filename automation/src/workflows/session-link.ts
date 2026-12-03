// n8n 03 "Send session join link to client": started by POST
// /send-session-link {"sessionId": "..."} (see src/index.ts). The backend
// creates or reuses the client's join link and writes the message.
import { NonRetryableError } from 'cloudflare:workflows';
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { Env } from '../env';
import { backend } from '../lib/backend';
import { sendText } from '../lib/whatsapp';
import { HTTP_STEP } from './shared';

export type SessionLinkParams = { sessionId: string };

type JoinLinkResponse = { client?: { phoneNumber?: string | null }; shouldSend?: boolean; message?: string; error?: string };

export class SessionLinkWorkflow extends WorkflowEntrypoint<Env, SessionLinkParams> {
  async run(event: WorkflowEvent<SessionLinkParams>, step: WorkflowStep) {
    const { sessionId } = event.payload;
    const out = await step.do('create join link', { ...HTTP_STEP, sensitive: 'output' }, async () => {
      const { status, body } = await backend<JoinLinkResponse>(this.env, `sessions/${encodeURIComponent(sessionId)}/join-link`, { method: 'POST' });
      // 404 (session deleted) and 409 (cancelled / completed): nothing to send, ever.
      if (status >= 400) throw new NonRetryableError(`join link: ${status} ${body?.error ?? ''}`);
      if (!body.shouldSend || !body.client?.phoneNumber || !body.message) return null;
      return { to: body.client.phoneNumber, message: body.message };
    });
    if (!out) return { sent: false, reason: 'client has no phone number' };

    const r = await step.do('send join link', { ...HTTP_STEP, sensitive: 'output' }, () => sendText(this.env, out.to, out.message, true));
    return { sent: r.ok };
  }
}
