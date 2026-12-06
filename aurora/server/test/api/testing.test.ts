// S2 (Integrations) meets the admin test console: the real routes over a real database, with each
// provider's own injection seam standing in for the network.
//
// What this file is really holding in place is a separation: a probe talks to a provider directly, so
// it records itself in `probe_objects` and nowhere else — `provider_states` and `deliveries` stay empty
// — because those two tables are the record of the clinic's real work. The health report reads all
// three, so a probe is visible as the newest attempt at its Integration (a failed probe is `failing`
// the moment it is fired), while a probe can never invent a booking or a message.
//
// Every provider is injected before a request can reach one: the CalDAV transport, the Google calls and
// the email transport all start as functions that throw, so a test that forgets to inject a fake fails
// loudly instead of opening a socket.
//
// One file, one database: several tests leave probe rows behind, so every assertion counts rows before
// and after its own work rather than assuming the table is empty.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { useTestApi } from '../harness.ts';
import { fakeCalDavServer } from '../support/fake-caldav.ts';
import { fakeEmailTransport } from '../support/fake-email.ts';
import { bearer, seedClinic, type Account } from '../support/clinic.ts';
// Type-only, so nothing here runs before the harness has set DATABASE_URL.
import type { CalDavTransport } from '../../src/integrations/calendar/caldav.ts';
import type { GoogleProbeEvents } from '../../src/routes/testing.ts';

// All three Integrations enabled, because the console's whole job is probing them. Configuration is
// read once, when the app's modules load, so the enabled blocks have to be in place before that happens.
const api = await useTestApi({
  env: {
    GOOGLE_CALENDAR_ID: 'clinic-calendar@example.test',
    GOOGLE_CREDENTIALS_FILE: 'a-key-file-no-test-ever-reads.json',
    BAIKAL_URL: 'https://dav.example.test/dav.php',
    BAIKAL_USERNAME: 'aurora-writer',
    BAIKAL_PASSWORD: 'a-password-no-test-ever-sends',
    BAIKAL_CALENDAR_PATH: 'calendars/aurora/default',
    RESEND_API_KEY: 're_a_key_no_test_ever_sends',
    EMAIL_FROM: 'clinic@example.test',
  },
});

const { useCalDavTransport } = await import('../../src/integrations/calendar/baikal.ts');
const { useEmailTransport } = await import('../../src/integrations/email/seam.ts');
const { useGoogleProbeEvents, sweepExpiredProbes } = await import('../../src/routes/testing.ts');
const { config } = await import('../../src/config.ts');

const CLINIC = await seedClinic(api);

/** The path the fake CalDAV server holds one probe's object at. */
const baikalPath = (probeId: number) => `/dav.php/calendars/aurora/default/aurora-probe-${probeId}.ics`;

// The default for every test: no provider anywhere.
const offlineCalDav: CalDavTransport = async () => {
  throw new Error('no CalDAV fake was injected for this test');
};
const offlineGoogle: GoogleProbeEvents = {
  async insert() {
    throw new Error('no Google Calendar fake was injected for this test');
  },
  async remove() {
    throw new Error('no Google Calendar fake was injected for this test');
  },
};

beforeEach(() => {
  useCalDavTransport(offlineCalDav);
  useGoogleProbeEvents(offlineGoogle);
  useEmailTransport(null); // an enabled email block builds a real Resend transport at import; discard it
});

// ---- helpers ------------------------------------------------------------------------------------

/** A Google Calendar that is not Google: it records what the route asked it to insert and remove. */
function fakeGoogleEvents(identity = 'google-probe-event-1') {
  const inserted: { summary: string; description: string; start: string; end: string }[] = [];
  const removed: string[] = [];
  const fake = {
    inserted,
    removed,
    failure: null as string | null,
    events: {
      async insert(event: { summary: string; description: string; start: string; end: string }) {
        inserted.push(event);
        if (fake.failure) throw new Error(fake.failure);
        return identity;
      },
      async remove(eventId: string) {
        removed.push(eventId);
        if (fake.failure) throw new Error(fake.failure);
      },
    } satisfies GoogleProbeEvents,
  };
  return fake;
}

function fire(integration: string, extra: Record<string, unknown> = {}, account: Account = CLINIC.admin) {
  return api.request.post('/api/testing/probes').set(bearer(account)).send({ integration, ...extra });
}

const list = (account: Account = CLINIC.admin) => api.request.get('/api/testing/probes').set(bearer(account));

