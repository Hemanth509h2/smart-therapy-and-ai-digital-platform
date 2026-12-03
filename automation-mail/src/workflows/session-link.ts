// Email twin of WhatsApp workflow 03: started by POST /send-session-link
// {"sessionId": "..."} (see src/index.ts). The backend creates or reuses the
// client's join link and emails it to the client's addresses on file.
import { NonRetryableError } from 'cloudflare:workflows';
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { Env } from '../env';
import { backend } from '../lib/backend';
import { HTTP_STEP } from './shared';

export type SessionLinkParams = { sessionId: string };

type Answer = { sent?: boolean; skipped?: boolean; reason?: string; error?: string };

export class SessionLinkWorkflow extends WorkflowEntrypoint<Env, SessionLinkParams> {
  async run(event: WorkflowEvent<SessionLinkParams>, step: WorkflowStep) {
    const { sessionId } = event.payload;
    return step.do('email join link', HTTP_STEP, async () => {
      // The run id makes the send once-only: a retry of this step that comes
      // after the email went out is skipped by the backend.
      const { status, body } = await backend<Answer>(this.env, `email/sessions/${encodeURIComponent(sessionId)}/join-link`, {
        method: 'POST',
        query: { runId: event.instanceId },
      });
      // 404 (session deleted) and 409 (cancelled / completed): nothing to send, ever.
      if (status >= 400) throw new NonRetryableError(`join link: ${status} ${body?.error ?? ''}`);
      return { sent: Boolean(body?.sent), reason: body?.reason ?? null };
    });
  }
}
