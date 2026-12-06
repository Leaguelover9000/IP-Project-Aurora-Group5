// The calendar seam: one command surface over a registry of calendar providers.
//
//   await calendar.booked(facts);        // an appointment was booked
//   await calendar.cancelled(id);        // the patient cancelled
//   await calendar.completed(id);        // the visit is done
//   await calendar.dentistDeleted([ids]); // the dentist is about to be deleted
//   await calendar.retryDueCreates(facts); // it changed and is still going ahead: re-issue what is due
//
// Callers say what happened; the seam decides which enabled provider is asked, and records a
// Provider State row for each attempt. The registry comes from configuration at startup
// (configuredProviders) and is not special-cased to Google: ticket 08 adds an adapter, ticket 09
// adds the time bounds and retry policy, and neither touches the commands.
//
// The fan-out has three rules, and they exist because the database transaction has already
// committed by the time any of this runs:
//
//   * a provider failure is recorded, never thrown — a calendar problem must not break a booking,
//   * every attempt is bounded, and the whole fan-out is bounded, so a provider that accepts the
//     connection and then says nothing cannot hold a booking response open (see the two constants
//     below). A provider the budget never reached is recorded as `pending`: due, not attempted,
//     and not falsely `failed`,
//   * an appointment with no external record is a normal state, not an error. No identity means the
//     provider was never asked, so asking it to remove something would be a lie.
//
// Two guards keep a retry honest rather than merely repeating a lost command. A create is re-issued
// only while the appointment is still going ahead (its status is read at retry time, so a cancelled
// or completed appointment never gets an event written for it), and a removal whose recorded state
// is already `deleted` is a no-op: the state table says `deleted` is never left, and a provider that
// answers 410 to a second delete must not be able to flip a settled row to `failed`.
import { eq } from 'drizzle-orm';
import { calendarEnabled } from '../../calendar.ts';
import { config } from '../../config.ts';
import { db } from '../../db/index.ts';
import { appointments, type AppointmentStatus, type ProviderState } from '../../db/schema.ts';
import { baikalCalendarProvider } from './baikal.ts';
import { googleCalendarProvider } from './google.ts';
import type { AppointmentCommand, AppointmentFacts, CalendarProvider } from './provider.ts';
import { recordedProviderState, saveProviderState } from './state.ts';

export interface CalendarSeam {
  /** The providers currently enabled, in the order they are attempted. */
  readonly providers: readonly CalendarProvider[];
  booked(appointment: AppointmentFacts): Promise<void>;
  cancelled(appointmentId: number): Promise<void>;
  completed(appointmentId: number): Promise<void>;
  dentistDeleted(appointmentIds: readonly number[]): Promise<void>;
  /**
   * The appointment changed and is still going ahead: re-issue the create, but only to the providers
   * whose recorded command is still due, so a calendar that was down at booking time heals here and
   * a calendar that already has the event is not asked twice.
   */
  retryDueCreates(appointment: AppointmentFacts): Promise<void>;
}

/**
 * How long one provider's attempt may take before the seam stops waiting for it.
 *
 * A healthy Google insert or CalDAV write answers in hundreds of milliseconds, so this is generous;
 * it is also tighter than the CalDAV transport's own 8s abort (caldav.ts, CALDAV_TIMEOUT_MS), so the
 * seam is always the bound a request actually feels. A provider that runs past it keeps its own
 * abort and is abandoned here: the command is recorded `failed` and stays due for the next touch.
 */
export const PROVIDER_ATTEMPT_TIMEOUT_MS = 2_000;

/**
 * How long one command may spend on external work in total, across every provider.
 *
 * Two providers that each hang cost the second only what the first left over, so the time a request
 * spends on calendars cannot grow with the number of providers — and cannot be unbounded. It is also
 * below the process's 10s shutdown drain (index.ts, DRAIN_TIMEOUT_MS), so a redeploy never cuts an
 * external fan-out in half.
 */
export const EXTERNAL_WORK_BUDGET_MS = 3_000;

/** The bounds one fan-out runs under. Tests shorten them; the process uses the two constants above. */
export interface FanOutBounds {
  /** How long one provider's attempt may take. Default: PROVIDER_ATTEMPT_TIMEOUT_MS. */
  readonly attemptTimeoutMs?: number;
  /** How long the whole fan-out may spend on external work. Default: EXTERNAL_WORK_BUDGET_MS. */
  readonly budgetMs?: number;
}

interface ResolvedBounds {
  readonly attemptTimeoutMs: number;
  readonly budgetMs: number;
}

/**
 * The statuses in which a create is still the right command. `Cancelled` means the event must not
 * exist; `In Progress` and `Done` are the completion path, whose command is a removal. Any other
 * status means the appointment is still going ahead and the calendar should show it.
 */
