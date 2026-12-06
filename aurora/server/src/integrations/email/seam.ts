// The email seam: one command over the email Integration, and the one retry it owes.
//
//   await email.deliver({ kind, facts, recipientIds });
//   await email.retryFailedConfirmation(facts);   // the lifecycle hook: a confirmation that failed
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
//
// The retry is targeted by construction rather than by the caller's good behaviour: it reads the
// recorded attempts and re-asks only the recipients whose latest attempt of that one kind for that one
// appointment failed. Every attempt — first or retried — is a new Delivery row, because a Delivery is
// one attempt: the old row keeps the reason it failed, and the newest row is the answer to "did this
// patient get it in the end?" (health.ts reads exactly that).
import { asc, inArray } from 'drizzle-orm';
import { config } from '../../config.ts';
import { db } from '../../db/index.ts';
import { users } from '../../db/schema.ts';
import type { EmailableKind } from './allowlist.ts';
import { buildEmail, type EmailBody, type EmailFacts } from './bodies.ts';
import { failedDeliveries, finishDelivery, startDelivery } from './deliveries.ts';
import { resendTransport } from './resend.ts';
import type { EmailTransport } from './transport.ts';

/**
 * How long one `deliver` — or one retry — may spend handing messages to the provider, across every
 * recipient of that call.
 *
 * It is the email half of a request's external work, and it matches the calendar fan-out's budget
 * (EXTERNAL_WORK_BUDGET_MS, integrations/calendar/seam.ts): the two halves run together, so a booking
 * or a cancellation waits for the slower one instead of their sum, and neither one may be the unbounded
 * one. One send is bounded tighter than this (SEND_TIMEOUT_MS, resend.ts), so the budget only comes into
 * play when one event is addressed to several people.
 */
export const EMAIL_WORK_BUDGET_MS = 3_000;

export interface EmailDeliveryRequest {
  kind: EmailableKind;
  facts: EmailFacts;
  /** The users who should receive this message. Their addresses come from their accounts. */
  recipientIds: readonly number[];
}

export interface EmailSeam {
  deliver(request: EmailDeliveryRequest): Promise<void>;
  /**
   * Re-attempt the booking confirmations that failed for this appointment. Called on the lifecycle
   * change that keeps the appointment going ahead, beside the calendar retry, and just as narrow.
   */
  retryFailedConfirmation(facts: EmailFacts): Promise<void>;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Resolves true when the work settles inside the bound, false when the bound is reached first.
 *
 * Both of the work's settlements are observed even when the bound answers first: `Promise.race`
 * subscribes to the promise it is given, so a rejection that arrives after the budget is consumed here
 * and cannot reach the process as an unhandled rejection. A rejection that arrives *inside* the budget
 * still surfaces from this function, so the caller's catch reports it. Do not "simplify" the `.then`
 * into `work.then(() => true, () => true)`: that would swallow the in-budget failure and lose the
 * diagnostic that catch exists to write.
 */
async function settlesWithin(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    timer.unref(); // a bound that is never reached must not keep the process alive
  });
  try {
    return await Promise.race([work.then(() => true), bound]);
  } finally {
    clearTimeout(timer);
  }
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

/**
 * The transport the seam would hand a message to, or null when the Integration is off.
 *
 * The test console's probe sends through this rather than building its own from configuration, so a
 * probe exercises the transport an appointment's email would — including the fake a test injects.
 * Nothing else outside this module needs it.
 */
export function activeEmailTransport(): EmailTransport | null {
  return activeTransport;
}

/** One recipient of one call: the account the attempt is charged to, and the address it is sent to. */
interface DeliveryTarget {
  readonly userId: number;
  readonly recipient: string;
}

/** The addresses of these users, in a stable order. A user that no longer exists is simply absent. */
async function recipientEmails(ids: readonly number[]): Promise<DeliveryTarget[]> {
  const unique = [...new Set(ids)].filter(Boolean);
  if (unique.length === 0) return [];
  const rows = await db
    .select({ user_id: users.user_id, email: users.email })
    .from(users)
    .where(inArray(users.user_id, unique))
    .orderBy(asc(users.user_id));
  return rows.map((row) => ({ userId: row.user_id, recipient: row.email }));
}

/**
 * One attempt: the row is opened before the message is handed over, and closed with what the provider
 * did. The provider's answer decides the outcome; closing the row is not part of the attempt, so a
 * database problem here is not mistaken for a refused message.
 */
