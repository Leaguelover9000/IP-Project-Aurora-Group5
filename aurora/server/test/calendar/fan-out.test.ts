// S1 (Calendar fan-out), part two: one command, every configured provider, each inside its own
// time bound and the whole fan-out inside one budget.
//
// The assertions are about what an operator or a client can observe: the calls the fake providers
// recorded, the Provider State rows, the HTTP response and how long it took. Nothing here asserts
// that a private function was called, and nothing reaches the network — a provider that "hangs" is a
// fake whose promise is deliberately never settled.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { useTestApi } from '../harness.ts';
import { fakeProvider } from '../support/fake-provider.ts';
import { bearer, seedAppointment, seedClinic, SLOT_DATE, SLOT_END, SLOT_START } from '../support/clinic.ts';

const api = await useTestApi();
const {
  createCalendarSeam,
  configuredProviders,
  useCalendarProviders,
  PROVIDER_ATTEMPT_TIMEOUT_MS,
  EXTERNAL_WORK_BUDGET_MS,
} = await import('../../src/integrations/calendar/seam.ts');

const clinic = await seedClinic(api);

// Slack for the database round trips around the bounds, never for the bound itself: a test that
// needed more than this to pass would mean the fan-out is not bounded the way it claims.
const SLACK_MS = 800;

beforeEach(() => useCalendarProviders([]));

// The facts a calendar needs, written by hand rather than read out of the database, so the expected
// payload is independent of the code under test.
function facts(appointmentId: number) {
  return {
    appointmentId,
    date: SLOT_DATE,
    startTime: SLOT_START,
    endTime: SLOT_END,
    patientName: 'Pia Patient',
    patientPhone: '+63 917 000 0000',
    doctorName: 'Dr. Dela Cruz',
    serviceName: 'Teeth Cleaning',
  };
}

async function providersRows(appointmentId: number) {
  const { rows } = await api.query<{
    provider: string;
    state: string;
    external_identity: string | null;
    last_error: string | null;
  }>(
    `SELECT provider, state, external_identity, last_error FROM provider_states
     WHERE appointment_id = $1 ORDER BY provider`,
    [appointmentId],
  );
  return rows;
}

async function forceStatus(appointmentId: number, status: string) {
  await api.query(`UPDATE appointments SET status = $2::appointment_status WHERE appointment_id = $1`, [
    appointmentId,
    status,
  ]);
}

/** The number of milliseconds named in a "did not answer within Nms" reason. */
function boundInReason(lastError: string | null): number {
  const match = /within (\d+)ms/.exec(lastError ?? '');
  assert.ok(match, `the recorded reason should name its bound, but it is: ${lastError}`);
  return Number(match[1]);
}

test('with both configured, a booking reaches both calendars and both record it', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const google = fakeProvider('google', { identity: 'google-event-1' });
  const baikal = fakeProvider('baikal', { identity: '/calendars/aurora/appointment-1.ics' });

  await createCalendarSeam([google, baikal]).booked(facts(appointmentId));

  assert.deepEqual(google.calls, [{ command: 'create', appointment: facts(appointmentId) }]);
  assert.deepEqual(baikal.calls, [{ command: 'create', appointment: facts(appointmentId) }]);
  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'baikal', state: 'created', external_identity: '/calendars/aurora/appointment-1.ics', last_error: null },
    { provider: 'google', state: 'created', external_identity: 'google-event-1', last_error: null },
  ]);
});

test('with both configured, completion and a dentist deletion reach both calendars', async () => {
  const completed = await seedAppointment(api, clinic);
  const firstGone = await seedAppointment(api, clinic);
  const secondGone = await seedAppointment(api, clinic);
  const providers = [
    fakeProvider('google', { identity: 'google-event-1' }),
    fakeProvider('baikal', { identity: '/calendars/aurora/appointment-1.ics' }),
  ];
  const seam = createCalendarSeam(providers);
  const [google, baikal] = providers;

  for (const appointmentId of [completed, firstGone, secondGone]) await seam.booked(facts(appointmentId));
  await seam.completed(completed);
  await seam.dentistDeleted([firstGone, secondGone]);

  // Three creates and three removals each: every command reached every configured calendar.
  assert.equal(google.calls.filter((call) => call.command === 'remove').length, 3);
  assert.equal(baikal.calls.filter((call) => call.command === 'remove').length, 3);
  for (const appointmentId of [completed, firstGone, secondGone]) {
    assert.deepEqual(
      (await providersRows(appointmentId)).map((row) => [row.provider, row.state]),
      [
        ['baikal', 'deleted'],
        ['google', 'deleted'],
      ],
    );
  }
});

