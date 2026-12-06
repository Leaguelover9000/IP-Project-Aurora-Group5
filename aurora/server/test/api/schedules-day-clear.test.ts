// Clearing one day of availability (`DELETE /api/schedules?date=…`), the action behind the "Remove
// open slots" button on a dentist's schedule page.
//
// What this endpoint must never do is the point of the file: an `Open` slot is availability and can
// go, but a `Booked` slot is somebody's appointment, so it stays, it keeps that appointment, and it
// is reported back in `kept` rather than deleted quietly. Everything is asserted against the rows
// the database still holds, not against the message the response carries.
import test from 'node:test';
import assert from 'node:assert/strict';
import { useTestApi } from '../harness.ts';
import { bearer, seedClinic, type Clinic } from '../support/clinic.ts';

const api = await useTestApi();

const DAY = '2099-06-01';
const NEXT_DAY = '2099-06-02';
const EMPTY_DAY = '2099-06-05';

function dentistIdOf(clinic: Clinic) {
  const dentistId = clinic.dentist.dentist_id;
  assert.ok(dentistId !== null, 'the clinic fixture seeds a dentist');
  return dentistId;
}

// A slot written straight in, so a test states the day it needs instead of driving POST once per slot.
async function addSlot(dentistId: number, date: string, start: string, end: string, status: 'Open' | 'Booked' = 'Open') {
  const { rows } = await api.query<{ schedule_id: number }>(
    `INSERT INTO schedules (dentist_id, schedule_date, start_time, end_time, status)
     VALUES ($1, $2, $3, $4, $5) RETURNING schedule_id`,
    [dentistId, date, start, end, status],
  );
  return rows[0].schedule_id;
}

// A booked slot with the appointment that books it, which is what the delete must not disturb.
async function addBooking(clinic: Clinic, dentistId: number, date: string, start: string, end: string) {
  const scheduleId = await addSlot(dentistId, date, start, end, 'Booked');
  const { rows } = await api.query<{ appointment_id: number }>(
    `INSERT INTO appointments (patient_id, schedule_id, service_id, reason)
     VALUES ($1, $2, $3, 'Routine cleaning') RETURNING appointment_id`,
    [clinic.patient.user_id, scheduleId, clinic.service_id],
  );
  return { scheduleId, appointmentId: rows[0].appointment_id };
}

async function slotsOn(dentistId: number, date: string) {
  const { rows } = await api.query<{ schedule_id: number; start_time: string; status: string }>(
    `SELECT schedule_id, start_time, status FROM schedules
     WHERE dentist_id = $1 AND schedule_date = $2 ORDER BY start_time`,
    [dentistId, date],
  );
  return rows;
}

const clearDay = (day: string, account: Clinic['dentist'], extra = '') =>
  api.request.delete(`/api/schedules?date=${encodeURIComponent(day)}${extra}`).set(bearer(account));

// --- the open/books split ----------------------------------------------------------------------

test('clearing a day removes its open slots and leaves booked ones with their appointments', async () => {
  const clinic = await seedClinic(api);
  const dentistId = dentistIdOf(clinic);

  await addSlot(dentistId, DAY, '09:00:00', '09:30:00');
  await addSlot(dentistId, DAY, '09:30:00', '10:00:00');
  await addSlot(dentistId, DAY, '10:00:00', '10:30:00');
  const booking = await addBooking(clinic, dentistId, DAY, '11:00:00', '11:30:00');

  const res = await clearDay(DAY, clinic.dentist);

  assert.equal(res.status, 200, res.text);
  // The clinic fixture also seeds one open slot on this same date for this dentist.
  assert.deepEqual(res.body, { date: DAY, removed: 4, kept: 1 });

  const left = await slotsOn(dentistId, DAY);
  assert.deepEqual(
    left.map((slot) => [slot.start_time, slot.status]),
    [['11:00:00', 'Booked']],
    'the booked slot is what is left, and the open ones are gone',
  );
  assert.equal(left[0].schedule_id, booking.scheduleId);

  // The appointment is untouched: same row, same slot, same status it was booked in.
  const { rows: appointments } = await api.query<{ schedule_id: number; status: string; reason: string | null }>(
    `SELECT schedule_id, status, reason FROM appointments WHERE appointment_id = $1`,
    [booking.appointmentId],
  );
  assert.deepEqual(appointments, [{ schedule_id: booking.scheduleId, status: 'Pending', reason: 'Routine cleaning' }]);
});