const CREATE_DUE_STATUSES: readonly AppointmentStatus[] = ['Pending', 'Confirmed', 'Checked In'];

/**
 * The Provider States in which a create is still due: the last attempt failed, or the budget never
 * reached the provider. `created` already has the external object and a retry would duplicate it;
 * `deleted` is terminal. No row at all is not due either — that provider was never part of this
 * appointment's fan-out, and a lifecycle change is not a backfill.
 */
function createIsStillDue(state: ProviderState): boolean {
  return state === 'failed' || state === 'pending';
}

/**
 * An attempt the seam is still waiting for. Once the bound passes, the seam settles the row itself
 * and sets `abandoned`, so a late answer cannot reseat a state a later command may already have
 * moved — the row stays the record of what the operator was told.
 */
interface Attempt {
  abandoned: boolean;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The reason a row carries when the seam stopped waiting. It names the bound: a timeout and a refusal are different problems. */
function boundReason(ms: number): string {
  return `the provider did not answer within ${ms}ms`;
}

function budgetReason(ms: number): string {
  return `not attempted: the request's ${ms}ms budget for external work was already spent`;
}

/**
 * Resolves true when the work settles inside the bound, false when the bound is reached first.
 *
 * Both of the work's settlements are observed even when the bound answers first: `Promise.race`
 * subscribes to the promise it is given, so a rejection that arrives after the budget is consumed here
 * and cannot reach the process as an unhandled rejection. A rejection that arrives *inside* the budget
 * still surfaces from this function, so the caller's catch reports it. Do not "simplify" the `.then`
 * into `work.then(() => true, () => true)`: that would swallow the in-budget failure and lose the
 * diagnostic `record` exists to write.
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

/** Whether the appointment still exists and is in a state that wants an event. Read at attempt time. */
async function createIsDue(appointmentId: number): Promise<boolean> {
  const [row] = await db
    .select({ status: appointments.status })
    .from(appointments)
    .where(eq(appointments.appointment_id, appointmentId));
  return row !== undefined && CREATE_DUE_STATUSES.includes(row.status);
}

/** The appointments one command is about, in the order the command named them. */
function appointmentIdsOf(command: AppointmentCommand): readonly number[] {
  switch (command.kind) {
    case 'booked':
      return [command.appointment.appointmentId];
    case 'cancelled':
    case 'completed':
      return [command.appointmentId];
    case 'dentistDeleted':
      return command.appointmentIds;
  }
}

// Issue a create to one provider: pending first, then created, or failed with the reason.
async function create(provider: CalendarProvider, appointment: AppointmentFacts, attempt: Attempt): Promise<void> {
  // Whatever identity is already recorded stays: a re-issued create must not forget the object it
  // already made, or a retry would lose the only handle on an event that does exist.
  const known = await recordedProviderState(appointment.appointmentId, provider.name);
  if (attempt.abandoned) return;

  // `deleted` is never left — a deleted appointment does not come back onto the calendar.
  if (known?.state === 'deleted') return;

  if (!(await createIsDue(appointment.appointmentId))) {
    if (attempt.abandoned || known === null) return; // never asked and nothing due: no row, no call
    if (known.externalIdentity !== null) {
      // An object was created before the appointment stopped going ahead, so `deleted` is not yet
      // true: the event is still on the calendar. Recording it here would strand the object, because
      // `deleted` is never left and the removal short-circuits on it — so the removal is the command
      // now, with the identity that is already recorded, inside this same attempt and its bound. It
      // records `deleted` only when the provider confirms, and `failed` with its reason when it
      // refuses, which keeps the row due for the next removal.
      await remove(provider, appointment.appointmentId, attempt);
      return;
    }
    // Nothing was ever written to this calendar and nothing is wanted, which is exactly what
    // `deleted` means; recording it keeps a stale failure from reporting a broken calendar that
    // simply has nothing left to do.
    await saveProviderState({
      appointmentId: appointment.appointmentId,
      provider: provider.name,
      state: 'deleted',
      externalIdentity: null,
      lastError: null,
    });
    return;
  }

  await saveProviderState({
    appointmentId: appointment.appointmentId,
    provider: provider.name,
    state: 'pending',
    externalIdentity: known?.externalIdentity ?? null,
    lastError: null,
  });
  try {
    const identity = await provider.create(appointment);
    if (attempt.abandoned) return; // the bound already settled this row; a late answer must not reseat it
    await provider.appointmentIdentity?.write(appointment.appointmentId, identity);
    await saveProviderState({
      appointmentId: appointment.appointmentId,
      provider: provider.name,
      state: 'created',
      externalIdentity: identity,
      lastError: null,
    });
  } catch (error) {
    if (attempt.abandoned) return;
    await saveProviderState({
      appointmentId: appointment.appointmentId,
      provider: provider.name,
      state: 'failed',
      externalIdentity: known?.externalIdentity ?? null,
      lastError: reason(error),
    });
  }
}

async function remove(provider: CalendarProvider, appointmentId: number, attempt: Attempt): Promise<void> {
  const known = await recordedProviderState(appointmentId, provider.name);
  if (attempt.abandoned) return;

  // Already gone: a second removal is a no-op, never another provider call. Without this guard the
  // ordinary In Progress -> Done progression asks a provider to delete what it has already deleted,
  // and a 410 would turn a settled `deleted` row into a `failed` one that the health endpoint
  // reports — a lie about a calendar that is doing exactly what it was told.
  if (known?.state === 'deleted') return;

  // The recorded identity first, then the appointment's own column: how bookings made before
  // Provider State existed are still removable. Null means "never written to this provider".
  const identity = known?.externalIdentity ?? (await provider.appointmentIdentity?.read(appointmentId)) ?? null;
  if (attempt.abandoned) return;

  if (!identity) {
    if (known?.state === 'failed') {
      // A failed attempt that recorded no identity never produced an object, so there is nothing to
      // remove and nothing left to retry: settle the row where the state table allows.
      await saveProviderState({
        appointmentId,
        provider: provider.name,
        state: 'deleted',
        externalIdentity: null,
        lastError: null,
      });
      return;
    }
    return; // nothing was ever written: a normal state, not an error
  }

  await saveProviderState({
    appointmentId,
    provider: provider.name,
    state: 'pending',
    externalIdentity: identity,
    lastError: null,
  });
  try {
    await provider.remove(identity);
    if (attempt.abandoned) return;
    await saveProviderState({
      appointmentId,
      provider: provider.name,
      state: 'deleted',
      externalIdentity: identity,
      lastError: null,
    });
  } catch (error) {
    // The identity stays recorded, so the command is still due and the next touch retries it.
    if (attempt.abandoned) return;
    await saveProviderState({
      appointmentId,
      provider: provider.name,
      state: 'failed',
      externalIdentity: identity,
      lastError: reason(error),
    });
  }
}

async function apply(provider: CalendarProvider, command: AppointmentCommand, attempt: Attempt): Promise<void> {
  switch (command.kind) {
    case 'booked':
      return create(provider, command.appointment, attempt);
    case 'cancelled':
    case 'completed':
      return remove(provider, command.appointmentId, attempt);
    case 'dentistDeleted':
      for (const appointmentId of command.appointmentIds) {
        if (attempt.abandoned) return;
        await remove(provider, appointmentId, attempt);
      }
  }
}

/**
 * The command itself, with its bookkeeping. Anything that escapes it — including the database
 * refusing to record the attempt — is logged and goes no further: the booking already committed.
 */
async function record(provider: CalendarProvider, command: AppointmentCommand, attempt: Attempt): Promise<void> {
  try {
    await apply(provider, command, attempt);
  } catch (error) {
    console.error(`Calendar (${provider.name}): could not record the attempt:`, error);
  }
}

/**
 * Settles the row for a command the seam did not finish, so the record is never left ambiguous.
 * `failed` is an attempt that ran out of time; `pending` is a command the budget never reached — due
 * and untouched. Both keep whatever identity was already recorded, and neither touches a row that
 * already says `deleted`, because that state is never left.
 */
async function settle(
  provider: CalendarProvider,
  command: AppointmentCommand,
  state: 'failed' | 'pending',
  lastError: string,
): Promise<void> {
  try {
    for (const appointmentId of appointmentIdsOf(command)) {
      const known = await recordedProviderState(appointmentId, provider.name);
      if (known?.state === 'deleted') continue;
      await saveProviderState({
        appointmentId,
        provider: provider.name,
        state,
        externalIdentity: known?.externalIdentity ?? null,
        lastError,
      });
    }
  } catch (error) {
    console.error(`Calendar (${provider.name}): could not record the unfinished attempt:`, error);
  }
}

/**
 * One provider's attempt, bounded. This is the only place the seam waits on a provider: when the
 * bound passes, the attempt is abandoned and its row is settled as `failed` here — rather than left
 * `pending` forever, which would say "still trying" about a provider that is not going to answer.
 */
async function attempt(
  provider: CalendarProvider,
  command: AppointmentCommand,
  boundMs: number,
): Promise<void> {
  const attempt: Attempt = { abandoned: false };
  if (await settlesWithin(record(provider, command, attempt), boundMs)) return;

  attempt.abandoned = true;
  console.warn(`Calendar (${provider.name}): ${boundReason(boundMs)}; recorded as failed and left due.`);
  await settle(provider, command, 'failed', boundReason(boundMs));
}

/**
 * Fan out one command. Providers are attempted in registry order, each inside its own bound, and
 * the whole fan-out inside one budget: a provider that hangs costs the ones after it only what is
 * left of the budget, and a provider the budget never reached is recorded as due instead of being
 * skipped silently or blamed for a failure it never got the chance to have.
 */
async function dispatch(
  providers: readonly CalendarProvider[],
  command: AppointmentCommand,
  bounds: ResolvedBounds,
): Promise<void> {
  const deadline = Date.now() + bounds.budgetMs;
  for (const provider of providers) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      console.warn(`Calendar (${provider.name}): ${budgetReason(bounds.budgetMs)}`);
      await settle(provider, command, 'pending', budgetReason(bounds.budgetMs));
      continue;
    }
    await attempt(provider, command, Math.min(bounds.attemptTimeoutMs, remaining));
  }
}