test('with one configured, only that one is called and the absent provider gets no row at all', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const baikal = fakeProvider('baikal', { identity: '/calendars/aurora/appointment-1.ics' });
  const seam = createCalendarSeam([baikal]);

  await seam.booked(facts(appointmentId));
  await seam.cancelled(appointmentId);

  assert.deepEqual(baikal.calls, [
    { command: 'create', appointment: facts(appointmentId) },
    { command: 'remove', identity: '/calendars/aurora/appointment-1.ics' },
  ]);
  // No row for Google: an unconfigured provider was never asked, so there is nothing to report and
  // nothing to record. A `failed` row here would invent an outage that never happened.
  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'baikal', state: 'deleted', external_identity: '/calendars/aurora/appointment-1.ics', last_error: null },
  ]);
});

test('with no calendar configured, every command is a quiet no-op', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const seam = createCalendarSeam([]);

  await assert.doesNotReject(seam.booked(facts(appointmentId)));
  await assert.doesNotReject(seam.cancelled(appointmentId));
  await assert.doesNotReject(seam.completed(appointmentId));
  await assert.doesNotReject(seam.dentistDeleted([appointmentId]));

  assert.deepEqual(await providersRows(appointmentId), []);
});

test('the process registry is empty when nothing is configured: normal outside production', () => {
  // The refusal in production is configuration's own rule and is proved at S6
  // (test/config/configuration.test.ts). What is checked here is the other half of it: the seam
  // built from that configuration fans out to nobody rather than to a placeholder provider.
  assert.equal(process.env.NODE_ENV, 'test');
  assert.deepEqual(configuredProviders(), []);
});

test('a provider that throws synchronously leaves the other unaffected', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const throwing = fakeProvider('google', { failureMode: 'throw' });
  throwing.failures.create = 'TypeError: cannot read properties of undefined';
  const baikal = fakeProvider('baikal', { identity: '/calendars/aurora/appointment-1.ics' });

  await assert.doesNotReject(createCalendarSeam([throwing, baikal]).booked(facts(appointmentId)));

  assert.equal(baikal.calls.length, 1);
  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'baikal', state: 'created', external_identity: '/calendars/aurora/appointment-1.ics', last_error: null },
    { provider: 'google', state: 'failed', external_identity: null, last_error: 'TypeError: cannot read properties of undefined' },
  ]);
});

test('a provider whose promise rejects leaves the other unaffected', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const rejecting = fakeProvider('baikal', { failureMode: 'reject' });
  rejecting.failures.create = 'connect ECONNREFUSED';
  const google = fakeProvider('google', { identity: 'google-event-1' });

  await assert.doesNotReject(createCalendarSeam([rejecting, google]).booked(facts(appointmentId)));

  assert.equal(google.calls.length, 1);
  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'baikal', state: 'failed', external_identity: null, last_error: 'connect ECONNREFUSED' },
    { provider: 'google', state: 'created', external_identity: 'google-event-1', last_error: null },
  ]);
});

