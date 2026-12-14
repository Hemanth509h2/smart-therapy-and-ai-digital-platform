// WhatsApp Cloud API: send one text message.
//
// Throws on 429, 5xx and network errors, so the step retries. Any other
// non-2xx (bad number, expired 24-hour window, ...) is permanent: it is
// returned as { ok: false } so one bad recipient never stops the rest.
// Business-initiated messages to someone who hasn't written in the last 24
// hours need an approved template; plain text then fails with code 131047.
import type { Env } from '../env';

const MAX_TEXT = 4096; // WhatsApp's limit for a text body

export type SendResult = { ok: true } | { ok: false; status: number; code?: number };

export function waNumber(phone: string): string {
  return phone.replace(/[^\d]/g, '');
}

export async function sendText(env: Env, to: string, body: string, previewUrl = false): Promise<SendResult> {
  const version = env.WHATSAPP_API_VERSION || 'v23.0';
  const res = await fetch(`${env.WHATSAPP_API_URL || 'https://graph.facebook.com'}/${version}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.WHATSAPP_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: waNumber(to),
      type: 'text',
      text: { body: body.length > MAX_TEXT ? `${body.slice(0, MAX_TEXT - 1)}…` : body, preview_url: previewUrl },
    }),
  });
  if (res.ok) return { ok: true };
  let code: number | undefined;
  try {
    code = ((await res.json()) as any)?.error?.code;
  } catch {
    /* no JSON body */
  }
  if (res.status === 429 || res.status >= 500) throw new Error(`WhatsApp answered ${res.status}${code ? ` (code ${code})` : ''}`);
  console.warn(`[whatsapp] send refused: ${res.status}${code ? ` code ${code}` : ''}`);
  return { ok: false, status: res.status, code };
}
