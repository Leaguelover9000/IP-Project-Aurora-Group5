// What `GET /api/schedules/me` says about a booked slot: who holds it, and in what state their visit is.
//
// A slot is booked for as long as an appointment holds it, and a visit that has moved past "confirmed"
// is still somebody's appointment. The list used to attach only pending, confirmed or done visits, so
// a dentist looking at today's checked-in patient saw a booked slot with nobody's name on it — the
// exact thing a schedule page has to be able to explain. Only a cancelled appointment is left out,
// because cancelling returns the slot to `Open`; one still sitting on a `Booked` slot is stale.
import test from 'node:test';
import assert from 'node:assert/strict';
import { useTestApi } from '../harness.ts';
import { bearer, seedClinic, type Clinic } from '../support/clinic.ts';

// The shape the list sends: a slot, plus the appointment and patient that hold it when it is booked.
interface MySlotRow {
  schedule_id: number;
  schedule_date: string;
  start_time: string;
  end_time: string;
  status: string;
  appointment_id: number | null;
  appointment_status: string | null;
  patient_name: string | null;
}

const api = await useTestApi();

const DAY = '2099-07-01';

async function addSlot(dentistId: number, start: string, end: string, status: 'Open' | 'Booked' = 'Booked') {
  const { rows } = await api.query<{ schedule_id: number }>(
    `INSERT INTO schedules (dentist_id, schedule_date, start_time, end_time, status)
     VALUES ($1, $2, $3, $4, $5) RETURNING schedule_id`,
    [dentistId, DAY, start, end, status],
  );
  return rows[0].schedule_id;
}

// An appointment written straight in: these rows exist to be read back through the list, and every
// status has to be one the booking flow could have produced.
async function addAppointment(clinic: Clinic, scheduleId: number, status: string) {
  const { rows } = await api.query<{ appointment_id: number }>(
    `INSERT INTO appointments (patient_id, schedule_id, service_id, status)
     VALUES ($1, $2, $3, $4::appointment_status) RETURNING appointment_id`,
    [clinic.patient.user_id, scheduleId, clinic.service_id, status],
  );
  return rows[0].appointment_id;
}

async function mySlots(clinic: Clinic) {
  const res = await api.request.get('/api/schedules/me').set(bearer(clinic.dentist));
  assert.equal(res.status, 200, res.text);
  return (res.body as MySlotRow[]).filter((slot) => slot.schedule_date === DAY);
}

function dentistIdOf(clinic: Clinic) {
  const dentistId = clinic.dentist.dentist_id;
  assert.ok(dentistId !== null, 'the clinic fixture seeds a dentist');
  return dentistId;
}

test('a booked slot names its patient in every state the visit can be in', async () => {
  const clinic = await seedClinic(api);
  const dentistId = dentistIdOf(clinic);

  // One slot per status a visit can hold while it still occupies its slot.
  const statuses = ['Pending', 'Confirmed', 'Checked In', 'In Progress', 'Done'];
  const at = (index: number) => `${String(Math.floor((540 + index * 30) / 60)).padStart(2, '0')}:${String((540 + index * 30) % 60).padStart(2, '0')}:00`;
  for (const [index, status] of statuses.entries()) {
    await addAppointment(clinic, await addSlot(dentistId, at(index), at(index + 1)), status);
  }

  const slots = await mySlots(clinic);
  assert.deepEqual(
    slots.map((slot) => [slot.start_time, slot.status, slot.appointment_status, slot.patient_name]),
    statuses.map((status, index) => [at(index), 'Booked', status, clinic.patient.name]),
    'every booked slot carries its patient and the state of that visit, including a checked-in one',
  );
});

test('a cancelled appointment on a still-booked slot names nobody', async () => {
  const clinic = await seedClinic(api);
  const slotId = await addSlot(dentistIdOf(clinic), '13:00:00', '13:30:00');
  const appointmentId = await addAppointment(clinic, slotId, 'Cancelled');

  const [slot] = await mySlots(clinic);

  assert.deepEqual(
    [slot.schedule_id, slot.status, slot.appointment_id, slot.appointment_status, slot.patient_name],
    [slotId, 'Booked', null, null, null],
    'cancelling frees the slot, so a cancelled row is not the slot’s occupant',
  );
  assert.ok(appointmentId > 0);
});

test('a slot is one row even when a cancelled and a live appointment both point at it', async () => {
  const clinic = await seedClinic(api);
  const slotId = await addSlot(dentistIdOf(clinic), '14:00:00', '14:30:00');
  await addAppointment(clinic, slotId, 'Cancelled');
  const live = await addAppointment(clinic, slotId, 'Checked In');

  const slots = await mySlots(clinic);

  // The join matches at most one appointment per slot, so a leftover cancelled row cannot double it.
  assert.equal(slots.length, 1, `expected one row for the slot, got ${slots.length}`);
  assert.deepEqual([slots[0].appointment_id, slots[0].appointment_status, slots[0].patient_name], [
    live,
    'Checked In',
    clinic.patient.name,
  ]);
});