test('a provider that never answers is bounded, recorded failed, and does not hold the next one', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const hung = fakeProvider('google', { failureMode: 'hang' });
  hung.failures.create = 'the calendar accepted the connection and said nothing';
  const baikal = fakeProvider('baikal', { identity: '/calendars/aurora/appointment-1.ics' });

  const started = performance.now();
  await createCalendarSeam([hung, baikal]).booked(facts(appointmentId));
  const elapsed = performance.now() - started;

  // The hung provider was reached and then abandoned at the per-provider bound; the next provider
  // still ran and still succeeded.
  assert.equal(hung.calls.length, 1);
  assert.equal(baikal.calls.length, 1);
  assert.ok(
    elapsed < PROVIDER_ATTEMPT_TIMEOUT_MS + SLACK_MS,
    `the command should be bounded at ${PROVIDER_ATTEMPT_TIMEOUT_MS}ms, but it took ${Math.round(elapsed)}ms`,
  );

  const rows = await providersRows(appointmentId);
  assert.deepEqual(
    rows.map((row) => [row.provider, row.state]),
    [
      ['baikal', 'created'],
      ['google', 'failed'],
    ],
  );
  // The row says what happened, in the operator's terms: nothing answered within the bound. Leaving
  // it `pending` would leave the answer ambiguous — "still trying", forever.
  const hungRow = rows.find((row) => row.provider === 'google');
  assert.ok(hungRow);
  assert.equal(boundInReason(hungRow.last_error), PROVIDER_ATTEMPT_TIMEOUT_MS);
});

test('two hung providers cannot add up to an unbounded request: the total budget bounds the fan-out', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const google = fakeProvider('google', { failureMode: 'hang' });
  const baikal = fakeProvider('baikal', { failureMode: 'hang' });
  google.failures.create = 'no answer';
  baikal.failures.create = 'no answer';

  const started = performance.now();
  await createCalendarSeam([google, baikal]).booked(facts(appointmentId));
  const elapsed = performance.now() - started;

  // Removing the budget would make this the sum of two full attempts, which is more than the bound.
  assert.ok(
    elapsed < EXTERNAL_WORK_BUDGET_MS + SLACK_MS,
    `the request should be bounded at ${EXTERNAL_WORK_BUDGET_MS}ms, but it took ${Math.round(elapsed)}ms`,
  );
  assert.ok(
    elapsed < 2 * PROVIDER_ATTEMPT_TIMEOUT_MS,
    `the two providers added up to ${Math.round(elapsed)}ms, which is two full attempts`,
  );

  // The budget is what the second provider was given: it inherited only what the first left over,
  // so its recorded bound is smaller than a whole attempt. That is the budget visible in the data,
  // independent of how fast this machine happens to be.
  const rows = await providersRows(appointmentId);
  assert.deepEqual(rows.map((row) => row.state), ['failed', 'failed']);
  const first = rows.find((row) => row.provider === 'google');
  const second = rows.find((row) => row.provider === 'baikal');
  assert.ok(first && second, 'both providers should have a row');
  assert.equal(boundInReason(first.last_error), PROVIDER_ATTEMPT_TIMEOUT_MS);
  const secondBound = boundInReason(second.last_error);
  assert.ok(
    secondBound > 0 && secondBound < PROVIDER_ATTEMPT_TIMEOUT_MS,
    `the second provider should get the rest of the budget, not a whole attempt, but got ${secondBound}ms`,
  );
});

test('a provider the budget never reached is recorded as due rather than falsely failed', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const google = fakeProvider('google', { failureMode: 'hang' });
  google.failures.create = 'no answer';
  const baikal = fakeProvider('baikal', { identity: '/calendars/aurora/appointment-1.ics' });

  // A budget that cannot cover even one whole attempt: the first provider spends all of it.
  await createCalendarSeam([google, baikal], { attemptTimeoutMs: 1_000, budgetMs: 50 }).booked(
    facts(appointmentId),
  );

  // The second provider was never asked, so saying it "failed" would be a lie; saying nothing would
  // leave the command invisible. `pending` is the honest answer: the command is due and untouched.
  assert.deepEqual(baikal.calls, []);
  const rows = await providersRows(appointmentId);
  assert.deepEqual(
    rows.map((row) => [row.provider, row.state]),
    [
      ['baikal', 'pending'],
      ['google', 'failed'],
    ],
  );
  assert.ok(rows[1].last_error?.includes('within 50ms'));
  assert.ok(rows[0].last_error?.includes('budget'), `the reason should name the budget: ${rows[0].last_error}`);
});

test('the bounds are finite, stacked in the right order, and inside the process drain', () => {
  assert.ok(PROVIDER_ATTEMPT_TIMEOUT_MS > 0);
  assert.ok(PROVIDER_ATTEMPT_TIMEOUT_MS < EXTERNAL_WORK_BUDGET_MS);
  // index.ts drains in-flight requests for 10s on shutdown: an external fan-out longer than that
  // would be cut in half by a redeploy rather than finishing.
  assert.ok(EXTERNAL_WORK_BUDGET_MS <= 10_000);
});

