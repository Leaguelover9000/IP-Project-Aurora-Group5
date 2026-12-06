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
// "Last attempt" is singular on purpose. The evidence for `failing` is the newest record the attempts
// themselves left behind — the Provider State row with the greatest updated_at for a calendar, the
// newest Delivery row for email. One failure that later work succeeded past is history, not a state:
// reading it otherwise pins an Integration to `failing` for ever, because the reminders that failed
// once are never retried and nothing ever overwrites the row. Read the latest attempt and the state
// clears itself on the next success, without anyone resetting a flag.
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
 * no provider name: its evidence is a Delivery row, and it is read by failedEmailAttempt() below.
 */
const CALENDAR_PROVIDER: Partial<Record<IntegrationName, string>> = {
  googleCalendar: 'google',
  baikal: 'baikal',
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

/**
 * The calendar provider names whose own last recorded attempt failed. A Provider State row moves when
 * the command is retried, so "the last attempt" for a provider is the row with the greatest
 * updated_at — a retry that succeeded rewrote the row it was retrying. provider_state_id settles a
 * tie, which two rows written in one transaction can produce because now() is the transaction's time.
 *
 * One row per provider comes back, so this reads the table as it stands, not a history of it.
 */
async function failingCalendarProviders(): Promise<Set<string>> {
  const names = Object.values(CALENDAR_PROVIDER).filter((name): name is string => name !== undefined);
  const rows = await db
    .selectDistinctOn([providerStates.provider], { provider: providerStates.provider, state: providerStates.state })
    .from(providerStates)
    .where(inArray(providerStates.provider, names))
    .orderBy(providerStates.provider, desc(providerStates.updated_at), desc(providerStates.provider_state_id));
  return new Set(rows.filter((row) => row.state === 'failed').map((row) => row.provider));
}

/**
 * Whether the last email attempt failed — the newest Delivery row, and only that one. A Delivery row is
 * one attempt and is never rewritten, but it is one row of many, so "last" here means last overall,
 * not last per (appointment, kind): a reminder that failed once and is never retried by design must
 * not outvote the booking-confirmation that was sent a minute later.
 *
 * The primary key is the sort key, so the read is one index lookup rather than a pass over every
 * message ever attempted.
 */
async function failedEmailAttempt(): Promise<boolean> {
  const { rows } = await db.execute<{ outcome: string }>(sql`
    SELECT outcome FROM deliveries ORDER BY delivery_id DESC LIMIT 1
  `);
  return rows[0]?.outcome === 'failed';
}

/**
 * Which Integrations are failing, from the records their own attempts left behind. A record that
 * cannot be read is not turned into an answer: the endpoint reports the configured states instead of
 * failing with a 500, because "enabled" is more honest than no answer at all.
 */
async function failingIntegrations(): Promise<Set<IntegrationName>> {
  try {
    const failing = new Set<IntegrationName>();
    for (const provider of await failingCalendarProviders()) {
      const name = INTEGRATION_NAMES.find((integration) => CALENDAR_PROVIDER[integration] === provider);
      if (name) failing.add(name);
    }
    if (await failedEmailAttempt()) failing.add('email');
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
