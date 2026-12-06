// S3 (HTTP): the health endpoint is the one honest answer a platform healthcheck and an operator
// both read. One unauthenticated GET has to say whether the process is alive, whether the database
// answers, and what each Integration is doing — including the case that used to be invisible:
// "enabled, and the last recorded attempt failed" is not the same thing as "disabled".
//
// Two things this file is deliberately strict about. The response shape is fixed and small, because
// tickets 13-15 document every mounted route and this one is public. And the response carries no
// value at all: the secrets below are set before the app's modules load, so the leak test is looking
// for the strings a careless implementation would actually print.
//
// The rule under test is that the state is the newest attempt of any kind, so the fixtures write the
// three tables an attempt can land in — provider_states, deliveries and probe_objects — and order them
// by backdating, not by the clock. A probe is an attempt: it is the one an operator makes exactly when
// they are asking whether a configuration works.
//
// Why this file does its own database setup instead of calling useTestApi(): the shared harness blanks
// every optional Integration, and this file needs Email *enabled* to show that an Integration can be
// on and failing. So it takes the throwaway database the harness creates, migrates it with the real
// migrations, and imports the app once the environment says what it needs to say.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import pg from 'pg';
import supertest from 'supertest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { useThrowawayDatabase, type TestApi } from '../harness.ts';
import { seedAppointment, seedClinic } from '../support/clinic.ts';

// Realistic configuration, set before the app's modules load: a CalDAV URL that carries credentials
// in it, the account behind it, a provider key, and a sender. Not one of these values may appear in
// the health body.
const SECRETS = {
  baikalUrl: 'https://baikal-writer:baikal-secret-password@calendar.clinic.test/dav.php',
  baikalUsername: 'baikal-writer',
  baikalPassword: 'baikal-secret-password',
  baikalPath: 'calendars/aurora/clinic',
  resendApiKey: 're_health_51H8xQ2doNotLeak',
  emailFrom: 'reception@clinic.test',
};
process.env.BAIKAL_URL = SECRETS.baikalUrl;
process.env.BAIKAL_USERNAME = SECRETS.baikalUsername;
process.env.BAIKAL_PASSWORD = SECRETS.baikalPassword;
process.env.BAIKAL_CALENDAR_PATH = SECRETS.baikalPath;
process.env.RESEND_API_KEY = SECRETS.resendApiKey;
process.env.EMAIL_FROM = SECRETS.emailFrom;

let appPool: pg.Pool | undefined;
const { database, url } = await useThrowawayDatabase({ beforeDrop: async () => appPool?.end() });

process.env.DATABASE_URL = url;
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'aurora-test-secret';
// Google Calendar stays off, so this file has one disabled Integration to compare against.
process.env.GOOGLE_CALENDAR_ID = '';
process.env.GOOGLE_CREDENTIALS_FILE = '';

const migrationPool = new pg.Pool({ connectionString: url });
try {
  await migrate(drizzle(migrationPool), { migrationsFolder: path.resolve(import.meta.dirname, '../../drizzle') });
} finally {
  await migrationPool.end();
}

const { app } = await import('../../src/app.ts');
const { pool } = await import('../../src/db/index.ts');
appPool = pool;

const api: TestApi = {
  request: supertest(app),
  database,
  query: (text, values) => pool.query(text, values as unknown[] | undefined),
};

const clinic = await seedClinic(api);

/** The report the endpoint promises. Written here from the contract, not imported from the route. */
interface HealthBody {
  status: 'ok' | 'unhealthy';
  uptimeSeconds: number;
  database: { reachable: boolean };
  integrations: Record<'googleCalendar' | 'baikal' | 'email', string>;
}

async function health() {
  const res = await api.request.get('/api/health');
  return { res, body: res.body as HealthBody };
}

