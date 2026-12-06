// The health endpoint: one unauthenticated request, one honest answer.
//
// A platform healthcheck and an operator read the same answer, so it reports the same three things
// every time — the process is alive (it just answered), the database answers or does not, and what
// each Integration is doing. What it must never report is a value: no key, no password, no
// connection string, no provider URL, no calendar id. Nothing below can leak one, because only
// states and booleans ever go into the body.
//
// The three-way Integration state is the point of the endpoint. "Configured but broken" and "not
// configured" both used to look like nothing at all:
//
//   disabled  the block is off: nothing is attempted, so nothing can be failing
//   enabled   the block is on, and its last recorded attempt did not fail
//   failing   the block is on, and its last recorded attempt failed
//
// "Last attempt" is singular on purpose, and it counts every source that actually attempted the
// Integration: the command's own record (a Provider State row for a calendar, a Delivery row for
// email) and a probe from the admin test console. A probe is an attempt — it is the attempt an
// operator makes precisely when they are asking whether a configuration works — so a successful probe
// after a failed booking clears `failing`, and a failed probe is visible the moment it is fired.
// Probes write probe_objects and nothing else, so this endpoint reads that table to see them.
//
// One failure that later work succeeded past is history, not a state: read the newest record of any
// kind and the state clears itself on the next success, without anyone resetting a flag. Reading
// "any failed record" instead pins an Integration to `failing` for ever, because the reminders that
// failed once are never retried and nothing ever overwrites the row.
import { Router } from 'express';
import { desc, inArray, sql } from 'drizzle-orm';
import { config, INTEGRATION_NAMES, type IntegrationName } from '../config.ts';
import { db, pool } from '../db/index.ts';
import { providerStates } from '../db/schema.ts';

const router = Router();

/**
 * How long the database check may take before the answer is "not reachable". A healthcheck that
 * hangs is a failed healthcheck, so the check is bounded: a database that accepts the connection
 * and then says nothing has to come out as an unhealthy report too.
 */
const DATABASE_CHECK_TIMEOUT_MS = 2000;

/** One Integration's answer. */
export type IntegrationHealth = 'disabled' | 'enabled' | 'failing';

/**
 * The Calendar Binding's name, as Provider State records it, for each calendar Integration. Email has
 * no provider name: the work it does is recorded as a Delivery row.
 */
const CALENDAR_PROVIDER: Partial<Record<IntegrationName, string>> = {
  googleCalendar: 'google',
  baikal: 'baikal',
};

/**
 * The name each Integration's probes are recorded under, in probe_objects. A calendar's probe is
 * fired at the same provider its bookings are, so only email is spelled differently.
 */
const PROBE_INTEGRATION: Record<IntegrationName, string> = {
  googleCalendar: 'google',
  baikal: 'baikal',
  email: 'resend',
};

/** What GET /api/health returns. Small and stable on purpose: four fields, documented as they are. */
export interface HealthReport {
  status: 'ok' | 'unhealthy';
  uptimeSeconds: number;
  database: { reachable: boolean };
  integrations: Record<IntegrationName, IntegrationHealth>;
}

/** Whether a SELECT 1 is answered, with a bound. A rejected or silent connection is a "no". */
async function databaseAnswers(): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), DATABASE_CHECK_TIMEOUT_MS);
    timer.unref(); // never holds the process open, even mid-shutdown
  });
  try {
    // Both outcomes are handled here, so a connection that fails after the bound won the race (or
    // after the response went out) cannot become an unhandled rejection.
    const check = pool.query('SELECT 1').then(
      () => true,
      () => false,
    );
    return await Promise.race([check, bound]);
  } finally {
    clearTimeout(timer);
  }
}

/** One attempt at one Integration: when the record says it happened, and whether it failed. */
interface Attempt {
  /** The record's own instant, in epoch milliseconds: comparable across records of different kinds. */
  readonly at: number;
  readonly failed: boolean;
}

/** The newest of the attempts given, or null when there are none. Any of them may be missing. */
function newest(...attempts: (Attempt | null)[]): Attempt | null {
  let latest: Attempt | null = null;
  for (const attempt of attempts) {
    // A tie is not a disagreement about recency, so the first attempt given keeps it: callers pass the
    // work's own record before a probe.
    if (attempt && (!latest || attempt.at > latest.at)) latest = attempt;
  }
  return latest;
}

/** One row of an attempt query, with its instant already turned into a number. */
type AttemptRow = { failed: boolean; at: number };

/** A query's row, as an Attempt. No row means the Integration was never attempted by that source. */
function attemptOf(row: AttemptRow | undefined): Attempt | null {
  return row ? { at: Number(row.at), failed: row.failed } : null;
}

/**
 * Each calendar provider's own newest recorded command: the Provider State row with the greatest
 * updated_at, with provider_state_id breaking a tie, because now() is the transaction's time and two
 * rows written in one transaction can share it. The row moves when the command is retried, so this
 * reads the table as it stands rather than a history of it — one row per provider comes back.
 */
