// The process entry point. Building the Express app lives in app.ts; what is left here is the one
// thing a deploy cares about: a fixed startup order, every step named in the log.
//
//   1. configuration        settings were validated when config.ts loaded; a bad environment has
//                           already stopped the process, naming the variable
//   2. integrations         the one block an operator reads: what is on and what is off
//   3. migrations           the schema is brought up to date, before anything can accept traffic
//   4. database             a reachability check — by now the tables exist, so this only asks
//                           whether the database answers
//   5. listener             the port opens, and only now
//   6. background job       the appointment reminders start
//
// Migration before the listener is the whole point: a deploy can never serve requests against a
// schema that is older than the code, and a migration that fails ends the process with the reason
// instead of leaving a half-working server running.
//
// The other half of the contract is the way out. A termination signal (what a redeploy sends) closes
// the listener, stops the background job, and gives the requests already being served a bounded
// amount of time to finish before the process goes, so a booking is never cut in half.
import fs from 'node:fs';
import type { Server } from 'node:http';
import { config, formatIntegrationSummary } from './config.ts';
import { pool } from './db/index.ts';
import { applyMigrations, failureReason } from './db/migrations.ts';
import { app, webDist } from './app.ts';
import { startReminderJob, stopReminderJob } from './notify.ts';

const STEP_COUNT = 6;

/**
 * How long an already-accepted request may take to finish once shutdown has begun. A fixed constant,
 * not a setting: it matches how long a platform waits before it kills the process, and an operator
 * cannot be asked to tune that per deploy.
 */
const DRAIN_TIMEOUT_MS = 10_000;

function step(number: number, message: string) {
  console.log(`[${number}/${STEP_COUNT}] ${message}`);
}

/**
 * Ends the process without opening anything: the failed step, what the database said, and exit
 * code 1. The pool is closed so nothing is left that could keep the process alive.
 */
async function fail(number: number, label: string, reason: string, advice: string[] = []): Promise<void> {
  console.error(`\n[${number}/${STEP_COUNT}] ${label}: ${reason}`);
  for (const line of advice) console.error(line);
  await pool.end().catch(() => {});
  process.exitCode = 1;
}

/** Resolves after a delay, so a step that will not finish can be given up on rather than waited for. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

let shuttingDown = false;

/**
 * The drain, in the order it has to happen: the listener goes (a connection arriving from now on is
 * refused), the background job goes (nothing new is started), and what was already accepted is given
 * the drain bound to finish. Then the pool closes and the process leaves on its own, with code 0.
 *
 * The exit that follows is the signal that this worked, so nothing here calls
 * process.exit: a handle left behind would keep the process up and be visible as a redeploy that
 * hangs instead of one that rolls.
 */
function beginShutdown(server: Server, signal: NodeJS.Signals): void {
  if (shuttingDown) return; // a second signal does not restart a drain already running
  shuttingDown = true;

  console.log(
    `[shutdown] ${signal}: no new connections, draining in-flight requests (up to ${DRAIN_TIMEOUT_MS / 1000}s)`,
  );

  // close() releases the port immediately and calls back when the last request being served has
  // finished. Idle keep-alive connections would hold that back for no reason, so they go now.
  const drained = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();

  stopReminderJob();
  console.log('[shutdown] Background job: stopped');

  // A request that will not finish must not keep the old process up until the platform kills it:
  // after the bound, whatever is left is cut and the exit happens anyway.
  const bound = setTimeout(() => {
    console.warn(`[shutdown] Drain bound of ${DRAIN_TIMEOUT_MS / 1000}s reached: closing the remaining connections`);
    server.closeAllConnections();
  }, DRAIN_TIMEOUT_MS);
  bound.unref();

  void drained.then(async () => {
    clearTimeout(bound);
    // The same bound again: a pool that will not close is not a reason to stay alive.
    await Promise.race([
      pool.end().catch((err) => console.error('[shutdown] The database pool did not close cleanly:', err)),
      delay(DRAIN_TIMEOUT_MS),
    ]);
    console.log('[shutdown] Listener and database pool closed: exiting');
  });
}

async function start(): Promise<void> {
  // 1. Configuration. The rules ran when config.ts loaded; what is left is the one core value the
  //    pool cannot work without, which has no default.
  if (!config.databaseUrl) {
    console.error('\nConfiguration error: DATABASE_URL is not set.');
    console.error('Copy server/.env.example to server/.env and fill in the connection string.\n');
    process.exit(1);
  }
  // Bound on the server the shutdown handlers close: assigned at step 5, and only read after a
  // successful boot, which is the only path that installs them.
  let server: Server;
  step(1, 'Configuration: validated');

  // 2. The Integration summary: state only, never a value. It carries its own heading, so the step
  //    line and the block read as one thing.
  step(2, formatIntegrationSummary(config));

  // 3. Migrations. A failure here is fatal and happens before the listener exists.
  step(3, 'Database migrations: applying pending migrations');
  try {
    await applyMigrations();
  } catch (err) {
    return fail(3, 'Database migrations', `failed: ${failureReason(err)}`, [
      'Nothing is listening: a deploy that cannot migrate must not serve requests.',
      'Check that PostgreSQL is running and that DATABASE_URL in server/.env is right.',
      'A failed migration changes nothing: the pending migrations run in one transaction.',
    ]);
  }
  step(3, 'Database migrations: schema is up to date');

  // 4. Reachability. The tables are known to exist by now, so this only asks whether the database
  //    answers — there is no "run the migration yourself" case left to report.
  try {
    await pool.query('SELECT 1');
  } catch (err) {
    return fail(4, 'Database', `not reachable: ${failureReason(err)}`, [
      'Check that PostgreSQL is running and that DATABASE_URL in server/.env is correct.',
    ]);
  }
  step(4, 'Database: reachable');

  // 5. The listener. `web/dist` is static content, so a missing build is a warning, not a refusal:
  //    the API is what has to work.
  if (!fs.existsSync(webDist)) {
    console.warn('Frontend is not built yet: run "npm run build", or use "npm run dev" while developing.');
  }
  try {
    server = await new Promise<Server>((resolve, reject) => {
      // Express 5 hands a listen failure (a port in use, say) to this callback instead of throwing.
      const listener = app.listen(config.port, (error?: Error) =>
        error ? reject(error) : resolve(listener),
      );
    });
  } catch (err) {
    return fail(5, 'Listener', `could not be opened: ${failureReason(err)}`, [
      'Set PORT in server/.env to a free port, or stop whatever is using this one.',
    ]);
  }
  step(5, `Listener: listening on http://localhost:${config.port}`);

  // 6. Background jobs, last: they read the schema and the reminder window, so everything they
  //    depend on is already known good.
  startReminderJob();
  step(6, `Background job: appointment reminders every ${config.reminderIntervalMinutes} minutes`);

  // The way out, wired last: every resource a shutdown has to release exists by now. The server
  // object is what close() needs, and app.ts stays free of anything that starts, stops or listens.
  process.on('SIGTERM', () => beginShutdown(server, 'SIGTERM'));
  process.on('SIGINT', () => beginShutdown(server, 'SIGINT'));
}

await start();