async function attemptDelivery(
  transport: EmailTransport,
  attempt: { appointmentId: number; kind: string; userId: number; recipient: string },
  body: EmailBody,
): Promise<void> {
  const deliveryId = await startDelivery({
    appointmentId: attempt.appointmentId,
    userId: attempt.userId,
    recipient: attempt.recipient,
    kind: attempt.kind,
  });

  let messageId: string | null = null;
  let failure: string | null = null;
  try {
    messageId = (await transport.send({ to: attempt.recipient, ...body })).messageId;
  } catch (error) {
    failure = reason(error);
  }
  await finishDelivery(
    deliveryId,
    failure === null ? { outcome: 'sent', providerMessageId: messageId } : { outcome: 'failed', failureReason: failure },
  );
}

/** One call the seam makes: what it states, to whom, and what the log lines call it. */
interface EmailWork {
  readonly kind: EmailableKind;
  readonly facts: EmailFacts;
  /**
   * The recipients to address, read inside the budget so nothing one call does outlives the bound.
   * An empty answer means nothing is owed and nothing is attempted.
   */
  readonly recipients: () => Promise<readonly DeliveryTarget[]>;
  /** How the warn and error lines name this call: "the delivery", "the retry". */
  readonly what: string;
}

/**
 * The one shape every call to the seam has, so a third caller cannot copy it again: build the body,
 * hand one message per recipient to the transport inside one budget, say so when the budget outlasted
 * them, and never throw — whatever goes wrong is logged, and the caller's operation has already
 * committed.
 */
async function attemptAll(transport: EmailTransport, work: EmailWork): Promise<void> {
  try {
    const body = buildEmail(work.kind, work.facts);
    // Every attempt of this call, inside one budget: the caller waits for the budget at most, whatever
    // the provider does. An attempt the budget outlasts is not lost — its Delivery row is already
    // written, and the transport's own bound ends it.
    const finished = await settlesWithin(
      (async () => {
        for (const person of await work.recipients()) {
          await attemptDelivery(
            transport,
            {
              appointmentId: work.facts.appointmentId,
              kind: work.kind,
              userId: person.userId,
              recipient: person.recipient,
            },
            body,
          );
        }
      })(),
      EMAIL_WORK_BUDGET_MS,
    );
    if (!finished) {
      console.warn(
        `Email (${transport.name}): ${work.what} did not answer within ${EMAIL_WORK_BUDGET_MS}ms; ` +
          'the attempt is recorded and nothing waits for it.',
      );
    }
  } catch (error) {
    // The database refused to record the attempt, or a body could not be built. Nothing to do but say
    // so: the booking or cancellation this hung off has already been committed.
    console.error(`Email (${transport.name}): could not record ${work.what}:`, error);
  }
}

/**
 * Hands one message per recipient to the provider and records one Delivery per attempt. Never throws:
 * whatever goes wrong is logged, and the caller's operation has already committed.
 */
export async function deliver(request: EmailDeliveryRequest): Promise<void> {
  const transport = activeTransport;
  if (!transport) return; // Integration disabled: no attempt, so no Delivery record
  await attemptAll(transport, {
    kind: request.kind,
    facts: request.facts,
    what: 'the delivery',
    recipients: () => recipientEmails(request.recipientIds),
  });
}

/**
 * Re-attempts the booking confirmations that failed for one appointment — the retry a transient
 * provider refusal is owed, and only that.
 *
 * A booking that could not reach the provider is not the end of the story: the appointment is still
 * going ahead, and the patient was never told. The lifecycle change that keeps it going ahead is the
 * next moment the confirmation is still owed, so that hook re-asks — exactly the hook that re-issues a
 * calendar create that is still due.
 *
 * Only `booking-confirmation` is retried, on purpose. A reminder is claimed at most once by design (a
 * duplicate reminder is something the patient sees, while a missed one is not), and a cancellation is
 * the end of the appointment rather than a moment it can still owe something. Both keep the failed
 * Delivery row as their record.
 *
 * Each re-attempt is a new Delivery row, the old one keeps its reason, the whole thing runs inside the
 * same budget as the first attempt, and nothing here throws: the status change has already committed.
 */
export async function retryFailedConfirmation(facts: EmailFacts): Promise<void> {
  const transport = activeTransport;
  if (!transport) return;
  await attemptAll(transport, {
    kind: 'booking-confirmation',
    facts,
    what: 'the retry',
    // Nothing failed (already delivered) or nothing was ever attempted (the Integration was off):
    // both mean no confirmation is owed, and no recipients is the opposite of a blanket resend.
    recipients: () => failedDeliveries(facts.appointmentId, 'booking-confirmation'),
  });
}

/** The process-wide email Integration. */
export const email: EmailSeam = { deliver, retryFailedConfirmation };