test('a booking over HTTP answers within the bound while a provider is still hanging', async () => {
  const booking = await seedClinic(api);
  const hung = fakeProvider('google', { failureMode: 'hang' });
  hung.failures.create = 'no answer';
  useCalendarProviders([hung]);

  const started = performance.now();
  const response = await api.request
    .post('/api/appointments')
    .set(bearer(booking.patient))
    .send({ schedule_id: booking.slot_id, service_id: booking.service_id, reason: 'Routine cleaning' });
  const elapsed = performance.now() - started;

  // The booking committed in the database and answers 201 as it always did; the calendar that never
  // answered is recorded, not waited for.
  assert.equal(response.status, 201);
  assert.equal(response.body.status, 'Pending');
  assert.ok(
    elapsed < PROVIDER_ATTEMPT_TIMEOUT_MS + 2 * SLACK_MS,
    `the booking should answer within the bound, but it took ${Math.round(elapsed)}ms`,
  );
  const rows = await providersRows(response.body.appointment_id);
  assert.deepEqual(
    rows.map((row) => [row.provider, row.state]),
    [['google', 'failed']],
  );
});

test('a failed create is retried on the next touch, and the row moves to created on success', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const google = fakeProvider('google', { identity: 'google-event-1' });
  const baikal = fakeProvider('baikal', { identity: '/calendars/aurora/appointment-1.ics' });
  baikal.failures.create = 'the calendar server was restarting';
  const seam = createCalendarSeam([google, baikal]);

  await seam.booked(facts(appointmentId));
  assert.deepEqual(
    (await providersRows(appointmentId)).map((row) => [row.provider, row.state]),
    [
      ['baikal', 'failed'],
      ['google', 'created'],
    ],
  );

  baikal.failures.create = null;
  await seam.booked(facts(appointmentId));

  assert.equal(baikal.calls.length, 2, 'the recorded failure is due, so the next touch retries it');
  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'baikal', state: 'created', external_identity: '/calendars/aurora/appointment-1.ics', last_error: null },
    { provider: 'google', state: 'created', external_identity: 'google-event-1', last_error: null },
  ]);
});

test('a due create is not retried onto an appointment that has since stopped going ahead', async () => {
  // Cancelled means the event must not exist; In Progress and Done are the completion path, whose
  // command is a removal. A create re-issued for any of them would write an event for a visit that
  // is not going to happen.
  for (const status of ['Cancelled', 'In Progress', 'Done']) {
    const appointmentId = await seedAppointment(api, clinic);
    const google = fakeProvider('google');
    google.failures.create = 'Google Calendar said 503';
    const seam = createCalendarSeam([google]);

    await seam.booked(facts(appointmentId));
    assert.equal(google.calls.length, 1);

    await forceStatus(appointmentId, status);
    google.failures.create = null;
    await seam.booked(facts(appointmentId)); // the next touch: the recorded failure is due again

    assert.equal(google.calls.length, 1, `no create may be re-issued for a ${status} appointment`);
    // Nothing was ever written to this calendar and nothing is due, so the row settles where the
    // state table allows: the external object is gone (it never existed), and it never comes back.
    assert.deepEqual(await providersRows(appointmentId), [
      { provider: 'google', state: 'deleted', external_identity: null, last_error: null },
    ]);
  }
});

test('a create is not re-issued for an appointment whose row says the calendar object is deleted', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const google = fakeProvider('google', { identity: 'google-event-1' });
  const seam = createCalendarSeam([google]);

  await seam.booked(facts(appointmentId));
  await seam.completed(appointmentId);
  await seam.booked(facts(appointmentId));

  // `deleted` is never left: a deleted appointment does not come back onto the calendar.
  assert.deepEqual(google.calls, [
    { command: 'create', appointment: facts(appointmentId) },
    { command: 'remove', identity: 'google-event-1' },
  ]);
  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'google', state: 'deleted', external_identity: 'google-event-1', last_error: null },
  ]);
});