/**
 * The retry a lifecycle change owes the calendars a booking could not reach: the create re-issued to
 * the providers whose recorded command is still due, and to nobody else.
 *
 * It is deliberately not a second `booked()` over the whole registry. That would duplicate the event
 * of every provider that did succeed, and a `deleted` row — which a failed booking with no identity
 * is settled to by the first removal — must never be left. The only difference from a booking is the
 * provider filter; the command, the status guard read at attempt time (`create`) and the bounds are
 * the same ones, so a retry cannot grow the request's budget or write an event for an appointment
 * that has since been cancelled or completed. Nothing here throws: the appointment has already moved
 * on, and a calendar problem may not show up as a failed status change.
 */
async function retryDueCreates(
  providers: readonly CalendarProvider[],
  appointment: AppointmentFacts,
  bounds: ResolvedBounds,
): Promise<void> {
  try {
    const due: CalendarProvider[] = [];
    for (const provider of providers) {
      const known = await recordedProviderState(appointment.appointmentId, provider.name);
      if (known !== null && createIsStillDue(known.state)) due.push(provider);
    }
    if (due.length === 0) return; // every enabled calendar is already in step: no provider is called
    await dispatch(due, { kind: 'booked', appointment }, bounds);
  } catch (error) {
    console.error('Calendar: could not re-issue the creates that were still due:', error);
  }
}

