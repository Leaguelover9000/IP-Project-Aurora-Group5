// S3 (HTTP API) meets S1 (Calendar fan-out): the real routes, over a real database, with a fake
// calendar provider injected through the seam.
//
// A client must see exactly what it saw before this seam existed — same path, same status code, same
// fields — while the Provider State row records what the calendar was actually asked to do. The fake
// provider stands in for the network; no test reaches a real calendar.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { useTestApi } from '../harness.ts';
import { fakeProvider } from '../support/fake-provider.ts';
import { bearer, seedAppointment, seedClinic, SLOT_DATE, SLOT_END, SLOT_START, type Clinic } from '../support/clinic.ts';

const api = await useTestApi();
const { useCalendarProviders } = await import('../../src/integrations/calendar/seam.ts');

// Each test states its own provider set; the default is what configuration gives in tests: none.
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

test('booking answers exactly as before and records a created Provider State', async () => {
  const clinic = await seedClinic(api);
  const google = fakeProvider('google', { identity: 'google-event-1' });
  useCalendarProviders([google]);

  const res = await book(clinic);

  assert.equal(res.status, 201);
  assert.deepEqual(res.body, {
    appointment_id: res.body.appointment_id,
    status: 'Pending',
    message: 'Appointment booked',
  });
  assert.equal(typeof res.body.appointment_id, 'number');

  const appointmentId = res.body.appointment_id as number;
  assert.deepEqual(google.calls, [
    {
      command: 'create',
      appointment: {
        appointmentId,
        date: SLOT_DATE,
        startTime: SLOT_START,
        endTime: SLOT_END,
        patientName: 'Pia Patient',
        patientPhone: null,
        doctorName: 'Dr. Dela Cruz',
        serviceName: 'Teeth Cleaning',
      },
    },
  ]);
  assert.deepEqual(await providerRows(appointmentId), [
    { provider: 'google', state: 'created', external_identity: 'google-event-1', last_error: null },
  ]);
});

test('cancelling answers exactly as before and records the Provider State as deleted', async () => {
  const clinic = await seedClinic(api);
  const google = fakeProvider('google', { identity: 'google-event-1' });
  useCalendarProviders([google]);
  const booked = await book(clinic);
  const appointmentId = booked.body.appointment_id as number;

  const res = await api.request.patch(`/api/appointments/${appointmentId}/cancel`).set(bearer(clinic.patient));

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { message: 'Appointment cancelled' });
  assert.deepEqual(google.calls.slice(1), [{ command: 'remove', identity: 'google-event-1' }]);
  assert.deepEqual(await providerRows(appointmentId), [
    { provider: 'google', state: 'deleted', external_identity: 'google-event-1', last_error: null },
  ]);
});

test('booking succeeds even when the provider fails, and the failure is recorded with its reason', async () => {
  const clinic = await seedClinic(api);
  const google = fakeProvider('google');
  google.failures.create = 'Google Calendar said 503';
  useCalendarProviders([google]);

  const res = await book(clinic);

  assert.equal(res.status, 201);
  assert.equal(res.body.status, 'Pending');
  assert.deepEqual(await providerRows(res.body.appointment_id as number), [
    { provider: 'google', state: 'failed', external_identity: null, last_error: 'Google Calendar said 503' },
  ]);
});

test('an appointment booked before this change, carrying only google_event_id, still cancels its event', async () => {
  const clinic = await seedClinic(api);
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
  useCalendarProviders([google]);

  const res = await api.request.patch(`/api/appointments/${appointmentId}/cancel`).set(bearer(clinic.patient));

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { message: 'Appointment cancelled' });
  assert.deepEqual(google.calls, [{ command: 'remove', identity: 'legacy-event-42' }]);
  assert.deepEqual(await providerRows(appointmentId), [
    { provider: 'google', state: 'deleted', external_identity: 'legacy-event-42', last_error: null },
  ]);
});

test('with no provider configured, booking still works and records nothing', async () => {
  const clinic = await seedClinic(api);

  const res = await book(clinic);

  assert.equal(res.status, 201);
  const appointmentId = res.body.appointment_id as number;
  assert.deepEqual(await providerRows(appointmentId), []);

  const providers = await api.request.get(`/api/appointments/${appointmentId}/providers`).set(bearer(clinic.admin));
  assert.equal(providers.status, 200);
  assert.deepEqual(providers.body, []);
});