const remove = (probeId: number | string, account: Account = CLINIC.admin) =>
  api.request.delete(`/api/testing/probes/${probeId}`).set(bearer(account));

interface ProbeRow {
  probe_id: number;
  integration: string;
  external_identity: string | null;
  outcome: string;
  error: string | null;
  expires_at: string;
  deleted_at: string | null;
}

/** One probe's row, so an assertion never depends on how many probes the file has made. */
async function probeRow(probeId: number): Promise<ProbeRow> {
  const { rows } = await api.query<ProbeRow>(
    `SELECT probe_id, integration, external_identity, outcome, error, expires_at, deleted_at
       FROM probe_objects WHERE probe_id = $1`,
    [probeId],
  );
  assert.equal(rows.length, 1, `probe ${probeId} must have exactly one row`);
  return rows[0];
}

async function probeCount(): Promise<number> {
  const { rows } = await api.query<{ n: number }>('SELECT count(*)::int AS n FROM probe_objects');
  return rows[0].n;
}

/** How many rows the health report's evidence tables hold. Probes must never add to either. */
async function healthEvidenceRows() {
  const states = await api.query<{ n: number }>('SELECT count(*)::int AS n FROM provider_states');
  const emails = await api.query<{ n: number }>('SELECT count(*)::int AS n FROM deliveries');
  return { providerStates: states.rows[0].n, deliveries: emails.rows[0].n };
}

/** The health report's three Integration states. */
async function healthStates() {
  const res = await api.request.get('/api/health');
  assert.equal(res.status, 200);
  return (res.body as { integrations: Record<'googleCalendar' | 'baikal' | 'email', string> }).integrations;
}

// ---- authentication and the role gate -----------------------------------------------------------

test('every route under /api/testing needs a token', async () => {
  for (const response of [
    await api.request.post('/api/testing/probes').send({ integration: 'baikal' }),
    await api.request.get('/api/testing/probes'),
    await api.request.delete('/api/testing/probes/1'),
  ]) {
    assert.equal(response.status, 401);
    assert.deepEqual(response.body, { error: 'Please log in first' });
  }
});

test('a non-admin is refused, whatever else their role can do', async () => {
  for (const account of [CLINIC.dentist, CLINIC.receptionist, CLINIC.patient]) {
    for (const response of [await fire('baikal', {}, account), await list(account), await remove(1, account)]) {
      assert.equal(response.status, 403, `${account.role} must not reach the test console`);
      assert.deepEqual(response.body, { error: 'You are not allowed to do this' });
    }
  }
});

// ---- one successful probe per Integration --------------------------------------------------------

test('a Baikal probe writes one .ics object under a deterministic name and reports its path', async () => {
  const server = fakeCalDavServer();
  useCalDavTransport(server.transport);

  const response = await fire('baikal');

  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.integration, 'baikal');
  const probeId = response.body.probeId as number;
  const path = baikalPath(probeId);

  assert.equal(response.body.detail, path, 'the detail is the calendar path an operator looks for');
  const object = server.bodyAt(path);
  assert.ok(object !== null, 'the object is on the server');
  assert.match(object, new RegExp(`UID:aurora-probe-${probeId}@aurora.local`), 'a retry cannot duplicate it');
  assert.match(object, /SUMMARY:Aurora probe — safe to delete/);
  assert.match(object, /Fired from the Aurora test console by Ada Admin/);
  assert.match(object, /DTSTART:\d{8}T\d{6}Z/);

  const stored = JSON.parse((await probeRow(probeId)).external_identity ?? 'null') as { path: string; etag: string };
  assert.equal(stored.path, path);
  assert.equal(typeof stored.etag, 'string', 'the ETag is recorded, not just the path');
  assert.notEqual(stored.etag, '');

  const secondsLeft = Math.round((Date.parse(response.body.expiresAt) - Date.now()) / 1000);
  assert.ok(secondsLeft > 55 && secondsLeft <= 60, `expiresAt must be about a minute out, got ${secondsLeft}s`);
});

test('a Google Calendar probe inserts one event that names the admin, and reports the event id', async () => {
  const google = fakeGoogleEvents('google-event-77');
  useGoogleProbeEvents(google.events);

  const response = await fire('google');

  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.detail, 'google-event-77');

  assert.equal(google.inserted.length, 1);
  const [event] = google.inserted;
  assert.equal(event.summary, 'Aurora probe — safe to delete');
  assert.match(event.description, /Ada Admin/);
  assert.match(event.description, /Safe to delete/);
  // The slot is clinic wall clock, in the shape an appointment's event is sent in.
  assert.match(event.start, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
  assert.ok(event.end > event.start, 'the event ends after it starts');

  const row = await probeRow(response.body.probeId as number);
  assert.equal(row.outcome, 'active');
  assert.equal(row.external_identity, 'google-event-77');
});