function resolveBounds(bounds: FanOutBounds = {}): ResolvedBounds {
  return {
    attemptTimeoutMs: bounds.attemptTimeoutMs ?? PROVIDER_ATTEMPT_TIMEOUT_MS,
    budgetMs: bounds.budgetMs ?? EXTERNAL_WORK_BUDGET_MS,
  };
}

/**
 * A command surface over exactly these providers. Pure apart from the Provider State rows it writes.
 * The bounds are for tests that cannot afford the process's real ones; production uses the defaults.
 *
 * The providers are given as a set, or as a getter that is read at every command. The process-wide
 * seam uses the getter, because the registry it fans out over is decided from configuration at startup
 * and can be replaced afterwards (useCalendarProviders); either way each command is defined here once.
 */
export function createCalendarSeam(
  source: readonly CalendarProvider[] | (() => readonly CalendarProvider[]),
  bounds?: FanOutBounds,
): CalendarSeam {
  let registry: () => readonly CalendarProvider[];
  if (typeof source === 'function') {
    registry = source;
  } else {
    const fixed = [...source];
    registry = () => fixed;
  }
  const resolved = resolveBounds(bounds);
  return {
    get providers() {
      return registry();
    },
    booked: (appointment) => dispatch(registry(), { kind: 'booked', appointment }, resolved),
    cancelled: (appointmentId) => dispatch(registry(), { kind: 'cancelled', appointmentId }, resolved),
    completed: (appointmentId) => dispatch(registry(), { kind: 'completed', appointmentId }, resolved),
    dentistDeleted: (appointmentIds) => dispatch(registry(), { kind: 'dentistDeleted', appointmentIds }, resolved),
    retryDueCreates: (appointment) => retryDueCreates(registry(), appointment, resolved),
  };
}

/**
 * The provider set configuration describes, decided once at startup: a provider is in the registry
 * exactly when its Integration is enabled, so either calendar works on its own and both work
 * together. An empty registry is normal in development; in production configuration has already
 * refused to start without a calendar.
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

/**
 * The process-wide command surface, over the configured providers, at the process's bounds. It reads the
 * active set at every command (the getter above), so replacing it cannot leave a second copy of the
 * commands behind to drift from these.
 */
export const calendar: CalendarSeam = createCalendarSeam(() => activeProviders);