test('Provider State is readable per appointment, for staff only', async () => {
  const clinic = await seedClinic(api);
  const google = fakeProvider('google', { identity: 'google-event-1' });
  useCalendarProviders([google]);
  const appointmentId = (await book(clinic)).body.appointment_id as number;

  const asAdmin = await api.request.get(`/api/appointments/${appointmentId}/providers`).set(bearer(clinic.admin));
  assert.equal(asAdmin.status, 200);
  assert.deepEqual(asAdmin.body, [
    {
      provider: 'google',
      state: 'created',
      external_identity: 'google-event-1',
      last_error: null,
      updated_at: asAdmin.body[0].updated_at,
    },
  ]);
  assert.equal(typeof asAdmin.body[0].updated_at, 'string');

  const asPatient = await api.request.get(`/api/appointments/${appointmentId}/providers`).set(bearer(clinic.patient));
  assert.equal(asPatient.status, 403);

  const anonymous = await api.request.get(`/api/appointments/${appointmentId}/providers`);
  assert.equal(anonymous.status, 401);

  const asReceptionist = await api.request
    .get(`/api/appointments/${appointmentId}/providers`)
    .set(bearer(clinic.receptionist));
  assert.equal(asReceptionist.status, 200);

  const unknown = await api.request.get('/api/appointments/999999/providers').set(bearer(clinic.admin));
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.body, { error: 'Appointment not found' });
});

test("a dentist reads their own appointment's Provider State and not another dentist's", async () => {
  const clinic = await seedClinic(api);
  useCalendarProviders([fakeProvider('google')]);
  const appointmentId = (await book(clinic)).body.appointment_id as number;

  const own = await api.request.get(`/api/appointments/${appointmentId}/providers`).set(bearer(clinic.dentist));
  assert.equal(own.status, 200);

  const other = await api.request.get(`/api/appointments/${appointmentId}/providers`).set(bearer(clinic.otherDentist));
  assert.equal(other.status, 403);
});

// --- the retry on a status change, over HTTP -------------------------------------------------------
//
// `booked()` runs once. A calendar that was down at booking time is healed by the next status change
// that keeps the appointment going ahead, and by nothing else — same path, same response.

async function changeStatus(clinic: Clinic, appointmentId: number, status: string, who = clinic.dentist) {
  return api.request.patch(`/api/appointments/${appointmentId}/status`).set(bearer(who)).send({ status });
}

/** An appointment on today's date, so a check-in is allowed, with facts a calendar can be told. */
async function todayAppointment(clinic: Clinic) {
  const { rows: today } = await api.query<{ today: string }>(`SELECT current_date::text AS today`);
  const { rows: slot } = await api.query<{ schedule_id: number }>(
    `INSERT INTO schedules (dentist_id, schedule_date, start_time, end_time, status)
     VALUES ($1, $2, '10:00:00', '10:30:00', 'Booked') RETURNING schedule_id`,
    [clinic.dentist.dentist_id, today[0].today],
  );
  const { rows } = await api.query<{ appointment_id: number }>(
    `INSERT INTO appointments (patient_id, schedule_id, service_id) VALUES ($1, $2, $3) RETURNING appointment_id`,
    [clinic.patient.user_id, slot[0].schedule_id, clinic.service_id],
  );
  const appointmentId = rows[0].appointment_id;
  return {
    appointmentId,
    facts: {
      appointmentId,
      date: today[0].today,
      startTime: '10:00:00',
      endTime: '10:30:00',
      patientName: 'Pia Patient',
      patientPhone: null,
      doctorName: 'Dr. Dela Cruz',
      serviceName: 'Teeth Cleaning',
    },
  };
}