/** A recorded calendar attempt, written the way the calendar seam writes it: the row moves on a retry. */
async function recordProviderState(appointmentId: number, provider: string, state: string, secondsAgo = 0) {
  await api.query(
    `INSERT INTO provider_states (appointment_id, provider, state, last_error, updated_at)
     VALUES ($1, $2, $3, $4, now() - make_interval(secs => $5::double precision))
     ON CONFLICT (appointment_id, provider)
     DO UPDATE SET state = EXCLUDED.state, updated_at = EXCLUDED.updated_at`,
    [appointmentId, provider, state, state === 'failed' ? 'the provider refused the connection' : null, secondsAgo],
  );
}

/** A recorded email attempt, written the way the email seam writes it: one row per attempt. */
async function recordDelivery(kind: string, outcome: string, secondsAgo = 0) {
  await api.query(
    `INSERT INTO deliveries (recipient, kind, outcome, failure_reason, created_at)
     VALUES ('pia@example.com', $1, $2, $3, now() - make_interval(secs => $4::double precision))`,
    [kind, outcome, outcome === 'failed' ? 'the provider refused the message' : null, secondsAgo],
  );
}

/**
 * A recorded probe, written the way the admin test console writes it: one row per probe, in
 * probe_objects, with the object still due to be deleted a minute after it was made.
 */
async function recordProbe(integration: string, outcome: string, secondsAgo = 0) {
  await api.query(
    `INSERT INTO probe_objects (integration, external_identity, outcome, error, created_at, expires_at)
     VALUES ($1, $2, $3, $4, now() - make_interval(secs => $5::double precision),
             now() - make_interval(secs => $5::double precision) + interval '60 seconds')`,
    [
      integration,
      outcome === 'failed' ? null : `probe-identity-${integration}-${outcome}`,
      outcome,
      outcome === 'failed' ? 'the provider refused the probe' : null,
      secondsAgo,
    ],
  );
}

test('one GET answers with the process, the database and every Integration', async () => {
  const { res, body } = await health();

  assert.equal(res.status, 200);
  assert.equal(body.status, 'ok');
  assert.equal(typeof body.uptimeSeconds, 'number');
  assert.ok(body.uptimeSeconds >= 0);

  // The database answered, which is what makes this a healthy process.
  assert.deepEqual(body.database, { reachable: true });

  // Every Integration is reported, with a state and nothing else: no value, no URL, no detail.
  assert.deepEqual(Object.keys(body.integrations).sort(), ['baikal', 'email', 'googleCalendar']);
  assert.deepEqual(body.integrations, {
    googleCalendar: 'disabled',
    baikal: 'enabled',
    email: 'enabled',
  });

  // Small and stable: four fields, so a documented contract can name all of them.
  assert.deepEqual(Object.keys(body).sort(), ['database', 'integrations', 'status', 'uptimeSeconds']);
});

test('the endpoint is reachable without a token, unlike the rest of the API', async () => {
  const anonymous = await api.request.get('/api/health');
  assert.equal(anonymous.status, 200);

  // A token is not merely unnecessary, it is not looked at: a stale one still gets the answer.
  const withToken = await api.request.get('/api/health').set('Authorization', 'Bearer not-a-real-token');
  assert.equal(withToken.status, 200);

  // The contrast that makes the point: an ordinary endpoint refuses the same request.
  assert.equal((await api.request.get('/api/notifications')).status, 401);
});

