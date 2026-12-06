// The calendar seam: one command surface over a registry of calendar providers.
//
//   await calendar.booked(facts);        // an appointment was booked
//   await calendar.cancelled(id);        // the patient cancelled
//   await calendar.completed(id);        // the visit is done
//   await calendar.dentistDeleted([ids]); // the dentist is about to be deleted
//
// Callers say what happened; the seam decides which enabled provider is asked, and records a
// Provider State row for each attempt. The registry comes from configuration at startup
// (configuredProviders) and is not special-cased to Google: ticket 08 adds an adapter, ticket 09
// adds the time bounds and retry policy, and neither touches the commands.
//
// Two rules the seam keeps:
//   * a provider failure is recorded, never thrown — a calendar problem must not break a booking;
//   * an appointment with no external record is a normal state, not an error. No identity means the
//     provider was never asked, so asking it to remove something would be a lie.
import { calendarEnabled } from '../../calendar.ts';
import { config } from '../../config.ts';
import { baikalCalendarProvider } from './baikal.ts';
import { googleCalendarProvider } from './google.ts';
import type { AppointmentCommand, AppointmentFacts, CalendarProvider } from './provider.ts';
import { recordedIdentity, saveProviderState } from './state.ts';

export interface CalendarSeam {
  /** The providers currently enabled, in the order they are attempted. */
  readonly providers: readonly CalendarProvider[];
  booked(appointment: AppointmentFacts): Promise<void>;
  cancelled(appointmentId: number): Promise<void>;
  completed(appointmentId: number): Promise<void>;
  dentistDeleted(appointmentIds: readonly number[]): Promise<void>;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The identity a provider already has for this appointment: the recorded Provider State first, then
 * the appointment's own identity column (how bookings made before Provider State existed are still
 * removable). Null means "never written to this provider", which is a normal state.
 */
async function existingIdentity(provider: CalendarProvider, appointmentId: number): Promise<string | null> {
  const recorded = await recordedIdentity(appointmentId, provider.name);
  if (recorded) return recorded;
  return (await provider.appointmentIdentity?.read(appointmentId)) ?? null;
}

// Issue the command to one provider: pending first, then created/deleted, or failed with the reason.
async function create(provider: CalendarProvider, appointment: AppointmentFacts): Promise<void> {
  // Whatever identity is already recorded stays: a re-issued create must not forget the object it
  // already made, or a retry would lose the only handle on an event that does exist.
  const known = await recordedIdentity(appointment.appointmentId, provider.name);
  await saveProviderState({
    appointmentId: appointment.appointmentId,
    provider: provider.name,
    state: 'pending',
    externalIdentity: known,
    lastError: null,
  });
  try {
    const identity = await provider.create(appointment);
    await provider.appointmentIdentity?.write(appointment.appointmentId, identity);
    await saveProviderState({
      appointmentId: appointment.appointmentId,
      provider: provider.name,
      state: 'created',
      externalIdentity: identity,
      lastError: null,
    });
  } catch (error) {
    await saveProviderState({
      appointmentId: appointment.appointmentId,
      provider: provider.name,
      state: 'failed',
      externalIdentity: known,
      lastError: reason(error),
    });
  }
}

async function remove(provider: CalendarProvider, appointmentId: number): Promise<void> {
  const identity = await existingIdentity(provider, appointmentId);
  if (!identity) return; // nothing was ever written: a normal state, not an error
  await saveProviderState({
    appointmentId,
    provider: provider.name,
    state: 'pending',
    externalIdentity: identity,
    lastError: null,
  });
  try {
    await provider.remove(identity);
    await saveProviderState({
      appointmentId,
      provider: provider.name,
      state: 'deleted',
      externalIdentity: identity,
      lastError: null,
    });
  } catch (error) {
    // The identity stays recorded, so the command is still due and the next touch retries it.
    await saveProviderState({
      appointmentId,
      provider: provider.name,
      state: 'failed',
      externalIdentity: identity,
      lastError: reason(error),
    });
  }
}

async function apply(provider: CalendarProvider, command: AppointmentCommand): Promise<void> {
  switch (command.kind) {
    case 'booked':
      return create(provider, command.appointment);
    case 'cancelled':
    case 'completed':
      return remove(provider, command.appointmentId);
    case 'dentistDeleted':
      for (const appointmentId of command.appointmentIds) await remove(provider, appointmentId);
  }
}

// One provider's attempt. Anything that escapes the bookkeeping above — including the database
// refusing to record the attempt — is logged and goes no further: the booking already committed.
async function attempt(provider: CalendarProvider, command: AppointmentCommand): Promise<void> {
  try {
    await apply(provider, command);
  } catch (error) {
    console.error(`Calendar (${provider.name}): could not record the attempt:`, error);
  }
}

async function dispatch(providers: readonly CalendarProvider[], command: AppointmentCommand): Promise<void> {
  for (const provider of providers) await attempt(provider, command);
}

/** A command surface over exactly these providers. Pure apart from the Provider State rows it writes. */
export function createCalendarSeam(providers: readonly CalendarProvider[]): CalendarSeam {
  const registry = [...providers];
  return {
    providers: registry,
    booked: (appointment) => dispatch(registry, { kind: 'booked', appointment }),
    cancelled: (appointmentId) => dispatch(registry, { kind: 'cancelled', appointmentId }),
    completed: (appointmentId) => dispatch(registry, { kind: 'completed', appointmentId }),
    dentistDeleted: (appointmentIds) => dispatch(registry, { kind: 'dentistDeleted', appointmentIds }),
  };
}

/**
 * The provider set configuration describes, decided once at startup: a provider is in the registry
 * exactly when its Integration is enabled, so either calendar works on its own and both work
 * together. An empty registry is normal in development.
 */
export function configuredProviders(): CalendarProvider[] {
  const providers: CalendarProvider[] = [];
  if (calendarEnabled) providers.push(googleCalendarProvider());
  if (config.integrations.baikal === 'enabled') providers.push(baikalCalendarProvider());
  return providers;
}

let activeProviders: readonly CalendarProvider[] = configuredProviders();

/**
 * Replaces the process's provider set. The app builds it once from configuration and never calls
 * this; tests use it to inject a fake provider through the seam instead of reaching a real calendar.
 */
export function useCalendarProviders(providers: readonly CalendarProvider[]): void {
  activeProviders = [...providers];
}

/** The process-wide command surface, over the configured providers. */
export const calendar: CalendarSeam = {
  get providers() {
    return activeProviders;
  },
  booked: (appointment) => dispatch(activeProviders, { kind: 'booked', appointment }),
  cancelled: (appointmentId) => dispatch(activeProviders, { kind: 'cancelled', appointmentId }),
  completed: (appointmentId) => dispatch(activeProviders, { kind: 'completed', appointmentId }),
  dentistDeleted: (appointmentIds) => dispatch(activeProviders, { kind: 'dentistDeleted', appointmentIds }),
};
