// S3 (HTTP API) meets S1 (Calendar fan-out) for the two lifecycle moments that used to be silent:
// a visit that starts or ends, and a dentist being deleted.
//
// Every assertion is about something a client or an operator can see: the HTTP response (which must
// be exactly what it was before this change), the calls the fake provider recorded, the Provider
// State rows, and — for ordering — what the database still held while the provider was being called.
// No test reaches a calendar, and nothing asserts that an internal function was called.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { useTestApi } from '../harness.ts';
import { fakeProvider } from '../support/fake-provider.ts';
import { bearer, seedAppointment, seedClinic, type Clinic } from '../support/clinic.ts';

const api = await useTestApi();
const { useCalendarProviders } = await import('../../src/integrations/calendar/seam.ts');

beforeEach(() => useCalendarProviders([]));

async function book(clinic: Clinic, slotId = clinic.slot_id) {
  return api.request
    .post('/api/appointments')
    .set(bearer(clinic.patient))
    .send({ schedule_id: slotId, service_id: clinic.service_id, reason: 'Routine cleaning' });
}

async function providerRows(appointmentId: number) {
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

async function storedStatus(appointmentId: number) {
  const { rows } = await api.query<{ status: string }>(
    `SELECT status FROM appointments WHERE appointment_id = $1`,
    [appointmentId],
  );
  return rows[0]?.status ?? 'no row';
}

// A fixture shortcut: the row a dentist would have moved along, without driving every transition.
async function forceStatus(appointmentId: number, status: string) {
  await api.query(`UPDATE appointments SET status = $2::appointment_status WHERE appointment_id = $1`, [
    appointmentId,
    status,
  ]);
}

// The fixture always seeds the dentist, but the type says otherwise; proving it once keeps the id a
// number for the helpers that take one, and fails loudly if that invariant ever breaks.
function dentistIdOf(clinic: Clinic) {
  const dentistId = clinic.dentist.dentist_id;
  assert.ok(dentistId !== null, 'the clinic fixture seeds a dentist');
  return dentistId;
}

// How many appointments of one dentist the database still holds. Read while the provider is being
// called, this is what makes "before the cascade" observable rather than merely claimed.
async function ownedAppointments(dentistId: number) {
  const { rows } = await api.query<{ n: string }>(
    `SELECT count(*) AS n FROM appointments
     INNER JOIN schedules ON schedules.schedule_id = appointments.schedule_id
     WHERE schedules.dentist_id = $1`,
    [dentistId],
  );
  return Number(rows[0].n);
}

// An identity that lives on the appointment row itself, like the Google adapter's legacy column:
// the seeded appointments can then already carry a distinct external id without going through a
// booking, which a dentist's older appointments in real life also did.
const legacyColumn = {
  async read(appointmentId: number) {
    const { rows } = await api.query<{ google_event_id: string | null }>(
      `SELECT google_event_id FROM appointments WHERE appointment_id = $1`,
      [appointmentId],
    );
    return rows[0]?.google_event_id ?? null;
  },
  async write(appointmentId: number, identity: string) {
    await api.query(`UPDATE appointments SET google_event_id = $2 WHERE appointment_id = $1`, [
      appointmentId,
      identity,
    ]);
  },
};

// --- moving an appointment along removes its event ------------------------------------------------

test('moving an appointment to Done removes its external event, after the status change commits', async () => {
  const clinic = await seedClinic(api);
  let appointmentId = 0;
  const statusWhileRemoving: string[] = [];
  const google = fakeProvider('google', {
    identity: 'google-event-1',
    observe: async (call) => {
      if (call === 'remove') statusWhileRemoving.push(await storedStatus(appointmentId));
    },
  });
  useCalendarProviders([google]);
  appointmentId = (await book(clinic)).body.appointment_id as number;

  const res = await api.request
    .patch(`/api/appointments/${appointmentId}/status`)
    .set(bearer(clinic.dentist))
    .send({ status: 'Done' });

  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { message: 'Appointment marked Done' });

  // The booking created the event; completing the visit removed that same event.
  assert.deepEqual(google.calls.slice(1), [{ command: 'remove', identity: 'google-event-1' }]);
  assert.deepEqual(await providerRows(appointmentId), [
    { provider: 'google', state: 'deleted', external_identity: 'google-event-1', last_error: null },
  ]);
  // The status change had already committed when the provider was asked: a calendar problem can
  // never be inside the write.
  assert.deepEqual(statusWhileRemoving, ['Done']);
});

