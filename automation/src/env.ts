// Bindings and settings of the staad-automation Worker (wrangler.jsonc).
// Secrets are set with `npx wrangler secret put <NAME>`; see README.md.
import type { ChatMemory } from './chat-memory';
import type { ChatbotParams } from './workflows/doctor-chatbot';
import type { SessionLinkParams } from './workflows/session-link';

export interface Env {
  // Workflows
  DAILY_SCHEDULE: Workflow;
  REMINDERS: Workflow;
  SESSION_LINK: Workflow<SessionLinkParams>;
  DOCTOR_CHATBOT: Workflow<ChatbotParams>;
  // Last few chatbot messages per doctor (Durable Object, strongly consistent)
  CHAT_MEMORY: DurableObjectNamespace<ChatMemory>;
  // Optional service binding to the backend Worker (smart-backend). When set,
  // backend calls go through it instead of the public internet.
  BACKEND?: Fetcher;

  // Vars
  BACKEND_URL: string; // e.g. https://smart-backend.<you>.workers.dev (no trailing slash needed)
  WHATSAPP_API_VERSION?: string; // Graph API version, default v23.0
  CLAUDE_MODEL?: string; // default claude-sonnet-5-5
  // Overrides for local testing only (fake servers); leave unset.
  WHATSAPP_API_URL?: string; // default https://graph.facebook.com
  ANTHROPIC_BASE_URL?: string;

  // Secrets
  AUTOMATION_API_KEY: string; // same value as the backend's AUTOMATION_API_KEY
  WHATSAPP_TOKEN: string; // WhatsApp Cloud API access token
  WHATSAPP_PHONE_NUMBER_ID: string; // the sending number's id (not the number)
  WHATSAPP_VERIFY_TOKEN: string; // any string; the same one goes into Meta's webhook settings
  WHATSAPP_APP_SECRET: string; // Meta app secret, checks X-Hub-Signature-256
  ANTHROPIC_API_KEY: string;
  WEBHOOK_SECRET: string; // callers of /send-session-link send it as x-staad-webhook-secret
}
