// The routes that decide what "today" is, against the clinic timezone rather than the host zone.
//
// The app is told a clinic zone far from this machine's zone (Asia/Manila here), and the clock is
// pinned to one instant so the two disagree for certain:
//
//   2026-12-07T01:00Z  ->  clinic (America/Santiago) date 2026-12-06
//                          host  (Asia/Manila)          date 2026-12-07
//
// Both the default reports window and the check-in guard then have to answer with the clinic date.
// The zone is set before the harness imports anything from ../src, because settings are read once.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';

process.env.CLINIC_TIMEZONE = 'America/Santiago';

const { useTestApi } = await import('../harness.ts');

const api = await useTestApi();

const INSTANT = new Date('2026-12-07T01:00:00Z').getTime();
const CLINIC_TODAY = '2026-12-06';
const HOST_TODAY = '2026-12-07'; // what the host zone says for that instant, below

// Pins "now" for one test, so the dates above are the dates the app sees.
const pinClock = (t: TestContext) => t.mock.timers.enable({ apis: ['Date'], now: INSTANT });

async function login(email: string, password = 'staff123') {
  const res = await api.request.post('/api/auth/login').send({ email, password });
  assert.equal(res.status, 200, `could not log in as ${email}: ${res.text}`);
  return res.body.token as string;
}

// A staff account, inserted directly: the API only lets a patient register themselves.
async function staffAccount(name: string, email: string, role: 'admin' | 'receptionist') {
  await api.query(
    `insert into users (name, email, password_hash, role) values ($1, $2, $3, $4::user_role)`,
    [name, email, await bcrypt.hash('staff123', 10), role],
  );
  return login(email);
}

// A booked slot with one appointment on it, ready for the check-in guard to judge.
async function appointmentOn(date: string, patientId: number, dentistId: number, serviceId: number) {
  const slot = await api.query<{ schedule_id: number }>(
    `insert into schedules (dentist_id, schedule_date, start_time, end_time, status)
     values ($1, $2::date, '09:00:00', '09:30:00', 'Booked') returning schedule_id`,
    [dentistId, date],
  );
  const appt = await api.query<{ appointment_id: number }>(
    `insert into appointments (patient_id, schedule_id, service_id, status)
     values ($1, $2, $3, 'Confirmed') returning appointment_id`,
    [patientId, slot.rows[0].schedule_id, serviceId],
  );
  return appt.rows[0].appointment_id;
}

const patient = { name: 'Zone Patient', email: 'zone-patient@example.com', password: 'patient123' };
const registered = await api.request.post('/api/auth/register').send(patient);
assert.equal(registered.status, 201, registered.text);
const patientId = registered.body.user_id as number;

await staffAccount('Zone Admin', 'zone-admin@example.com', 'admin');
const dentistUserId = await api.query<{ user_id: number }>(
  `insert into users (name, email, password_hash, role)
   values ('Zone Dentist', 'zone-dentist@example.com', $1, 'dentist') returning user_id`,
  [await bcrypt.hash('staff123', 10)],
);
const dentist = await api.query<{ dentist_id: number }>(
  `insert into dentists (user_id) values ($1) returning dentist_id`,
  [dentistUserId.rows[0].user_id],
);
const service = await api.query<{ service_id: number }>(
  `insert into services (name, duration_minutes, price) values ('Consultation', 30, 500) returning service_id`,
);
const dentistId = dentist.rows[0].dentist_id;
const serviceId = service.rows[0].service_id;

// Everything below compares the clinic date with the date this machine would have used before the
// clinic zone existed. That is only a difference if the machine is not in the clinic zone.
test('this machine is not in the clinic zone, so the two dates really differ', async () => {
  const { config } = await import('../../src/config.ts');

  assert.notEqual(Intl.DateTimeFormat().resolvedOptions().timeZone, config.clinicTimezone);
  assert.equal(new Date(INSTANT).toLocaleDateString('en-CA'), HOST_TODAY);
});

test('the reports default window ends on the clinic date, not the host date', async (t) => {
  pinClock(t);
  const token = await login('zone-admin@example.com');

  const res = await api.request.get('/api/reports').set('Authorization', `Bearer ${token}`);

  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.to, CLINIC_TODAY);
  assert.equal(res.body.from, '2026-11-07'); // 29 days before the clinic date
});

test('the reports window still accepts explicit dates', async (t) => {
  pinClock(t);
  const token = await login('zone-admin@example.com');

  const res = await api.request
    .get(`/api/reports?from=2026-12-01&to=${HOST_TODAY}`)
    .set('Authorization', `Bearer ${token}`);

  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.from, '2026-12-01');
  assert.equal(res.body.to, HOST_TODAY);
});

test('a patient is checked in on the clinic date, even when the host date is another day', async (t) => {
  pinClock(t);
  const token = await staffAccount('Zone Receptionist', 'zone-reception@example.com', 'receptionist');
  const appointmentId = await appointmentOn(CLINIC_TODAY, patientId, dentistId, serviceId);

  const res = await api.request
    .patch(`/api/appointments/${appointmentId}/status`)
    .set('Authorization', `Bearer ${token}`)
    .send({ status: 'Checked In' });

  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.message, 'Appointment marked Checked In');
});

test('a patient is not checked in on the host date when the clinic date is another day', async (t) => {
  pinClock(t);
  const token = await login('zone-reception@example.com');
  const appointmentId = await appointmentOn(HOST_TODAY, patientId, dentistId, serviceId);

  const res = await api.request
    .patch(`/api/appointments/${appointmentId}/status`)
    .set('Authorization', `Bearer ${token}`)
    .send({ status: 'Checked In' });

  assert.equal(res.status, 409, res.text);
  assert.equal(res.body.error, 'Patients can only be checked in on the day of their appointment');
});