test('moving an appointment to In Progress also removes its external event', async () => {
  const clinic = await seedClinic(api);
  const google = fakeProvider('google', { identity: 'google-event-1' });
  useCalendarProviders([google]);
  const appointmentId = (await book(clinic)).body.appointment_id as number;
  await forceStatus(appointmentId, 'Checked In');

  const res = await api.request
    .patch(`/api/appointments/${appointmentId}/status`)
    .set(bearer(clinic.dentist))
    .send({ status: 'In Progress' });

  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { message: 'Appointment marked In Progress' });
  assert.deepEqual(google.calls.slice(1), [{ command: 'remove', identity: 'google-event-1' }]);
  assert.deepEqual(await providerRows(appointmentId), [
    { provider: 'google', state: 'deleted', external_identity: 'google-event-1', last_error: null },
  ]);
});

test('a provider failure while completing is recorded and never blocks the status change', async () => {
  const clinic = await seedClinic(api);
  const google = fakeProvider('google', { identity: 'google-event-1' });
  useCalendarProviders([google]);
  const appointmentId = (await book(clinic)).body.appointment_id as number;
  google.failures.remove = 'Google Calendar said 503';

  const res = await api.request
    .patch(`/api/appointments/${appointmentId}/status`)
    .set(bearer(clinic.dentist))
    .send({ status: 'Done' });

  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { message: 'Appointment marked Done' });
  assert.equal(await storedStatus(appointmentId), 'Done');
  assert.deepEqual(await providerRows(appointmentId), [
    { provider: 'google', state: 'failed', external_identity: 'google-event-1', last_error: 'Google Calendar said 503' },
  ]);
});

test('completing or cancelling an appointment with no external record is normal, not an error', async () => {
  const clinic = await seedClinic(api);
  const google = fakeProvider('google');
  useCalendarProviders([google]);
  // Seeded straight into the database: no calendar was ever told about these appointments.
  const completed = await seedAppointment(api, clinic);
  const cancelled = await seedAppointment(api, clinic);

  const done = await api.request
    .patch(`/api/appointments/${completed}/status`)
    .set(bearer(clinic.dentist))
    .send({ status: 'Done' });
  const cancel = await api.request.patch(`/api/appointments/${cancelled}/cancel`).set(bearer(clinic.patient));

  assert.equal(done.status, 200, done.text);
  assert.deepEqual(done.body, { message: 'Appointment marked Done' });
  assert.equal(cancel.status, 200, cancel.text);
  assert.deepEqual(cancel.body, { message: 'Appointment cancelled' });

  // Nothing was ever written, so nothing was asked of the provider and no failed row was invented.
  assert.deepEqual(google.calls, []);
  assert.deepEqual(await providerRows(completed), []);
  assert.deepEqual(await providerRows(cancelled), []);
});

test('a status change the flow refuses touches no calendar at all', async () => {
  const clinic = await seedClinic(api);
  const google = fakeProvider('google', { identity: 'google-event-1' });
  useCalendarProviders([google]);
  const appointmentId = (await book(clinic)).body.appointment_id as number;
  await forceStatus(appointmentId, 'Done');

  const again = await api.request
    .patch(`/api/appointments/${appointmentId}/status`)
    .set(bearer(clinic.dentist))
    .send({ status: 'Done' });
  assert.equal(again.status, 409, again.text);
  assert.deepEqual(again.body, { error: 'Cannot change a Done appointment to Done' });

  const notTheirs = await api.request
    .patch(`/api/appointments/${appointmentId}/status`)
    .set(bearer(clinic.otherDentist))
    .send({ status: 'Confirmed' });
  assert.equal(notTheirs.status, 403, notTheirs.text);
  assert.deepEqual(notTheirs.body, { error: 'This is not your appointment' });

  const nonsense = await api.request
    .patch(`/api/appointments/${appointmentId}/status`)
    .set(bearer(clinic.dentist))
    .send({ status: 'Teleported' });
  assert.equal(nonsense.status, 400, nonsense.text);

  assert.deepEqual(google.calls.map((c) => c.command), ['create']);
});

// --- deleting a dentist removes the dentist's events before the cascade --------------------------

