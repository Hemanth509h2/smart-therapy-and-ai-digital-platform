// Bindings and settings of the staad-mail-automation Worker (wrangler.jsonc).
// Secrets are set with `npx wrangler secret put <NAME>`; see README.md.
import type { SessionLinkParams } from './workflows/session-link';

export interface Env {
  // Workflows
  DAILY_SCHEDULE: Workflow;
  REMINDERS: Workflow;
  SESSION_LINK: Workflow<SessionLinkParams>;
  // Optional service binding to the backend Worker (smart-backend). When set,
  // backend calls go through it instead of the public internet.
  BACKEND?: Fetcher;

  // Vars
  BACKEND_URL: string; // e.g. https://smart-backend.<you>.workers.dev

  // Secrets
  AUTOMATION_API_KEY: string; // same value as the backend's AUTOMATION_API_KEY
  WEBHOOK_SECRET: string; // callers of /send-session-link send it as x-staad-webhook-secret
}
