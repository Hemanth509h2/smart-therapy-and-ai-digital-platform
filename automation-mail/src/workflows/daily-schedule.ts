// Email twin of WhatsApp workflow 01: every morning, email each therapist who
// has sessions today the day's list. Started at 01:30 UTC (07:00 India time)
// by the cron in src/index.ts. The backend builds and sends the emails.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { Env } from '../env';
import { HTTP_STEP, getOrFail, sendAll, type Outgoing } from './shared';

type ListResponse = { date: string; doctorIds: string[] };

export class DailyScheduleWorkflow extends WorkflowEntrypoint<Env> {
  async run(_event: WorkflowEvent<unknown>, step: WorkflowStep) {
    const outgoing = await step.do('list therapists with sessions today', HTTP_STEP, async (): Promise<Outgoing[]> => {
      const data = await getOrFail<ListResponse>(this.env, 'email/daily-schedule');
      return (data.doctorIds ?? []).map((id) => ({
        key: id,
        path: `email/daily-schedule/${encodeURIComponent(id)}`,
        query: { date: data.date },
      }));
    });
    const result = await sendAll(this.env, step, outgoing, 'email schedule');
    console.log(`[mail daily-schedule] ${result.sent}/${result.total} sent, ${result.skipped} skipped, ${result.failed} failed`);
    return result;
  }
}
