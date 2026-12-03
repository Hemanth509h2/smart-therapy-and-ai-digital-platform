// n8n 02 "Session reminders (every 15 min)": WhatsApp clients whose session
// starts in about 1 hour (60-75 min) or about 24 hours (1440-1455 min). The
// windows are 15 minutes wide, the same as the schedule, so each session
// falls in each window once.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { Env } from '../env';
import { getOrFail, sendAll, type Outgoing } from './shared';

type RemindersResponse = {
  sessions: { sessionId: string; client: { phoneNumber?: string | null }; message: string }[];
};

// The backend measures the window from the moment it is asked, so a late
// retry would shift it: keep retries few and quick.
const FETCH_STEP = { retries: { limit: 2, delay: '5 seconds', backoff: 'constant' }, timeout: '30 seconds', sensitive: 'output' } as const;

const WINDOWS = [
  { name: '1 hour', from: 60, to: 75 },
  { name: '24 hours', from: 1440, to: 1455 },
];

export class RemindersWorkflow extends WorkflowEntrypoint<Env> {
  async run(_event: WorkflowEvent<unknown>, step: WorkflowStep) {
    const outgoing: Outgoing[] = [];
    for (const w of WINDOWS) {
      const items = await step.do(`get sessions in ${w.name}`, FETCH_STEP, async (): Promise<Outgoing[]> => {
        const data = await getOrFail<RemindersResponse>(this.env, 'reminders', { fromMinutes: String(w.from), toMinutes: String(w.to) });
        return (data.sessions ?? [])
          .filter((s) => s.client?.phoneNumber && s.message)
          .map((s) => ({ key: `${s.sessionId}-${w.from}`, to: s.client.phoneNumber!, message: s.message }));
      });
      outgoing.push(...items);
    }
    const result = await sendAll(this.env, step, outgoing, 'send reminder');
    if (result.total) console.log(`[reminders] ${result.sent}/${result.total} sent, ${result.failed} failed`);
    return result;
  }
}
