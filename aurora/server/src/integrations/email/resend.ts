// The Resend adapter: the only code in Aurora that knows how Resend talks.
//
// It is a plain HTTPS call on the platform's own fetch — no SDK, no runtime dependency — with an
// explicit time bound, because a provider that never answers must not hold a request that has already
// succeeded in the database. Everything it throws (a refusal, a timeout, a body without an id) ends up
// as a `failed` Delivery with the reason, never as an error the caller sees.
import { DEFAULT_RESEND_BASE_URL } from '../../config.ts';
import type { EmailTransport } from './transport.ts';

/** Resend's send endpoint, below whatever base address the adapter is pointed at. */
export const RESEND_EMAILS_PATH = '/emails';

/**
 * The address one send is posted to. The base is configuration (RESEND_BASE_URL), so a local
 * end-to-end stack can stand a stub in for Resend and no test has to reach the real API.
 */
export function resendEndpoint(baseUrl: string = DEFAULT_RESEND_BASE_URL): string {
  return `${baseUrl.replace(/\/+$/, '')}${RESEND_EMAILS_PATH}`;
}

/**
 * How long one send may take before it is treated as failed.
 *
 * It is the email half of a booking's external work, so it is kept inside the budget the calendar
 * fan-out runs under (EXTERNAL_WORK_BUDGET_MS, integrations/calendar/seam.ts): a booking waits for the
 * slower of its two halves, which is only true while neither half may outlast the other by much. A
 * healthy Resend answers in a few hundred milliseconds, so this is generous for one POST, and a send
 * that runs past it is abandoned and reported as failed — the attempt is recorded, the booking is not
 * held open.
 */
export const SEND_TIMEOUT_MS = 2_000;

interface ResendResponse {
  id?: string;
  message?: string;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A transport that posts to Resend as `from`, authenticated with the Integration's API key. */
export function resendTransport(settings: { apiKey: string; from: string; baseUrl?: string }): EmailTransport {
  const endpoint = resendEndpoint(settings.baseUrl);
  return {
    name: 'resend',
    async send(message) {
      let response: Response;
      try {
        response = await fetch(endpoint, {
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
