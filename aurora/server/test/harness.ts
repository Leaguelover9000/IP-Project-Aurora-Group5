// The test harness. Every test file that needs a database calls useTestApi() once, at the top of the
// file, and gets:
//
//   - a disposable PostgreSQL database of its own, created empty and dropped when the file finishes
//     (even when a test fails),
//   - that database brought up to date by the real migrations in ../drizzle,
//   - the real Express app, imported only once DATABASE_URL points at the throwaway database,
//     wrapped in a supertest client — so no port is ever bound and no server has to be running.
//
// useThrowawayDatabase() gives the same disposable database without migrating it or importing the
// app: that is for tests that start the real server as a child process, where bringing the schema
// up to date is the thing under test.
//
//   import { useTestApi } from '../harness.ts';
//   const api = await useTestApi();
//   const res = await api.request.get('/api/auth/me');
//
// Two rules keep the suite honest:
//   * a test file must not statically import anything from ../src — importing the app earlier than
//     the harness would connect it to whatever DATABASE_URL the developer's shell (or server/.env)
//     happens to hold. Import through the harness instead.
//   * no test may reach the network. Nothing in this harness does; external integrations are faked.
//
// The database server is the local one by default (PGHOST/PGPORT/PGUSER/PGPASSWORD, else
// localhost:5432 as the current operating-system user). Set TEST_DATABASE_URL to a maintenance
// database URL on a different server to point the suite elsewhere; the role needs CREATEDB.
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { after } from 'node:test';
import pg from 'pg';
import type { QueryResult, QueryResultRow } from 'pg';
import supertest from 'supertest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

const migrationsFolder = path.resolve(import.meta.dirname, '../drizzle');

// A name no concurrent run can be holding: this run's start time plus fresh randomness. PostgreSQL
// identifiers have to stay under 64 bytes, so nothing longer goes in here.
function uniqueDatabaseName() {
  return `aurora_test_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
}

// Credentials and host for the server that will create the throwaway database — never the app's
// DATABASE_URL, which points at a developer's or a deployed database.
function maintenanceUrl() {
  const override = process.env.TEST_DATABASE_URL;
  const url = new URL(override || 'postgres://localhost');
  if (!override) {
    url.hostname = process.env.PGHOST || 'localhost';
    url.port = process.env.PGPORT || '5432';
    url.username = process.env.PGUSER || process.env.USER || '';
    url.password = process.env.PGPASSWORD ?? '';
    url.pathname = '/postgres'; // a database that already exists; this suite only creates and drops
  }
  return url;
}

function databaseUrlFor(name: string) {
  const url = maintenanceUrl();
  url.pathname = `/${name}`;
  return url.toString();
}

export interface TestApi {
  /** supertest client for the real Express app. */
  request: ReturnType<typeof supertest>;
  /** Name of the throwaway database owned by this test file. */
  database: string;
  /** SQL against that database, for asserting stored rows. */
  query: <T extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]) => Promise<QueryResult<T>>;
}

export interface TestApiOptions {
  /**
   * Extra settings, applied after the blanks below. A test that needs an Integration enabled passes
   * its complete block here, and gets the app built with it on. Safe because the test runner gives
   * each file its own process, so one file's settings cannot leak into another's.
   */
  readonly env?: Record<string, string>;
}

export interface TestDatabase {
  /** Name of the throwaway database owned by this test file. */
  database: string;
  /** URL for that database, to hand to a process that is spawned rather than imported. */
  url: string;
}

/**
 * Creates this file's throwaway database — empty, with no tables — and registers the teardown hook
 * that drops it. Anything that starts the real server as a child process uses this: the point of
 * such a test is that the process, not the harness, brings the schema up to date.
 *
 * Pass beforeDrop when this file holds connections of its own (the app's pool, say), so they are
 * closed before the database goes away rather than after it.
 */
export async function useThrowawayDatabase(
  options: { beforeDrop?: () => Promise<void> } = {},
): Promise<TestDatabase> {
  const database = uniqueDatabaseName();
  const admin = new pg.Client({ connectionString: maintenanceUrl().toString() });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
  } catch (err) {
    await admin.end();
    throw err;
  }

  // Whatever happens from here — a migration failure, an import that throws, a failing test — this
  // file's database is dropped when the file finishes.
  after(async () => {
    await options.beforeDrop?.();
    await waitForNoSessions(admin, database);
    await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await admin.end();
  });

  return { database, url: databaseUrlFor(database) };
}

/**
 * Waits until the database has no sessions left. Closing a pool is not quite the same as the server
 * having noticed: a connection can still be listed for a moment, and dropping the database on top
 * of it ends that session from under the client, which surfaces as an uncaught "terminating
 * connection due to administrator command" after the last test. A few milliseconds of patience here
 * is the difference between a suite that is green and one that fails once every few runs.
 */
async function waitForNoSessions(admin: pg.Client, database: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rows } = await admin.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [database],
    );
    if (rows.length === 0 || Date.now() > deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Creates this file's throwaway database, migrates it, and returns an HTTP client for the app.
 * Registers the teardown hook itself, so call it once at the top level of a test file.
 */
export async function useTestApi(options: TestApiOptions = {}): Promise<TestApi> {
  let appPool: pg.Pool | undefined;
  const { database, url: databaseUrl } = await useThrowawayDatabase({
    // Close the app's connections before the database is dropped, so teardown is quiet.
    beforeDrop: async () => {
      await appPool?.end();
    },
  });

  // Settings are read from the environment when the app's modules load, so they must be in place
  // before the first import from ../src. dotenv never overwrites a variable that is already set,
  // so these win over server/.env.
  process.env.DATABASE_URL = databaseUrl;
  process.env.JWT_SECRET = 'aurora-test-secret';
  process.env.NODE_ENV = 'test';
  // Blank the optional integrations, so no test can reach a provider whatever this machine's shell
  // or server/.env is configured with. A test that needs a provider injects a fake (a fake calendar
  // provider, a fake email transport). This is also why email is off in every test: the truthiness of
  // EMAIL_FROM is never the switch, the Integration's state is.
  process.env.GOOGLE_CALENDAR_ID = '';
  process.env.GOOGLE_CREDENTIALS_FILE = '';
  process.env.BAIKAL_URL = '';
  process.env.BAIKAL_USERNAME = '';
  process.env.BAIKAL_PASSWORD = '';
  process.env.BAIKAL_CALENDAR_PATH = '';
  process.env.RESEND_API_KEY = '';
  process.env.EMAIL_FROM = '';
  // A fixed public origin, so a link in an emailed body is assertable rather than relative.
  process.env.PUBLIC_ORIGIN = 'https://aurora.test';
  // Whatever this file needs switched on, now that everything optional is off by default.
  Object.assign(process.env, options.env ?? {});

  const migrationPool = new pg.Pool({ connectionString: databaseUrl });
  try {
    await migrate(drizzle(migrationPool), { migrationsFolder });
  } finally {
    await migrationPool.end();
  }

  const { app } = await import('../src/app.ts');
  const { pool } = await import('../src/db/index.ts');
  appPool = pool;

  return {
    request: supertest(app),
    database,
    query: (text, values) => pool.query(text, values as unknown[] | undefined),
  };
}
