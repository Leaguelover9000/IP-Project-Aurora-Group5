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
//   enabled   the block is on, and no recorded attempt has failed
//   failing   the block is on, and the last recorded attempt failed
//
// The evidence for `failing` is the record the attempt itself wrote: a Provider State row with
// state 'failed'. An attempt moves its own row, so a retry that succeeded clears the failure without
// anyone resetting a flag, and an outage three weeks ago that was never retried still shows.
import { Router } from 'express';
import { and, eq, inArray } from 'drizzle-orm';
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
 * The Calendar Binding's name, as Provider State records it, for each calendar Integration. Email is
 * absent on purpose: it reports its configured state only for now. Ticket 10 adds Delivery records,
 * and "enabled but the last delivery failed" is read from those in exactly the place below where the
 * calendar evidence is read.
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

/** The provider names whose last recorded attempt failed. Read only when the database answered. */
async function failingProviders(): Promise<Set<string>> {
  const names = Object.values(CALENDAR_PROVIDER).filter((name): name is string => name !== undefined);
  try {
    const rows = await db
      .selectDistinct({ provider: providerStates.provider })
      .from(providerStates)
      .where(and(eq(providerStates.state, 'failed'), inArray(providerStates.provider, names)));
    return new Set(rows.map((row) => row.provider));
  } catch (error) {
    // The database answered a moment ago and did not answer this: report the configured states
    // rather than turning the endpoint into a 500. An honest "enabled" beats no answer at all.
    console.error('Health: could not read the recorded Provider State:', error);
    return new Set();
  }
}

// GET /api/health -> { status, uptimeSeconds, database: { reachable }, integrations: { <name>: state } }
// Public: no auth middleware by design, so a platform healthcheck can reach it.
router.get('/', async (_req, res) => {
  const reachable = await databaseAnswers();
  const failing = reachable ? await failingProviders() : new Set<string>();

  const integrations = Object.fromEntries(
    INTEGRATION_NAMES.map((name) => {
      const configured = config.integrations[name];
      const provider = CALENDAR_PROVIDER[name];
      const state: IntegrationHealth =
        configured === 'disabled' ? 'disabled' : provider && failing.has(provider) ? 'failing' : 'enabled';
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
