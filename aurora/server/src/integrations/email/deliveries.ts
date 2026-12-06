// Delivery rows: one per attempt to hand one message to one recipient, written whether the attempt
// succeeded or not. This is the evidence that answers "did this patient get reminded?", which a console
// log never could — and it is not a Notification: the in-app row a user reads lives in `notifications`.
import { eq, sql } from 'drizzle-orm';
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
