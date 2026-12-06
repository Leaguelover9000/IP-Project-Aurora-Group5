// Provider State rows: one per (appointment, provider), written by the seam and read by the
// admin-facing route. The row is the evidence that answers "did this calendar get the appointment?",
// which the console log never could.
import { and, asc, eq, sql } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { providerStates, type ProviderState } from '../../db/schema.ts';

export interface ProviderStateEntry {
  appointmentId: number;
  provider: string;
  state: ProviderState;
  externalIdentity: string | null;
  lastError: string | null;
}

/**
 * Writes the row for one (appointment, provider), updating it if it already exists. The pair is
 * unique, so a retry moves the same row rather than piling up attempts.
 */
export async function saveProviderState(entry: ProviderStateEntry): Promise<void> {
  await db
    .insert(providerStates)
    .values({
      appointment_id: entry.appointmentId,
      provider: entry.provider,
      state: entry.state,
      external_identity: entry.externalIdentity,
      last_error: entry.lastError,
    })
    .onConflictDoUpdate({
      target: [providerStates.appointment_id, providerStates.provider],
      set: {
        state: entry.state,
        external_identity: entry.externalIdentity,
        last_error: entry.lastError,
        updated_at: sql`now()`,
      },
    });
}

/** One provider's whole record for one appointment: what the seam's guards and the admin view read. */
export interface RecordedProviderState {
  readonly state: ProviderState;
  readonly externalIdentity: string | null;
  readonly lastError: string | null;
}

/**
 * The recorded row for one (appointment, provider), or null when the provider was never asked. The
 * state matters as much as the identity: `deleted` is a terminal answer (a second removal must not
 * reach the provider) and `failed` is a command that is still due.
 */
export async function recordedProviderState(
  appointmentId: number,
  provider: string,
): Promise<RecordedProviderState | null> {
  const [row] = await db
    .select({
      state: providerStates.state,
      external_identity: providerStates.external_identity,
      last_error: providerStates.last_error,
    })
    .from(providerStates)
    .where(and(eq(providerStates.appointment_id, appointmentId), eq(providerStates.provider, provider)));
  if (!row) return null;
  return { state: row.state, externalIdentity: row.external_identity, lastError: row.last_error };
}

/** The identity this provider already has for the appointment, or null when it was never recorded. */
export async function recordedIdentity(appointmentId: number, provider: string): Promise<string | null> {
  const recorded = await recordedProviderState(appointmentId, provider);
  return recorded?.externalIdentity ?? null;
}

/** Every Provider State recorded for one appointment, in provider order. No rows is a normal answer. */
export async function findProviderStates(appointmentId: number) {
  return db
    .select({
      provider: providerStates.provider,
      state: providerStates.state,
      external_identity: providerStates.external_identity,
      last_error: providerStates.last_error,
      updated_at: providerStates.updated_at,
    })
    .from(providerStates)
    .where(eq(providerStates.appointment_id, appointmentId))
    .orderBy(asc(providerStates.provider));
}
