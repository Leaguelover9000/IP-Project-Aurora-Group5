// The admin test console: fire one Integration's adapter once, and report what it did.
//
// The question this answers is "are my credentials right?", which used to be answerable only by
// booking a real appointment and watching a calendar — a wrong service-account key, an unshared
// calendar, a mistyped password or a bad API key all surfaced as a failed Provider State on somebody's
// appointment, or as an email a patient never got. So a probe calls the adapters *directly*: no command
// seam, no retry interaction, and — the property this file exists to keep — no Provider State row and no
// Delivery row. It records itself in `probe_objects`, which is also the record the health report reads as
// the newest attempt at that Integration: a probe cannot invent a booking or a message, and a probe that
// succeeds or fails does say whether the Integration is reachable right now.
//
// A probe has a lifecycle, because the point is to go and look at the result in the real system:
//
//   POST   /probes      creates the object and records it, with 60 seconds to live
//   GET    /probes      runs the expiry sweep, then lists the probes of the last 15 minutes
//   DELETE /probes/:id  deletes the object now, for an admin who does not want to wait
//
// Deletion has two independent mechanisms, on purpose. The 60-second `setTimeout` is convenience; the
// sweep at the start of every request in this module is the guarantee, and it is the one that still
// works after a redeploy, when every timer this process set has gone. `expires_at` is the source of
// truth; the timer only makes it prompt. The sweep is exported so a test can drive it without waiting
// a minute.
//
// A failed probe is a successful diagnostic: the provider's reason comes back in a 200 body, verbatim,
// because "Google refused the write" is the answer the operator came for. Only the database can make
// one of these routes fail with a 5xx.
import { Router } from 'express';
import { and, asc, desc, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import { config, type IntegrationName } from '../config.ts';
import { insertProbeEvent, removeCalendarEvent, type ProbeEvent } from '../calendar.ts';
import { db } from '../db/index.ts';
import { probeObjects, type ProbeOutcome } from '../db/schema.ts';
import { baikalProbeWriter, decodeIdentity } from '../integrations/calendar/baikal.ts';
import { buildProbeEvent } from '../integrations/calendar/ics.ts';
import { activeEmailTransport } from '../integrations/email/seam.ts';
import { auth, me, role } from '../middleware/auth.ts';
import { httpError, isEmail, toClock, toId, wallClock } from '../utils.ts';

const router = Router();

/** The three Integrations a probe can be fired at, as the API names them. */
export const PROBE_KINDS = ['google', 'baikal', 'resend'] as const;
export type ProbeKind = (typeof PROBE_KINDS)[number];

/** The configuration block each probe kind needs enabled. The name is also what a 409 names. */
const PROBE_BLOCK: Record<ProbeKind, IntegrationName> = {
  google: 'googleCalendar',
  baikal: 'baikal',
  resend: 'email',
};

/** How each Integration is called in a message an operator reads. */
const PROBE_PROVIDER: Record<ProbeKind, string> = {
  google: 'Google Calendar',
  baikal: 'Baikal',
  resend: 'Resend',
};

function providerName(integration: string): string {
  return PROBE_PROVIDER[integration as ProbeKind] ?? 'The provider';
}

/**
 * How long a probe's object is kept. Long enough for an operator to open Google Calendar or the CalDAV
 * server and see it, short enough that forgetting about it costs nothing.
 */
export const PROBE_TTL_MS = 60_000;

/**
 * How long one provider call may take. A probe is a diagnostic, not a booking: an operator watching
 * the page wants an answer, so it is bounded tighter than any adapter's own bound.
 */
export const PROBE_TIMEOUT_MS = 2_000;

/** How far back the console lists probes: an hour of clicking is not a list anybody reads. */
export const PROBE_LIST_WINDOW_MS = 15 * 60_000;

/** The event a Google probe leaves behind: the sentence an operator reads in the real calendar. */
const PROBE_SUMMARY = 'Aurora probe — safe to delete';

/** A probe slot lasts this long. Short, because nobody needs to read the event's time. */
const PROBE_SLOT_MINUTES = 15;

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs one provider call inside the probe's bound, and returns its value or throws its reason.
 *
 * The work's own rejection is observed even when the bound answers first (`Promise.race` subscribes to
 * it), so an adapter that refuses after the bound cannot surface later as an unhandled rejection. The
 * timer is unref'd: a bound that is never reached must not keep the process alive.
 */