test('a Resend probe sends one message to the address given and reports the provider id', async () => {
  const email = fakeEmailTransport('resend-probe-1');
  useEmailTransport(email);

  const response = await fire('resend', { email: 'ada.admin@example.com' });

  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.detail, 'resend-probe-1');

  assert.equal(email.sent.length, 1);
  assert.equal(email.sent[0].to, 'ada.admin@example.com');
  assert.equal(email.sent[0].subject, 'Aurora probe');
  assert.match(email.sent[0].text, /Ada Admin/);

  const row = await probeRow(response.body.probeId as number);
  assert.equal(row.integration, 'resend');
  assert.equal(row.outcome, 'active');
  assert.equal(row.external_identity, 'resend-probe-1');
});

// ---- a provider that refuses is a diagnostic, not a server error ---------------------------------

test('a provider failure answers 200 with its reason verbatim, and is recorded as failed', async () => {
  const email = fakeEmailTransport();
  email.failure = 'Resend refused the message (401): API key is invalid';
  useEmailTransport(email);

  const response = await fire('resend', { email: 'ada.admin@example.com' });

  assert.equal(response.status, 200, 'a probe that fails is a successful diagnostic');
  assert.equal(response.body.ok, false);
  assert.equal(response.body.detail, null);
  assert.equal(response.body.error, 'Resend refused the message (401): API key is invalid');

  const row = await probeRow(response.body.probeId as number);
  assert.equal(row.outcome, 'failed');
  assert.equal(row.error, 'Resend refused the message (401): API key is invalid');
  assert.equal(row.external_identity, null);
});

test('a provider that never answers is bounded, not waited on', async () => {
  // The console's own bound is two seconds; a transport that never settles must not hold the request.
  useEmailTransport({ name: 'hang', send: () => new Promise(() => {}) });

  const started = Date.now();
  const response = await fire('resend', { email: 'ada.admin@example.com' });
  const elapsed = Date.now() - started;

  assert.equal(response.status, 200);
  assert.equal(response.body.ok, false);
  assert.match(response.body.error, /did not answer within 2000ms/);
  assert.ok(elapsed < 5_000, `the request must be bounded, took ${elapsed}ms`);
});

// ---- the states that are refused before any provider is called -----------------------------------

test('an Integration that is disabled is a 409 that names its block', async () => {
  const integrations = config.integrations as Record<string, string>;
  const before = await probeCount();

  const originalBaikal = integrations.baikal;
  integrations.baikal = 'disabled';
  try {
    const response = await fire('baikal');
    assert.equal(response.status, 409);
    assert.match(response.body.error, /baikal/);
    assert.match(response.body.error, /disabled/);
    assert.equal(await probeCount(), before, 'nothing is recorded when nothing was attempted');
  } finally {
    integrations.baikal = originalBaikal;
  }

  const email = fakeEmailTransport();
  useEmailTransport(email);
  const originalEmail = integrations.email;
  integrations.email = 'disabled';
  try {
    const response = await fire('resend', { email: 'ada.admin@example.com' });
    assert.equal(response.status, 409);
    assert.match(response.body.error, /email/);
    assert.equal(email.sent.length, 0, 'a disabled Integration is never called');
  } finally {
    integrations.email = originalEmail;
  }
});