test('a calendar Integration reports its last attempt, not any past failure', async () => {
  const failedAppointment = await seedAppointment(api, clinic);
  await recordProviderState(failedAppointment, 'baikal', 'failed');

  const first = await health();
  assert.equal(first.res.status, 200, 'a failing calendar is not an unhealthy process');
  assert.equal(first.body.status, 'ok');
  assert.equal(first.body.integrations.baikal, 'failing');

  // A later attempt, for a different appointment, succeeded. The old failure is history — not a state
  // — so the Integration is enabled again without anyone resetting a flag.
  const laterAppointment = await seedAppointment(api, clinic);
  await recordProviderState(laterAppointment, 'baikal', 'created');
  assert.equal((await health()).body.integrations.baikal, 'enabled');

  // The evidence is still stored: the state cleared by being read, not by being deleted.
  const failedRows = await api.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM provider_states WHERE provider = 'baikal' AND state = 'failed'`,
  );
  assert.equal(failedRows.rows[0].n, 1, 'the failed attempt is still on record');

  // And a failure that is the newest attempt is reported: the rule reads the last row, either way.
  await recordProviderState(failedAppointment, 'baikal', 'failed');
  assert.equal((await health()).body.integrations.baikal, 'failing');

  // A retry moves the row it is retrying, so retrying the newest failure in place clears it too.
  await recordProviderState(failedAppointment, 'baikal', 'deleted');
  assert.equal((await health()).body.integrations.baikal, 'enabled');
});

test('an email Integration reports its last attempt, not any past failure', async () => {
  await recordDelivery('reminder', 'failed');
  assert.equal((await health()).body.integrations.email, 'failing');

  // One row per attempt and rows are never rewritten, so the newest row is the last attempt: the very
  // next message that gets through clears the state.
  await recordDelivery('booking-confirmation', 'sent');
  assert.equal((await health()).body.integrations.email, 'enabled');

  await recordDelivery('booking-confirmation', 'failed');
  assert.equal((await health()).body.integrations.email, 'failing');

  await recordDelivery('booking-confirmation', 'sent');
  assert.equal((await health()).body.integrations.email, 'enabled');
});

// The rows the deployed database actually held when the admin test console read as "failing" after a
// probe that had succeeded: a reminder Resend refused (422, invalid `to` field) and which is never
// retried — reminders are claimed at most once — after two booking confirmations that were sent.

/** The measured case's evidence check: how many failed reminder rows are stored. */
async function failedReminders() {
  const { rows } = await api.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM deliveries WHERE kind = 'reminder' AND outcome = 'failed'`,
  );
  return rows[0].n;
}

test('the measured case: an old failed reminder does not pin email to failing', async () => {
  const remindersBefore = await failedReminders();
  await recordDelivery('reminder', 'failed');
  await recordDelivery('booking-confirmation', 'sent');
  await recordDelivery('booking-confirmation', 'sent');

  const { res, body } = await health();
  assert.equal(res.status, 200);
  assert.equal(body.integrations.email, 'enabled');

  // The failed reminder is still on record: the state cleared by being read, not by being deleted.
  assert.equal(await failedReminders(), remindersBefore + 1);
});

// ---- a probe is an attempt, and the newest attempt is what the state says ------------------------
//
// Measured on a deployed instance: a booking failed at 17:48:37 because the CalDAV path was wrong, the
// operator fixed the path and fired a probe which succeeded at 17:52:48, and the console still said
// `failing` — because a probe writes probe_objects and health was only reading provider_states and
// deliveries. A probe IS an attempt: it is the attempt an operator makes precisely when they are
// asking whether a configuration works.

/**
 * Clears the three evidence tables. The tests below are about the two rows each of them writes, so they
 * start from none: every earlier test in this file leaves attempts behind, and those are newer than the
 * ones a test backdates to place below its own.
 */
async function forgetAttempts() {
  await api.query('TRUNCATE provider_states, deliveries, probe_objects');
}

