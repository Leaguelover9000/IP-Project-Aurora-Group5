// S1 (Calendar fan-out): the command surface over a provider registry, driven by a fake provider.
//
// Every assertion is about something observable from outside the seam: the Provider State row the
// command left behind, the calls the fake provider recorded, and whether the command threw. Nothing
// here asserts that a private function was called, and nothing reaches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { useTestApi } from '../harness.ts';
import { fakeProvider } from '../support/fake-provider.ts';
import { seedAppointment, seedClinic, SLOT_DATE, SLOT_END, SLOT_START } from '../support/clinic.ts';

const api = await useTestApi();
const { createCalendarSeam } = await import('../../src/integrations/calendar/seam.ts');
const { googleCalendarProvider } = await import('../../src/integrations/calendar/google.ts');

const clinic = await seedClinic(api);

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

// What Provider State says at the moment the provider is being called.
async function stateWhileCalled(appointmentId: number, provider: string) {
  const { rows } = await api.query<{ state: string }>(
    `SELECT state FROM provider_states WHERE appointment_id = $1 AND provider = $2`,
    [appointmentId, provider],
  );
  return rows[0]?.state ?? 'no row';
}

/** The clinic statuses itself, for a test that needs an appointment to stop going ahead. */
async function forceStatus(appointmentId: number, status: string) {
  await api.query(`UPDATE appointments SET status = $2::appointment_status WHERE appointment_id = $1`, [
    appointmentId,
    status,
  ]);
}

test('booking records a created Provider State with the external identity the provider returned', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const seen: string[] = [];
  const google = fakeProvider('google', {
    identity: 'google-event-9',
    observe: async () => void seen.push(await stateWhileCalled(appointmentId, 'google')),
  });

  await createCalendarSeam([google]).booked(facts(appointmentId));

  // The provider was called with the appointment, and the row already said "pending" by then.
  assert.deepEqual(google.calls, [{ command: 'create', appointment: facts(appointmentId) }]);
  assert.deepEqual(seen, ['pending']);

  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'google', state: 'created', external_identity: 'google-event-9', last_error: null },
  ]);
});

test('a provider failure is recorded as failed with its reason, and the command does not throw', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const google = fakeProvider('google');
  google.failures.create = 'Google Calendar said 503';

  await assert.doesNotReject(createCalendarSeam([google]).booked(facts(appointmentId)));

  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'google', state: 'failed', external_identity: null, last_error: 'Google Calendar said 503' },
  ]);
});

test('cancelling removes the external event and records it as deleted', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const seen: string[] = [];
  const google = fakeProvider('google', {
    identity: 'google-event-9',
    observe: async () => void seen.push(await stateWhileCalled(appointmentId, 'google')),
  });
  const seam = createCalendarSeam([google]);

  await seam.booked(facts(appointmentId));
  await seam.cancelled(appointmentId);

  assert.deepEqual(google.calls.slice(1), [{ command: 'remove', identity: 'google-event-9' }]);
  // At the moment each call was made, the row was already "pending": the state is left before the
  // provider is asked, so a provider that never answers still leaves evidence of the attempt.
  assert.deepEqual(seen, ['pending', 'pending']);
  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'google', state: 'deleted', external_identity: 'google-event-9', last_error: null },
  ]);
});

test('a failing removal is recorded as failed, keeps the identity, and the command stays due', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const google = fakeProvider('google', { identity: 'google-event-9' });
  const seam = createCalendarSeam([google]);

  await seam.booked(facts(appointmentId));
  google.failures.remove = 'Google Calendar said 410';

  await assert.doesNotReject(seam.cancelled(appointmentId));

  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'google', state: 'failed', external_identity: 'google-event-9', last_error: 'Google Calendar said 410' },
  ]);
});

test('a removal recorded as deleted is never re-issued: the next lifecycle change is a no-op', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const google = fakeProvider('google', { identity: 'google-event-9' });
  const seam = createCalendarSeam([google]);

  await seam.booked(facts(appointmentId));
  await seam.completed(appointmentId); // In Progress: the event is removed

  // A provider that answers 410 to a second delete. The ordinary progression In Progress -> Done
  // asks for the removal again, and `deleted` is never left, so it must not reach the provider.
  google.failures.remove = 'Google Calendar said 410 Gone';
  await assert.doesNotReject(seam.completed(appointmentId));

  assert.deepEqual(google.calls.slice(1), [{ command: 'remove', identity: 'google-event-9' }]);
  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'google', state: 'deleted', external_identity: 'google-event-9', last_error: null },
  ]);
});

test('a failed removal is retried on the next lifecycle change and settles on success', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const google = fakeProvider('google', { identity: 'google-event-9' });
  const seam = createCalendarSeam([google]);

  await seam.booked(facts(appointmentId));
  google.failures.remove = 'Google Calendar said 503';
  await seam.cancelled(appointmentId);
  google.failures.remove = null;
  await seam.completed(appointmentId);

  assert.deepEqual(google.calls.slice(1), [
    { command: 'remove', identity: 'google-event-9' },
    { command: 'remove', identity: 'google-event-9' },
  ]);
  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'google', state: 'deleted', external_identity: 'google-event-9', last_error: null },
  ]);
});

test('a failed provider is retried on the next touch, and success clears the error', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const google = fakeProvider('google', { identity: 'google-event-9' });
  const seam = createCalendarSeam([google]);

  google.failures.create = 'Google Calendar said 503';
  await seam.booked(facts(appointmentId));
  google.failures.create = null;
  await seam.booked(facts(appointmentId));

  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'google', state: 'created', external_identity: 'google-event-9', last_error: null },
  ]);
});