async function newestProviderStates(): Promise<Map<string, Attempt>> {
  const names = Object.values(CALENDAR_PROVIDER).filter((name): name is string => name !== undefined);
  const rows = await db
    .selectDistinctOn([providerStates.provider], {
      provider: providerStates.provider,
      state: providerStates.state,
      at: sql<number>`(extract(epoch from ${providerStates.updated_at}) * 1000)::double precision`,
    })
    .from(providerStates)
    .where(inArray(providerStates.provider, names))
    .orderBy(providerStates.provider, desc(providerStates.updated_at), desc(providerStates.provider_state_id));

  return new Map(rows.map((row) => [row.provider, { at: Number(row.at), failed: row.state === 'failed' }]));
}

/**
 * The newest probe fired at one Integration, or null when it has never been probed. Ordered by
 * probe_id, which the primary key serves backwards: the read walks the index back to the first row of
 * that Integration and stops, rather than sorting a table that keeps every probe ever fired.
 */
async function newestProbe(integration: string): Promise<Attempt | null> {
  const { rows } = await db.execute<AttemptRow>(sql`
    SELECT outcome = 'failed' AS failed,
           (extract(epoch FROM created_at) * 1000)::double precision AS at
      FROM probe_objects
     WHERE integration = ${integration}
     ORDER BY probe_id DESC
     LIMIT 1
  `);
  return attemptOf(rows[0]);
}

/**
 * The newest email attempt — the last Delivery row, and only that one. A Delivery row is one attempt
 * and is never rewritten, but it is one row of many, so "last" here means last overall, not last per
 * (appointment, kind): a reminder that failed once and is never retried by design must not outvote the
 * booking-confirmation that was sent a minute later.
 *
 * The primary key is the sort key, so the read is a single index lookup rather than a pass over every
 * message ever attempted.
 */
async function newestDelivery(): Promise<Attempt | null> {
  const { rows } = await db.execute<AttemptRow>(sql`
    SELECT outcome = 'failed' AS failed,
           (extract(epoch FROM created_at) * 1000)::double precision AS at
      FROM deliveries
     ORDER BY delivery_id DESC
     LIMIT 1
  `);
  return attemptOf(rows[0]);
}

/**
 * An Integration's newest attempt, from every source that actually attempted it: the work's own record
 * and the newest probe fired at it from the admin test console. The work's record goes first so that a
 * probe has to be strictly newer to speak for the Integration.
 */
async function newestAttempt(integration: IntegrationName, states: Map<string, Attempt>): Promise<Attempt | null> {
  const real =
    integration === 'email'
      ? await newestDelivery()
      : (states.get(CALENDAR_PROVIDER[integration] ?? '') ?? null);
  return newest(real, await newestProbe(PROBE_INTEGRATION[integration]));
}

/**
 * Which Integrations are failing, from the newest attempt anyone made at each of them. A record that
 * cannot be read is not turned into an answer: the endpoint reports the configured states instead of
 * failing with a 500, because "enabled" is more honest than no answer at all.
 */
async function failingIntegrations(): Promise<Set<IntegrationName>> {
  try {
    const states = await newestProviderStates();
    const failing = new Set<IntegrationName>();
    for (const integration of INTEGRATION_NAMES) {
      // A block that is off attempts nothing, so no record of an attempt can be about it — not even a
      // probe fired before somebody turned the block off. Skipping the reads also keeps a healthcheck
      // from querying for Integrations that cannot answer.
      if (config.integrations[integration] === 'disabled') continue;
      if ((await newestAttempt(integration, states))?.failed) failing.add(integration);
    }
    return failing;
  } catch (error) {
    console.error('Health: could not read the recorded attempts:', error);
    return new Set();
  }
}

// GET /api/health -> { status, uptimeSeconds, database: { reachable }, integrations: { <name>: state } }
// Public: no auth middleware by design, so a platform healthcheck can reach it.
router.get('/', async (_req, res) => {
  const reachable = await databaseAnswers();
  const failing = reachable ? await failingIntegrations() : new Set<IntegrationName>();

  const integrations = Object.fromEntries(
    INTEGRATION_NAMES.map((name) => {
      const state: IntegrationHealth =
        config.integrations[name] === 'disabled' ? 'disabled' : failing.has(name) ? 'failing' : 'enabled';
      return [name, state];
    }),
  ) as Record<IntegrationName, IntegrationHealth>;

  // A failing Integration is reported, not raised: the clinic must still be able to book with every
  // calendar broken, so only the database makes the process unhealthy. 503 is the non-2xx signal a
  // healthcheck needs; 200 means "able to serve".
  const report: HealthReport = {
    status: reachable ? 'ok' : 'unhealthy',
    uptimeSeconds: Math.floor(process.uptime()),
    database: { reachable },
    integrations,
  };
  res.status(reachable ? 200 : 503).json(report);
});

export default router;