async function bounded<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const settled = work.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${PROBE_TIMEOUT_MS}ms.`)), PROBE_TIMEOUT_MS);
    timer.unref();
  });
  try {
    const outcome = await Promise.race([settled, late]);
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  } finally {
    clearTimeout(timer);
  }
}

/** The Google calls a probe makes. Exists so a test can drive this route without a socket. */
export interface GoogleProbeEvents {
  insert(event: ProbeEvent): Promise<string>;
  remove(eventId: string): Promise<void>;
}

const REAL_GOOGLE_EVENTS: GoogleProbeEvents = { insert: insertProbeEvent, remove: removeCalendarEvent };
let googleEvents: GoogleProbeEvents = REAL_GOOGLE_EVENTS;

/**
 * Replaces the process's Google Calendar calls. The app builds them from configuration and never calls
 * this; tests inject a fake instead of reaching a real calendar. Null restores the real calls.
 */
export function useGoogleProbeEvents(events: GoogleProbeEvents | null): void {
  googleEvents = events ?? REAL_GOOGLE_EVENTS;
}

/** The slot an event-shaped probe occupies: the next quarter hour, so it is near now but never past. */
interface ProbeSlot {
  /** The instants, for the iCalendar object. */
  readonly startAt: Date;
  readonly endAt: Date;
  /** The same slot as clinic wall clock ("2026-12-07T09:30:00"), which is what Google is sent. */
  readonly start: string;
  readonly end: string;
  /** The slot in the clinic's own words, for a description an operator reads. */
  readonly spoken: string;
}

function probeSlot(): ProbeSlot {
  const step = PROBE_SLOT_MINUTES * 60_000;
  const startAt = new Date(Math.ceil(Date.now() / step) * step);
  const endAt = new Date(startAt.getTime() + step);
  const start = wallClock(config.clinicTimezone, startAt);
  const end = wallClock(config.clinicTimezone, endAt);
  return { startAt, endAt, start, end, spoken: `${start.slice(0, 10)} at ${toClock(start.slice(11, 19))}` };
}

/** The description every probe object carries: who fired it, and when. */
function probeDescription(user: string, slot: ProbeSlot): string {
  return `Fired from the Aurora test console by ${user} at ${slot.spoken} (clinic time). Safe to delete.`;
}

/** The identity an operator should look for, from what was stored. Baikal's is JSON; only the path speaks. */
function identityOf(integration: string, raw: string | null): string | null {
  if (raw === null) return null;
  if (integration !== 'baikal') return raw;
  try {
    return decodeIdentity(raw).path;
  } catch {
    return raw; // an identity that cannot be read is still what is stored; show it rather than nothing
  }
}

/** One probe as the console reads it. */
interface ProbeView {
  probeId: number;
  integration: string;
  outcome: ProbeOutcome;
  detail: string | null;
  error: string | null;
  createdAt: string;
  expiresAt: string;
  secondsLeft: number;
}

type ProbeRow = typeof probeObjects.$inferSelect;

/**
 * Removes one probe's object at its provider. Calendar probes only: a message that has been sent cannot
 * be unsent, so the email row is marked deleted without anything to delete. Throws the provider's
 * reason — the caller decides what that means.
 */
async function removeProbeObject(integration: string, identity: string | null): Promise<void> {
  if (identity === null) return; // a probe that failed created nothing to remove
  if (integration === 'google') await removeCalendarEvent(identity);
  else if (integration === 'baikal') await baikalProbeWriter().remove(identity);
}

/** Marks one probe row deleted, keeping what it recorded about the object. */
async function markProbeDeleted(probeId: number): Promise<void> {
  await db
    .update(probeObjects)
    .set({ outcome: 'deleted', deleted_at: sql`now()` })
    .where(eq(probeObjects.probe_id, probeId));
}

/** Deletes one probe's object and marks the row. The one place both mechanisms and the route end up. */
async function deleteProbeObject(row: ProbeRow): Promise<void> {
  // Bounded like every other provider call this module makes: a calendar server that never answers must
  // not hold a request that has nothing to do with it, and the row stays due for the next attempt.
  await bounded(removeProbeObject(row.integration, row.external_identity), providerName(row.integration));
  await markProbeDeleted(row.probe_id);
}

/** One probe that is still waiting for its object to go, or null when it is already deleted or gone. */
async function findPendingProbe(probeId: number): Promise<ProbeRow | null> {
  const [row] = await db
    .select()
    .from(probeObjects)
    .where(and(eq(probeObjects.probe_id, probeId), isNull(probeObjects.deleted_at)));
  return row ?? null;
}

/** Deletes one probe that has not already been deleted. What the 60-second timer runs. */
async function deletePendingProbe(probeId: number): Promise<void> {
  const row = await findPendingProbe(probeId);
  if (row) await deleteProbeObject(row);
}

/**
 * The prompt half of the lifecycle: 60 seconds from now, in this process, delete the object.
 *
 * It is unref'd so a pending probe can never hold the process open, and it cannot throw: a rejection
 * from a fire-and-forget timer would reach nobody, so it is logged with the reason the provider gave.
 * A process that restarts loses the timer, which is exactly why the sweep below exists.
 */
function scheduleExpiry(probeId: number): void {
  const timer = setTimeout(() => {
    void deletePendingProbe(probeId).catch((error: unknown) => {
      console.error(`Test console: probe ${probeId} could not be deleted on its timer:`, reason(error));
    });
  }, PROBE_TTL_MS);
  timer.unref();
}

/**
 * Deletes every probe object whose time is up and whose row is not yet marked deleted.
 *
 * This is the guarantee, and it is deliberately the only thing a request needs: it runs before every
 * route below, so a probe created by a process that has since been redeployed is still cleaned up the
 * next time anybody opens the console. A provider that refuses leaves its row alone, so the next
 * request asks again rather than claiming an object was deleted when it is still there. Returns how
 * many probes it deleted, which is what a test asserts.
 */
export async function sweepExpiredProbes(): Promise<number> {
  const due = await db
    .select()
    .from(probeObjects)
    .where(and(isNull(probeObjects.deleted_at), lt(probeObjects.expires_at, sql`now()`)))
    .orderBy(asc(probeObjects.probe_id));

  let deleted = 0;
  for (const row of due) {
    try {
      await deleteProbeObject(row);
      deleted += 1;
    } catch (error) {
      console.error(`Test console: probe ${row.probe_id} could not be deleted by the sweep:`, reason(error));
    }
  }
  return deleted;
}

// The sweep, before anything else this module does. It must never be the reason a request fails: a
// database that will not answer is the route's own problem to report, and the next request sweeps again.
router.use(async (_req, _res, next) => {
  try {
    await sweepExpiredProbes();
  } catch (error) {
    console.error('Test console: the expiry sweep could not run:', reason(error));
  }
  next();
});

/** One probe's object created at its provider: the identity, or the reason it could not be made. */
async function createProbeObject(integration: ProbeKind, probeId: number, user: string, email: string): Promise<string> {
  if (integration === 'resend') {
    const transport = activeEmailTransport();
    if (!transport) throw new Error('The email Integration is enabled but no transport is available to send with.');
    const { messageId } = await bounded(
      transport.send({
        to: email,
        subject: 'Aurora probe',
        text:
          `This is a probe from the Aurora admin test console, sent by ${user}.\n\n` +
          'If you are reading it, the email Integration is configured correctly and can reach Resend. ' +
          'Nothing was booked and no patient is involved.',
        html:
          `<p>This is a probe from the Aurora admin test console, sent by ${user}.</p>` +
          '<p>If you are reading it, the email Integration is configured correctly and can reach Resend. ' +
          'Nothing was booked and no patient is involved.</p>',
      }),
      PROBE_PROVIDER.resend,
    );
    return messageId;
  }

  const slot = probeSlot();
  const description = probeDescription(user, slot);

  if (integration === 'google') {
    return await bounded(
      googleEvents.insert({ summary: PROBE_SUMMARY, description, start: slot.start, end: slot.end }),
      PROBE_PROVIDER.google,
    );
  }

  const ics = buildProbeEvent({ probeId, summary: PROBE_SUMMARY, description, start: slot.startAt, end: slot.endAt });
  return await bounded(baikalProbeWriter().write(probeId, ics), PROBE_PROVIDER.baikal);
}

// POST /api/testing/probes  (admin) -> fire one probe at one Integration
// body: { integration: 'google' | 'baikal' | 'resend', email? }   (email is required for resend)
router.post('/probes', auth, role('admin'), async (req, res) => {
  const integration = String(req.body.integration ?? '').trim() as ProbeKind;
  if (!PROBE_KINDS.includes(integration)) {
    throw httpError(400, `integration must be one of: ${PROBE_KINDS.join(', ')}`);
  }

  const email = String(req.body.email ?? '').trim();
  if (integration === 'resend' && !isEmail(email)) {
    throw httpError(400, 'email must be the address to send the probe to, for example you@example.com');
  }

  const block = PROBE_BLOCK[integration];
  if (config.integrations[block] !== 'enabled') {
    throw httpError(
      409,
      `The ${block} Integration is disabled, so there is nothing to test. ` +
        `Set every variable of the ${block} block to enable it.`,
    );
  }

  // The row exists before the provider is called: the probe id is what the Baikal object's UID and
  // resource name derive from, and a failed attempt still has to be recorded.
  const expiresAt = new Date(Date.now() + PROBE_TTL_MS);
  const [recorded] = await db
    .insert(probeObjects)
    .values({ integration, outcome: 'active', expires_at: expiresAt.toISOString() })
    .returning({ probe_id: probeObjects.probe_id });

  scheduleExpiry(recorded.probe_id);

  let identity: string | null = null;
  let failure: string | null = null;
  try {
    identity = await createProbeObject(integration, recorded.probe_id, me(req).name, email);
  } catch (error) {
    failure = reason(error);
  }

  await db
    .update(probeObjects)
    .set(
      failure === null
        ? { external_identity: identity }
        : { external_identity: identity, outcome: 'failed', error: failure },
    )
    .where(eq(probeObjects.probe_id, recorded.probe_id));

  res.json({
    probeId: recorded.probe_id,
    integration,
    ok: failure === null,
    detail: identityOf(integration, identity),
    // The instant this request chose, ISO-8601 so any browser can count down to it.
    expiresAt: expiresAt.toISOString(),
    ...(failure === null ? {} : { error: failure }),
  });
});

// GET /api/testing/probes  (admin) -> the probes of the last 15 minutes, newest first
// The expiry sweep has already run, so what a probe's object is doing is what this list says.
router.get('/probes', auth, role('admin'), async (_req, res) => {
  const cutoff = new Date(Date.now() - PROBE_LIST_WINDOW_MS).toISOString();
  const rows = await db
    .select({
      probeId: probeObjects.probe_id,
      integration: probeObjects.integration,
      externalIdentity: probeObjects.external_identity,
      outcome: probeObjects.outcome,
      error: probeObjects.error,
      createdAt: probeObjects.created_at,
      expiresAt: probeObjects.expires_at,
      secondsLeft: sql<number>`greatest(0, ceil(extract(epoch from (${probeObjects.expires_at} - now()))))::int`,
    })
    .from(probeObjects)
    .where(gt(probeObjects.created_at, cutoff))
    .orderBy(desc(probeObjects.created_at), desc(probeObjects.probe_id));

  const probes: ProbeView[] = rows.map((row) => ({
    probeId: row.probeId,
    integration: row.integration,
    outcome: row.outcome,
    detail: identityOf(row.integration, row.externalIdentity),
    error: row.error,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    secondsLeft: Number(row.secondsLeft),
  }));
  res.json(probes);
});

// DELETE /api/testing/probes/:id  (admin) -> delete the object now, and mark the probe deleted
// Idempotent: a probe already deleted answers 200 with the same shape. An unknown id is a 404.
router.delete('/probes/:id', auth, role('admin'), async (req, res) => {
  const id = toId(req.params.id, 'Probe');
  const [row] = await db.select().from(probeObjects).where(eq(probeObjects.probe_id, id));
  if (!row) throw httpError(404, 'Probe not found');

  const detail = identityOf(row.integration, row.external_identity);
  if (row.deleted_at !== null) {
    // Already gone: the object was deleted (or the probe failed and left none), so asking twice is the
    // same answer as asking once — which is what makes the button safe to press twice.
    res.json({ probeId: row.probe_id, integration: row.integration, outcome: row.outcome, ok: true, detail });
    return;
  }

  try {
    await deleteProbeObject(row);
  } catch (error) {
    // The provider refused, so the object may still be there. The row keeps deleted_at null, which
    // means the timer and the next request's sweep both ask again; the operator sees the reason.
    res.json({ probeId: row.probe_id, integration: row.integration, outcome: row.outcome, ok: false, detail, error: reason(error) });
    return;
  }

  res.json({ probeId: row.probe_id, integration: row.integration, outcome: 'deleted', ok: true, detail });
});

export default router;