test('an appointment with no external record is a normal state: no provider call, no row', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const google = fakeProvider('google');
  const seam = createCalendarSeam([google]);

  await seam.cancelled(appointmentId);
  await seam.cancelled(appointmentId);

  assert.deepEqual(google.calls, []);
  assert.deepEqual(await providersRows(appointmentId), []);
});

test('an appointment that carries a legacy google_event_id is still removable', async () => {
  const appointmentId = await seedAppointment(api, clinic, { google_event_id: 'legacy-event-42' });
  const google = fakeProvider('google', {
    appointmentIdentity: {
      async read(id) {
        const { rows } = await api.query<{ google_event_id: string | null }>(
          `SELECT google_event_id FROM appointments WHERE appointment_id = $1`,
          [id],
        );
        return rows[0]?.google_event_id ?? null;
      },
      async write(id, identity) {
        await api.query(`UPDATE appointments SET google_event_id = $2 WHERE appointment_id = $1`, [id, identity]);
      },
    },
  });

  await createCalendarSeam([google]).cancelled(appointmentId);

  assert.deepEqual(google.calls, [{ command: 'remove', identity: 'legacy-event-42' }]);
  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'google', state: 'deleted', external_identity: 'legacy-event-42', last_error: null },
  ]);

  // The Google column is still the adapter's own record; nothing clears it.
  const { rows } = await api.query<{ google_event_id: string | null }>(
    `SELECT google_event_id FROM appointments WHERE appointment_id = $1`,
    [appointmentId],
  );
  assert.equal(rows[0].google_event_id, 'legacy-event-42');
});

test('the Google adapter reads the legacy event-id column and is named after its binding', async () => {
  const appointmentId = await seedAppointment(api, clinic, { google_event_id: 'legacy-event-7' });
  const google = googleCalendarProvider();

  assert.equal(google.name, 'google');
  assert.equal(await google.appointmentIdentity?.read(appointmentId), 'legacy-event-7');
});

test('a completed appointment removes the event through the same command surface', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const google = fakeProvider('google', { identity: 'google-event-9' });
  const seam = createCalendarSeam([google]);

  await seam.booked(facts(appointmentId));
  await seam.completed(appointmentId);

  assert.deepEqual(google.calls.slice(1), [{ command: 'remove', identity: 'google-event-9' }]);
  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'google', state: 'deleted', external_identity: 'google-event-9', last_error: null },
  ]);
});

test('one provider failing leaves the next provider unaffected', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const broken = fakeProvider('broken');
  broken.failures.create = 'connection refused';
  const baikal = fakeProvider('baikal', { identity: 'caldav-1.ics' });

  await createCalendarSeam([broken, baikal]).booked(facts(appointmentId));

  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'baikal', state: 'created', external_identity: 'caldav-1.ics', last_error: null },
    { provider: 'broken', state: 'failed', external_identity: null, last_error: 'connection refused' },
  ]);
});

// --- `deleted` means the object is gone, never "the command stopped being due" --------------------
//
// A create re-issued for an appointment that has since stopped going ahead is not wanted any more. If
// this calendar never got an object, settling the row to `deleted` is exactly true. If it *did* get
// one, saying so while the event is still there would be a lie — and since `deleted` is never left,
// nothing would ever remove it again.

test('an appointment that stopped going ahead after a create has its event removed', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const google = fakeProvider('google', { identity: 'google-event-9' });
  const seam = createCalendarSeam([google]);

  await seam.booked(facts(appointmentId));
  await forceStatus(appointmentId, 'Cancelled');
  await seam.booked(facts(appointmentId)); // the next touch: the create is not due any more

  // The event the first command really created was removed, and only then was the row settled.
  assert.deepEqual(google.calls.slice(1), [{ command: 'remove', identity: 'google-event-9' }]);
  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'google', state: 'deleted', external_identity: 'google-event-9', last_error: null },
  ]);
});

test('a removal that fails there is recorded failed with its reason, so the row stays due', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const google = fakeProvider('google', { identity: 'google-event-9' });
  const seam = createCalendarSeam([google]);

  await seam.booked(facts(appointmentId));
  await forceStatus(appointmentId, 'Cancelled');

  google.failures.remove = 'Google Calendar said 503';
  await assert.doesNotReject(seam.booked(facts(appointmentId)));

  // Not `deleted`: the object is still out there, and the recorded identity keeps the removal due.
  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'google', state: 'failed', external_identity: 'google-event-9', last_error: 'Google Calendar said 503' },
  ]);

  // The next removal re-issues it — the row is due, not falsely settled.
  google.failures.remove = null;
  await seam.completed(appointmentId);

  assert.deepEqual(google.calls.slice(1), [
    { command: 'remove', identity: 'google-event-9' },
    { command: 'remove', identity: 'google-event-9' },
  ]);
  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'google', state: 'deleted', external_identity: 'google-event-9', last_error: null },
  ]);
});

test('an appointment that stopped going ahead before anything was created settles deleted, no call', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const google = fakeProvider('google', { identity: 'google-event-9' });
  google.failures.create = 'Google Calendar said 503';
  const seam = createCalendarSeam([google]);

  await seam.booked(facts(appointmentId)); // nothing was created, and nothing was recorded
  await forceStatus(appointmentId, 'Cancelled');
  google.failures.create = null;
  await seam.booked(facts(appointmentId));

  // There is no identity, so there is nothing to remove: `deleted` is true as written.
  assert.deepEqual(google.calls, [{ command: 'create', appointment: facts(appointmentId) }]);
  assert.deepEqual(await providersRows(appointmentId), [
    { provider: 'google', state: 'deleted', external_identity: null, last_error: null },
  ]);
});
