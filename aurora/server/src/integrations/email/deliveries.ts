// Delivery rows: one per attempt to hand one message to one recipient, written whether the attempt
// succeeded or not. This is the evidence that answers "did this patient get reminded?", which a console
// log never could — and it is not a Notification: the in-app row a user reads lives in `notifications`.
import { and, asc, desc, eq, isNotNull, sql } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { deliveries, type DeliveryOutcome } from '../../db/schema.ts';

export interface DeliveryAttempt {
  appointmentId: number;
  userId: number;
  recipient: string;
  kind: string;
}

/**
 * Opens the record for one attempt, before the message is handed to the provider, so an attempt whose
 * send never returns is still visible as `pending`. Returns the row's id.
 */
export async function startDelivery(attempt: DeliveryAttempt): Promise<number> {
  const [row] = await db
    .insert(deliveries)
    .values({
      appointment_id: attempt.appointmentId,
      user_id: attempt.userId,
      recipient: attempt.recipient,
      kind: attempt.kind,
      outcome: 'pending',
    })
    .returning({ delivery_id: deliveries.delivery_id });
  return row.delivery_id;
}

/** Closes that same row with what the provider did: its message id, or the reason it refused. */
export async function finishDelivery(
  deliveryId: number,
  result: { outcome: Extract<DeliveryOutcome, 'sent' | 'failed'>; providerMessageId?: string | null; failureReason?: string | null },
): Promise<void> {
  await db
    .update(deliveries)
    .set({
      outcome: result.outcome,
      provider_message_id: result.providerMessageId ?? null,
      failure_reason: result.failureReason ?? null,
      updated_at: sql`now()`,
    })
    .where(eq(deliveries.delivery_id, deliveryId));
}

/** One recipient whose most recent attempt did not reach the provider. */
export interface FailedDeliveryAttempt {
  readonly userId: number;
  readonly recipient: string;
}

/**
 * The recipients whose *latest* attempt of this kind for this appointment failed, in a stable order.
 *
 * "Latest" is what makes a retry safe to run on every lifecycle touch: a kind that was already
 * delivered — by a retry, or by the first attempt — is not owed again, and a Delivery that a later
 * attempt superseded is not resurrected. The address is the one the failed attempt was handed to, so a
 * retry reaches the same inbox rather than whatever the account says today.
 */
export async function failedDeliveries(appointmentId: number, kind: string): Promise<FailedDeliveryAttempt[]> {
  const rows = await db
    .selectDistinctOn([deliveries.user_id], {
      userId: deliveries.user_id,
      recipient: deliveries.recipient,
      outcome: deliveries.outcome,
    })
    .from(deliveries)
    .where(
      and(
        eq(deliveries.appointment_id, appointmentId),
        eq(deliveries.kind, kind),
        // A Delivery whose account was deleted keeps the record but names nobody to reach.
        isNotNull(deliveries.user_id),
      ),
    )
    .orderBy(deliveries.user_id, desc(deliveries.delivery_id));

  const failed: FailedDeliveryAttempt[] = [];
  for (const row of rows) {
    if (row.outcome !== 'failed' || row.userId === null) continue;
    failed.push({ userId: row.userId, recipient: row.recipient });
  }
  return failed;
}

/**
 * Every Delivery recorded for one appointment, in the order they were attempted: the evidence that
 * answers "was this patient emailed, and did it succeed?". No rows means nothing was attempted.
 */
export async function findDeliveries(appointmentId: number) {
  return db
    .select({
      delivery_id: deliveries.delivery_id,
      user_id: deliveries.user_id,
      recipient: deliveries.recipient,
      kind: deliveries.kind,
      provider_message_id: deliveries.provider_message_id,
      outcome: deliveries.outcome,
      failure_reason: deliveries.failure_reason,
      created_at: deliveries.created_at,
      updated_at: deliveries.updated_at,
    })
    .from(deliveries)
    .where(eq(deliveries.appointment_id, appointmentId))
    .orderBy(asc(deliveries.delivery_id));
}
