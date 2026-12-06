// The Resend adapter: the only code in Aurora that knows how Resend talks.
//
// It is a plain HTTPS call on the platform's own fetch — no SDK, no runtime dependency — with an
// explicit time bound, because a provider that never answers must not hold a request that has already
// succeeded in the database. Everything it throws (a refusal, a timeout, a body without an id) ends up
// as a `failed` Delivery with the reason, never as an error the caller sees.
import type { EmailTransport } from './transport.ts';

export const RESEND_ENDPOINT = 'https://api.resend.com/emails';

/** How long one send may take before it is treated as failed. */
export const SEND_TIMEOUT_MS = 5000;

interface ResendResponse {
  id?: string;
  message?: string;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A transport that posts to Resend as `from`, authenticated with the Integration's API key. */
export function resendTransport(settings: { apiKey: string; from: string }): EmailTransport {
  return {
    name: 'resend',
    async send(message) {
      let response: Response;
      try {
        response = await fetch(RESEND_ENDPOINT, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${settings.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: settings.from,
            to: [message.to],
            subject: message.subject,
            text: message.text,
            html: message.html,
          }),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
      } catch (error) {
        // A timeout aborts with a TimeoutError; anything else here is a transport problem.
        throw new Error(`Resend could not be reached: ${reason(error)}`);
      }

      const payload = (await response.json().catch(() => null)) as ResendResponse | null;
      if (!response.ok) {
        const detail = payload?.message ?? response.statusText;
        throw new Error(`Resend refused the message (${response.status}): ${detail}`);
      }
      if (!payload?.id) throw new Error('Resend accepted the message without returning an id');
      return { messageId: payload.id };
    },
  };
}