test('a create that failed at booking is retried when the appointment is confirmed, and the response is unchanged', async () => {
  const clinic = await seedClinic(api);
  const google = fakeProvider('google', { identity: 'google-event-1' });
  google.failures.create = 'Google Calendar said 503';
  useCalendarProviders([google]);
  const appointmentId = (await book(clinic)).body.appointment_id as number;
  assert.deepEqual(await providerRows(appointmentId), [
    { provider: 'google', state: 'failed', external_identity: null, last_error: 'Google Calendar said 503' },
  ]);

  google.failures.create = null;
  const res = await changeStatus(clinic, appointmentId, 'Confirmed');

  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { message: 'Appointment marked Confirmed' });
  assert.deepEqual(google.calls.length, 2, 'the booking and the retry, and nothing else');
  assert.deepEqual(await providerRows(appointmentId), [
    { provider: 'google', state: 'created', external_identity: 'google-event-1', last_error: null },
  ]);
});

test('a create that failed at booking is also retried when the patient checks in', async () => {
  const clinic = await seedClinic(api);
  const { appointmentId, facts } = await todayAppointment(clinic);
  const google = fakeProvider('google', { identity: 'google-event-1' });
  google.failures.create = 'Google Calendar said 503';
  useCalendarProviders([google]);
  // The booking's own fan-out, for an appointment whose slot is today: the create failed.
  const { calendar } = await import('../../src/integrations/calendar/seam.ts');
  await calendar.booked(facts);

  google.failures.create = null;
  const res = await changeStatus(clinic, appointmentId, 'Checked In', clinic.receptionist);

  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { message: 'Appointment marked Checked In' });
  assert.deepEqual(google.calls.length, 2);
  assert.deepEqual(await providerRows(appointmentId), [
    { provider: 'google', state: 'created', external_identity: 'google-event-1', last_error: null },
  ]);
});

test('a status change that keeps the appointment going ahead asks a healthy calendar nothing', async () => {
  const clinic = await seedClinic(api);
  const google = fakeProvider('google', { identity: 'google-event-1' });
  useCalendarProviders([google]);
  const appointmentId = (await book(clinic)).body.appointment_id as number;

  const res = await changeStatus(clinic, appointmentId, 'Confirmed');

  assert.equal(res.status, 200, res.text);
  // The row says `created`: the calendar already has this event, so a retry would duplicate it.
  assert.equal(google.calls.length, 1, 'a provider that already has the event is not called again');
  assert.deepEqual(await providerRows(appointmentId), [
    { provider: 'google', state: 'created', external_identity: 'google-event-1', last_error: null },
  ]);
});

test('a provider that is still down is retried on the status change and still answers 200', async () => {
  const clinic = await seedClinic(api);
  const google = fakeProvider('google');
  google.failures.create = 'Google Calendar said 503';
  useCalendarProviders([google]);
  const appointmentId = (await book(clinic)).body.appointment_id as number;

  google.failures.create = 'Google Calendar said 500 (backend error)';
  const res = await changeStatus(clinic, appointmentId, 'Confirmed');

  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { message: 'Appointment marked Confirmed' });
  assert.deepEqual(await providerRows(appointmentId), [
    {
      provider: 'google',
      state: 'failed',
      external_identity: null,
      last_error: 'Google Calendar said 500 (backend error)',
    },
  ]);
});

test('a transition that removes the event is not a create retry: Done never writes an event', async () => {
  const clinic = await seedClinic(api);
  const google = fakeProvider('google', { identity: 'google-event-1' });
  google.failures.create = 'Google Calendar said 503';
  useCalendarProviders([google]);
  const appointmentId = (await book(clinic)).body.appointment_id as number;

  google.failures.create = null;
  const res = await changeStatus(clinic, appointmentId, 'Done');

  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { message: 'Appointment marked Done' });
  // One create (the booking's, which failed) and nothing else: nothing exists in this calendar and
  // nothing is wanted any more, so the failed row settles where the state table allows.
  assert.deepEqual(google.calls, [
    {
      command: 'create',
      appointment: {
        appointmentId,
        date: SLOT_DATE,
        startTime: SLOT_START,
        endTime: SLOT_END,
        patientName: 'Pia Patient',
        patientPhone: null,
        doctorName: 'Dr. Dela Cruz',
        serviceName: 'Teeth Cleaning',
      },
    },
  ]);
  assert.deepEqual(await providerRows(appointmentId), [
    { provider: 'google', state: 'deleted', external_identity: null, last_error: null },
  ]);
});