test('deleting a dentist removes every one of their events while the rows still exist', async () => {
  const clinic = await seedClinic(api);
  const dentistId = dentistIdOf(clinic);
  const first = await seedAppointment(api, clinic, { google_event_id: 'legacy-event-1' });
  const second = await seedAppointment(api, clinic, { google_event_id: 'legacy-event-2' });
  await forceStatus(first, 'Done');
  await forceStatus(second, 'Cancelled');

  const stillThere: number[] = [];
  const google = fakeProvider('google', {
    appointmentIdentity: legacyColumn,
    observe: async (call) => {
      if (call === 'remove') stillThere.push(await ownedAppointments(dentistId));
    },
  });
  useCalendarProviders([google]);

  const res = await api.request.delete(`/api/dentists/${dentistId}`).set(bearer(clinic.admin));

  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { message: 'Dentist deleted' });

  // Every event was addressed, and each removal happened before the cascade: if the delete ran
  // first, the identities would be gone and no call would have been recorded at all.
  assert.deepEqual(
    google.calls.map((call) => (call.command === 'remove' ? call.identity : call.command)),
    ['legacy-event-1', 'legacy-event-2'],
  );
  assert.deepEqual(stillThere, [2, 2]);

  // ...and the cascade did run afterwards.
  assert.equal(await ownedAppointments(dentistId), 0);
  const dentist = await api.query(`SELECT 1 FROM dentists WHERE dentist_id = $1`, [dentistId]);
  assert.equal(dentist.rowCount, 0);
});

test('a provider failure while deleting a dentist is recorded and never blocks the deletion', async () => {
  const clinic = await seedClinic(api);
  const dentistId = dentistIdOf(clinic);
  const appointmentId = await seedAppointment(api, clinic, { google_event_id: 'legacy-event-1' });
  await forceStatus(appointmentId, 'Done');

  const broken = fakeProvider('broken', { appointmentIdentity: legacyColumn });
  broken.failures.remove = 'Baikal said 503';
  // Read what the first provider's failure recorded, while the rows still exist: the cascade that
  // follows the cleanup is what removes this evidence, so it is observed before it can.
  let recordedByTheBrokenProvider: unknown;
  const google = fakeProvider('google', {
    appointmentIdentity: legacyColumn,
    observe: async (call) => {
      if (call !== 'remove') return;
      const rows = await providerRows(appointmentId);
      recordedByTheBrokenProvider = rows.filter((row) => row.provider === 'broken');
    },
  });
  useCalendarProviders([broken, google]);

  const res = await api.request.delete(`/api/dentists/${dentistId}`).set(bearer(clinic.admin));

  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { message: 'Dentist deleted' });
  assert.deepEqual(recordedByTheBrokenProvider, [
    { provider: 'broken', state: 'failed', external_identity: 'legacy-event-1', last_error: 'Baikal said 503' },
  ]);
  // The other provider was still attempted, and the dentist is gone.
  assert.deepEqual(google.calls, [{ command: 'remove', identity: 'legacy-event-1' }]);
  assert.equal(await ownedAppointments(dentistId), 0);
});

test('the refusal to delete a dentist with active appointments is unchanged, and removes nothing', async () => {
  const clinic = await seedClinic(api);
  const google = fakeProvider('google', { identity: 'google-event-1' });
  useCalendarProviders([google]);
  const booked = (await book(clinic)).body.appointment_id as number; // status Pending

  const refused = await api.request.delete(`/api/dentists/${clinic.dentist.dentist_id}`).set(bearer(clinic.admin));

  assert.equal(refused.status, 409, refused.text);
  assert.deepEqual(refused.body, { error: 'This dentist still has active appointments. Cancel them first.' });
  assert.deepEqual(google.calls.map((c) => c.command), ['create']);
  assert.deepEqual(await providerRows(booked), [
    { provider: 'google', state: 'created', external_identity: 'google-event-1', last_error: null },
  ]);

  // Once nothing is active, the same request cleans up the event and deletes the dentist.
  await forceStatus(booked, 'Cancelled');
  const deleted = await api.request.delete(`/api/dentists/${clinic.dentist.dentist_id}`).set(bearer(clinic.admin));

  assert.equal(deleted.status, 200, deleted.text);
  assert.deepEqual(deleted.body, { message: 'Dentist deleted' });
  assert.deepEqual(google.calls.slice(1), [{ command: 'remove', identity: 'google-event-1' }]);
});