test('the request is validated before a provider is touched', async () => {
  const server = fakeCalDavServer();
  useCalDavTransport(server.transport);
  const email = fakeEmailTransport();
  useEmailTransport(email);
  const before = await probeCount();

  const cases: { body: Record<string, unknown>; expected: RegExp }[] = [
    { body: {}, expected: /integration must be one of: google, baikal, resend/ },
    { body: { integration: 'outlook' }, expected: /integration must be one of: google, baikal, resend/ },
    { body: { integration: 'resend' }, expected: /email must be the address/ },
    { body: { integration: 'resend', email: 'not-an-address' }, expected: /email must be the address/ },
  ];
  for (const { body, expected } of cases) {
    const response = await api.request.post('/api/testing/probes').set(bearer(CLINIC.admin)).send(body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.match(response.body.error, expected);
  }

  assert.equal(server.requests.length, 0);
  assert.equal(email.sent.length, 0);
  assert.equal(await probeCount(), before, 'a rejected request records nothing');
});

// ---- deletion -----------------------------------------------------------------------------------

test('delete now removes the object, is idempotent, and an unknown id is a 404', async () => {
  const server = fakeCalDavServer();
  useCalDavTransport(server.transport);
  const created = await fire('baikal');
  const probeId = created.body.probeId as number;
  const path = baikalPath(probeId);
  assert.ok(server.objects.has(path));

  const first = await remove(probeId);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { probeId, integration: 'baikal', outcome: 'deleted', ok: true, detail: path });
  assert.equal(server.objects.has(path), false, 'the object is gone from the calendar');
  assert.deepEqual(
    server.requests.filter((request) => request.method === 'DELETE').map((request) => new URL(request.url).pathname),
    [path],
    'exactly one delete, sent to the recorded path',
  );

  const row = await probeRow(probeId);
  assert.equal(row.outcome, 'deleted');
  assert.notEqual(row.deleted_at, null);
  assert.notEqual(row.external_identity, null, 'the identity is kept: it is the record of what was made');

  // Pressing the button twice is the same answer as pressing it once, and asks no provider again.
  const requestsBefore = server.requests.length;
  const second = await remove(probeId);
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, first.body);
  assert.equal(server.requests.length, requestsBefore, 'an already-deleted probe must not reach the provider');

  for (const id of [999_999, 'not-a-number', 0]) {
    const missing = await remove(id);
    assert.equal(missing.status, 404, `id ${id}`);
    assert.deepEqual(missing.body, { error: 'Probe not found' });
  }
});

test('an email probe has nothing to delete, and deleting it is still a 200', async () => {
  const email = fakeEmailTransport('resend-probe-2');
  useEmailTransport(email);
  const created = await fire('resend', { email: 'ada.admin@example.com' });

  const response = await remove(created.body.probeId as number);

  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.outcome, 'deleted');
  assert.equal(response.body.detail, 'resend-probe-2');
  assert.equal((await probeRow(created.body.probeId as number)).outcome, 'deleted');
});

test('a delete the provider refuses is reported, and leaves the probe due for the sweep', async () => {
  const server = fakeCalDavServer();
  useCalDavTransport(server.transport);
  const created = await fire('baikal');
  const probeId = created.body.probeId as number;

  useCalDavTransport(async () => {
    throw new Error('Baikal answered 500 to DELETE');
  });
  const response = await remove(probeId);

  assert.equal(response.status, 200);
  assert.equal(response.body.ok, false);
  assert.equal(response.body.error, 'Baikal answered 500 to DELETE');
  const row = await probeRow(probeId);
  assert.equal(row.deleted_at, null, 'an object that may still be there is not marked deleted');
});

// ---- the expiry sweep: the guarantee, not the timer ----------------------------------------------

test('the sweep deletes what is past its expiry, through the provider, and marks the row', async () => {
  const server = fakeCalDavServer();
  useCalDavTransport(server.transport);
  const created = await fire('baikal');
  const probeId = created.body.probeId as number;
  const path = baikalPath(probeId);

  // Back-date the deadline, the way a stopped process's timer would: the row is now due.
  await api.query(`UPDATE probe_objects SET expires_at = now() - interval '1 minute' WHERE probe_id = $1`, [probeId]);

  // The exported sweep is the guarantee, so it is driven directly rather than through a request.
  assert.equal(await sweepExpiredProbes(), 1);
  assert.equal(server.objects.has(path), false, 'the object was deleted at the provider');
  assert.deepEqual(
    server.requests.filter((request) => request.method === 'DELETE').map((request) => new URL(request.url).pathname),
    [path],
  );

  const row = await probeRow(probeId);
  assert.equal(row.outcome, 'deleted');
  assert.notEqual(row.deleted_at, null);

  // A second sweep has nothing left to do: the row is marked, so nothing is asked twice.
  const requestsBefore = server.requests.length;
  assert.equal(await sweepExpiredProbes(), 0);
  assert.equal(server.requests.length, requestsBefore);
});