/** How many failed rows one provider has stored: the state clears by being read, not by deleting. */
async function failedProviderStates(provider: string) {
  const { rows } = await api.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM provider_states WHERE provider = $1 AND state = 'failed'`,
    [provider],
  );
  return rows[0].n;
}

test('a successful probe after a failed booking makes the calendar enabled', async () => {
  await forgetAttempts();
  const appointmentId = await seedAppointment(api, clinic);
  await recordProviderState(appointmentId, 'baikal', 'failed', 240); // the booking, four minutes ago
  assert.equal((await health()).body.integrations.baikal, 'failing');

  await recordProbe('baikal', 'deleted', 60); // the probe, a minute ago: the newest attempt of all
  assert.equal((await health()).body.integrations.baikal, 'enabled');

  // A probe still holding its object is just as successful as one that has been cleaned up.
  await recordProbe('baikal', 'active', 30);
  assert.equal((await health()).body.integrations.baikal, 'enabled');

  // The failed booking is still on record: the state cleared by being read, never by being deleted.
  assert.equal(await failedProviderStates('baikal'), 1, 'the failed attempt is still on record');
});

test('a failed probe is reported the moment it is fired, and cleared by the next success', async () => {
  await forgetAttempts();
  const appointmentId = await seedAppointment(api, clinic);
  await recordProviderState(appointmentId, 'baikal', 'created', 240);
  assert.equal((await health()).body.integrations.baikal, 'enabled');

  // Wrong credentials are only discovered by trying them: the failed probe is now the newest attempt.
  await recordProbe('baikal', 'failed', 60);
  assert.equal((await health()).body.integrations.baikal, 'failing');

  // A probe that succeeds a minute later is the newest attempt of any kind, and clears it.
  await recordProbe('baikal', 'deleted', 30);
  assert.equal((await health()).body.integrations.baikal, 'enabled');

  // As does a booking that gets through: the rule is the newest attempt, not the newest probe.
  await recordProbe('baikal', 'failed', 20);
  assert.equal((await health()).body.integrations.baikal, 'failing');
  await recordProviderState(appointmentId, 'baikal', 'created', 0);
  assert.equal((await health()).body.integrations.baikal, 'enabled');
});

test('an email probe is an attempt at the email Integration, and the newest one counts', async () => {
  await forgetAttempts();
  await recordDelivery('booking-confirmation', 'failed', 240);
  assert.equal((await health()).body.integrations.email, 'failing');

  await recordProbe('resend', 'deleted', 60); // a successful probe clears the failed message
  assert.equal((await health()).body.integrations.email, 'enabled');

  await recordProbe('resend', 'failed', 30); // a broken key shows up the moment it is tested
  assert.equal((await health()).body.integrations.email, 'failing');

  // A message that gets through afterwards is the newest attempt of all, and clears it again.
  await recordDelivery('booking-confirmation', 'sent', 0);
  assert.equal((await health()).body.integrations.email, 'enabled');
});

test('a disabled Integration is disabled even when its provider name has failed rows', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  // Google Calendar is configured off in this file, so nothing is attempted against it — a leftover
  // failure from a previous configuration must not turn it into "failing", and neither must a probe
  // fired at it while it was on.
  await recordProviderState(appointmentId, 'google', 'failed');
  await recordProbe('google', 'failed');

  const { body } = await health();
  assert.equal(body.integrations.googleCalendar, 'disabled');
});

test('the response contains no credential, connection string, URL or key', async () => {
  const { res } = await health();
  const text = JSON.stringify(res.body);

  const { config } = await import('../../src/config.ts');
  const forbidden: [string, string][] = [
    ['the CalDAV URL', SECRETS.baikalUrl],
    ['the CalDAV account', SECRETS.baikalUsername],
    ['the CalDAV password', SECRETS.baikalPassword],
    ['the CalDAV calendar path', SECRETS.baikalPath],
    ['the Resend API key', SECRETS.resendApiKey],
    ['the email sender', SECRETS.emailFrom],
    ['the database connection string', config.databaseUrl],
    ['the login token secret', config.jwtSecret],
  ];
  for (const [what, value] of forbidden) {
    assert.ok(value.length > 0, `${what} was not configured, so the leak test would prove nothing`);
    assert.equal(text.includes(value), false, `the health body contains ${what}: ${text}`);
  }

  // Nor a piece of one: a host, a password fragment, a key prefix.
  for (const fragment of ['baikal-secret-password', 'calendar.clinic.test', 'dav.php', 're_health_', 'postgres://']) {
    assert.equal(text.includes(fragment), false, `the health body contains "${fragment}": ${text}`);
  }
});