test('another dentist’s slots on the same date are untouched', async () => {
  const clinic = await seedClinic(api);
  const dentistId = dentistIdOf(clinic);
  const otherDentistId = clinic.otherDentist.dentist_id;
  assert.ok(otherDentistId !== null, 'the clinic fixture seeds a second dentist');

  await addSlot(dentistId, DAY, '09:00:00', '09:30:00');
  await addSlot(otherDentistId, DAY, '09:00:00', '09:30:00');
  await addSlot(otherDentistId, DAY, '09:30:00', '10:00:00');

  const res = await clearDay(DAY, clinic.dentist);
  assert.equal(res.status, 200, res.text);

  assert.equal((await slotsOn(dentistId, DAY)).length, 0, 'the caller’s own day is cleared');
  assert.equal((await slotsOn(otherDentistId, DAY)).length, 2, 'the other dentist’s day is not');
});

test('a day with nothing on it is a 200 with removed: 0', async () => {
  const clinic = await seedClinic(api);

  const res = await clearDay(EMPTY_DAY, clinic.dentist);

  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { date: EMPTY_DAY, removed: 0, kept: 0 });
});

test('a day with only bookings removes nothing and keeps all of it', async () => {
  const clinic = await seedClinic(api);
  const dentistId = dentistIdOf(clinic);
  await addBooking(clinic, dentistId, NEXT_DAY, '09:00:00', '09:30:00');
  await addBooking(clinic, dentistId, NEXT_DAY, '09:30:00', '10:00:00');

  const res = await clearDay(NEXT_DAY, clinic.dentist);

  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { date: NEXT_DAY, removed: 0, kept: 2 });
  assert.equal((await slotsOn(dentistId, NEXT_DAY)).length, 2);
});

test('an admin clears a named dentist’s day and must name one', async () => {
  const clinic = await seedClinic(api);
  const dentistId = dentistIdOf(clinic);
  await addSlot(dentistId, DAY, '09:00:00', '09:30:00');

  const missing = await clearDay(DAY, clinic.admin);
  assert.equal(missing.status, 400, missing.text);
  assert.deepEqual(missing.body, { error: 'dentist_id is required' });

  const cleared = await api.request
    .delete(`/api/schedules?date=${DAY}&dentist_id=${dentistId}`)
    .set(bearer(clinic.admin));
  assert.equal(cleared.status, 200, cleared.text);
  assert.deepEqual(cleared.body, { date: DAY, removed: 2, kept: 0 });

  const unknown = await api.request.delete(`/api/schedules?date=${DAY}&dentist_id=2147483647`).set(bearer(clinic.admin));
  assert.equal(unknown.status, 404, unknown.text);
  assert.deepEqual(unknown.body, { error: 'Dentist not found' });
});

// --- refusals ----------------------------------------------------------------------------------

test('a date that is not a real YYYY-MM-DD is a 400', async () => {
  const clinic = await seedClinic(api);

  for (const bad of ['', 'tomorrow', '2026-13-01', '2026-02-30', '01-06-2099']) {
    const res = await clearDay(bad, clinic.dentist);
    assert.equal(res.status, 400, `${bad || '(empty)'} answered ${res.status}: ${res.text}`);
    assert.deepEqual(res.body, { error: 'Date must look like 2026-11-20' });
  }
});

test('only a dentist or an admin may clear a day, and only with a token', async () => {
  const clinic = await seedClinic(api);

  for (const outsider of [clinic.receptionist, clinic.patient]) {
    const res = await clearDay(DAY, outsider);
    assert.equal(res.status, 403, `${outsider.role} answered ${res.status}: ${res.text}`);
  }

  const anonymous = await api.request.delete(`/api/schedules?date=${DAY}`);
  assert.equal(anonymous.status, 401, anonymous.text);
  assert.deepEqual(anonymous.body, { error: 'Please log in first' });
});