test('every request under /api/testing sweeps first, so a restarted process still cleans up', async () => {
  const server = fakeCalDavServer();
  useCalDavTransport(server.transport);
  const created = await fire('baikal');
  const probeId = created.body.probeId as number;
  const path = baikalPath(probeId);

  await api.query(`UPDATE probe_objects SET expires_at = now() - interval '1 minute' WHERE probe_id = $1`, [probeId]);

  // No call to the sweep here: the GET's own middleware is what has to do it, which is the case a
  // redeploy leaves behind (every timer the previous process set is gone).
  const response = await list();

  assert.equal(response.status, 200);
  assert.equal(server.objects.has(path), false, 'the sweep in front of the request deleted the object');

  const listed = (response.body as { probeId: number; outcome: string; secondsLeft: number; detail: string }[]).find(
    (probe) => probe.probeId === probeId,
  );
  assert.ok(listed, 'the probe is still listed: it is recent, and its record is what the operator reads');
  assert.equal(listed.outcome, 'deleted');
  assert.equal(listed.secondsLeft, 0);
  assert.equal(listed.detail, path);
});

test('the list is the last 15 minutes, newest first, and counts down what is still live', async () => {
  const server = fakeCalDavServer();
  useCalDavTransport(server.transport);
  const first = await fire('baikal');
  const second = await fire('baikal');

  const response = await list();
  assert.equal(response.status, 200);
  const probes = response.body as { probeId: number; secondsLeft: number; outcome: string; integration: string }[];
  const mine = [first.body.probeId as number, second.body.probeId as number];
  const ids = probes.map((probe) => probe.probeId);
  assert.ok(ids.indexOf(mine[1]) < ids.indexOf(mine[0]), 'newest first');

  // Just this test's two probes: earlier tests left rows behind in the same 15-minute window.
  const ours = probes.filter((probe) => mine.includes(probe.probeId));
  assert.equal(ours.length, 2);
  for (const probe of ours) {
    assert.equal(probe.outcome, 'active');
    assert.equal(probe.integration, 'baikal');
    assert.ok(
      probe.secondsLeft > 0 && probe.secondsLeft <= 60,
      `secondsLeft should be about a minute, got ${probe.secondsLeft}`,
    );
  }

  // A probe older than the window drops out of the list without being deleted.
  await api.query(`UPDATE probe_objects SET created_at = now() - interval '20 minutes' WHERE probe_id = $1`, [
    first.body.probeId,
  ]);
  const narrowed = (await list()).body as { probeId: number }[];
  assert.equal(
    narrowed.some((probe) => probe.probeId === first.body.probeId),
    false,
  );
  assert.equal(
    narrowed.some((probe) => probe.probeId === second.body.probeId),
    true,
  );
});

// ---- the property this whole table exists for ----------------------------------------------------

test('a probe writes probe_objects only, and health reads it as the newest attempt', async () => {
  const evidenceBefore = await healthEvidenceRows();
  const probesBefore = await probeCount();

  // A probe that reached the provider: the newest attempt at baikal is one that worked, and it wrote
  // nothing where the clinic's real work records itself.
  const server = fakeCalDavServer();
  useCalDavTransport(server.transport);
  assert.equal((await fire('baikal')).body.ok, true);
  assert.equal((await healthStates()).baikal, 'enabled');

  // A probe the provider refused is the newest attempt now — and a diagnostic that cannot reach the
  // provider is exactly what `failing` means, which is why it is visible the moment it is fired.
  useCalDavTransport(async () => {
    throw new Error('Baikal answered 401 to PUT');
  });
  assert.equal((await fire('baikal')).body.ok, false);
  assert.equal((await healthStates()).baikal, 'failing');

  // The next success clears it, without anyone resetting a flag.
  useCalDavTransport(server.transport);
  assert.equal((await fire('baikal')).body.ok, true);
  assert.equal((await healthStates()).baikal, 'enabled');

  // The email Integration is recorded under the probe table's `resend` name, and answers the same way.
  const email = fakeEmailTransport('resend-probe-3');
  useEmailTransport(email);
  assert.equal((await fire('resend', { email: 'ada.admin@example.com' })).body.ok, true);
  assert.equal((await healthStates()).email, 'enabled');
  email.failure = 'Resend refused the message (401): API key is invalid';
  assert.equal((await fire('resend', { email: 'ada.admin@example.com' })).body.ok, false);
  assert.equal((await healthStates()).email, 'failing');

  // The separation this test exists for: five probes, not one row in either table real work writes.
  assert.deepEqual(
    await healthEvidenceRows(),
    { providerStates: 0, deliveries: 0 },
    'probes write probe_objects only: no Provider State and no Delivery row',
  );
  assert.deepEqual(await healthEvidenceRows(), evidenceBefore);

  // The probes themselves were recorded, so the difference is the table, not the bookkeeping.
  assert.equal(await probeCount(), probesBefore + 5);
});
