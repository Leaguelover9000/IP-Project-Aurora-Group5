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

/** A recorded calendar attempt for one appointment, written the way the calendar seam writes it. */
async function recordProviderState(appointmentId: number, provider: string, state: string) {
  await api.query(
    `INSERT INTO provider_states (appointment_id, provider, state, last_error)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (appointment_id, provider) DO UPDATE SET state = EXCLUDED.state`,
    [appointmentId, provider, state, state === 'failed' ? 'the provider refused the connection' : null],
  );
}

/** A recorded email attempt, written the way the email seam writes it: one row per attempt. */
async function recordDelivery(kind: string, outcome: string) {
  await api.query(
    `INSERT INTO deliveries (recipient, kind, outcome, failure_reason) VALUES ('pia@example.com', $1, $2, $3)`,
    [kind, outcome, outcome === 'failed' ? 'the provider refused the message' : null],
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

test('a calendar Integration whose last recorded attempt failed is reported as failing', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  await recordProviderState(appointmentId, 'baikal', 'failed');

  const { res, body } = await health();
  assert.equal(res.status, 200, 'a failing calendar is not an unhealthy process');
  assert.equal(body.status, 'ok');
  assert.deepEqual(body.integrations, {
    googleCalendar: 'disabled',
    baikal: 'failing',
    email: 'enabled',
  });

  // The evidence is per appointment: the row moves when the command is retried, so a retry that
  // succeeded clears the failure and the state follows the rows rather than a memory of the outage.
  await recordProviderState(appointmentId, 'baikal', 'created');
  assert.equal((await health()).body.integrations.baikal, 'enabled');
});

test('an email Integration whose last attempt failed is reported as failing', async () => {
  await recordDelivery('booking-confirmation', 'failed');

  const { body } = await health();
  assert.equal(body.integrations.email, 'failing');

  // One row per attempt, so the next attempt for that kind is what clears it.
  await recordDelivery('booking-confirmation', 'sent');
  assert.equal((await health()).body.integrations.email, 'enabled');

  // A failure for another kind is still a failure: that message was never delivered.
  await recordDelivery('reminder', 'failed');
  assert.equal((await health()).body.integrations.email, 'failing');

  await recordDelivery('reminder', 'sent');
  assert.equal((await health()).body.integrations.email, 'enabled');
});

test('a disabled Integration is disabled even when its provider name has failed rows', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  // Google Calendar is configured off in this file, so nothing is attempted against it — a leftover
  // failure from a previous configuration must not turn it into "failing".
  await recordProviderState(appointmentId, 'google', 'failed');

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
