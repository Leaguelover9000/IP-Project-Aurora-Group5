// The email seam: one command over the email Integration.
//
//   await email.deliver({ kind, facts, recipientIds });
//
// Callers state which patient-facing moment happened and which users should hear about it. The seam
// looks up their addresses, builds one body per kind (plain text and HTML from the same facts), hands
// one message per recipient to the transport, and records a Delivery row for every attempt.
//
// Two rules the seam keeps:
//   * a provider failure is recorded, never thrown: email trouble must not break a booking, and the
//     reason must be on the Delivery row so a blip is diagnosable;
//   * with the Integration disabled there is no transport, so nothing is attempted and no Delivery row
//     is written. The switch is the Integration's state — never the truthiness of EMAIL_FROM, which
//     always has a default.
import { asc, inArray } from 'drizzle-orm';
import { config } from '../../config.ts';
import { db } from '../../db/index.ts';
import { users } from '../../db/schema.ts';
import type { EmailableKind } from './allowlist.ts';
import { buildEmail, type EmailFacts } from './bodies.ts';
import { finishDelivery, startDelivery } from './deliveries.ts';
import { resendTransport } from './resend.ts';
import type { EmailTransport } from './transport.ts';

export interface EmailDeliveryRequest {
  kind: EmailableKind;
  facts: EmailFacts;
  /** The users who should receive this message. Their addresses come from their accounts. */
  recipientIds: readonly number[];
}

export interface EmailSeam {
  deliver(request: EmailDeliveryRequest): Promise<void>;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The transport configuration describes, or null when the Integration is disabled. */
export function configuredTransport(): EmailTransport | null {
  if (config.integrations.email !== 'enabled') return null;
  return resendTransport({ apiKey: config.resendApiKey, from: config.emailFrom, baseUrl: config.resendBaseUrl });
}

let activeTransport: EmailTransport | null = configuredTransport();

/**
 * Replaces the process's transport. The app builds it once from configuration and never calls this;
 * tests use it to inject a fake instead of reaching a real mailbox. Null means "no Integration".
 */
export function useEmailTransport(transport: EmailTransport | null): void {
  activeTransport = transport;
}

/** The addresses of these users, in a stable order. A user that no longer exists is simply absent. */
async function recipientEmails(ids: readonly number[]): Promise<{ user_id: number; email: string }[]> {
  const unique = [...new Set(ids)].filter(Boolean);
  if (unique.length === 0) return [];
  return db
    .select({ user_id: users.user_id, email: users.email })
    .from(users)
    .where(inArray(users.user_id, unique))
    .orderBy(asc(users.user_id));
}

/**
 * Hands one message per recipient to the provider and records one Delivery per attempt. Never throws:
 * whatever goes wrong is logged, and the caller's operation has already committed.
 */
export async function deliver(request: EmailDeliveryRequest): Promise<void> {
  const transport = activeTransport;
  if (!transport) return; // Integration disabled: no attempt, so no Delivery record

  try {
    const body = buildEmail(request.kind, request.facts);
    for (const person of await recipientEmails(request.recipientIds)) {
      const deliveryId = await startDelivery({
        appointmentId: request.facts.appointmentId,
        userId: person.user_id,
        recipient: person.email,
        kind: request.kind,
      });
      // The provider's answer decides the outcome; closing the row is not part of the attempt, so a
      // database problem here is not mistaken for a refused message.
      let messageId: string | null = null;
      let failure: string | null = null;
      try {
        messageId = (await transport.send({ to: person.email, ...body })).messageId;
      } catch (error) {
        failure = reason(error);
      }
      await finishDelivery(
        deliveryId,
        failure === null ? { outcome: 'sent', providerMessageId: messageId } : { outcome: 'failed', failureReason: failure },
      );
    }
  } catch (error) {
    // The database refused to record the attempt, or a body could not be built. Nothing to do but say
    // so: the booking or cancellation this hung off has already been committed.
    console.error(`Email (${transport.name}): could not record the delivery:`, error);
  }
}

/** The process-wide email Integration. */
export const email: EmailSeam = { deliver };
