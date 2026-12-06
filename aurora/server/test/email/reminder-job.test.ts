// Seam S5 (the reminder job) met directly, with a real database and a fake transport. The job is
// invoked as a function rather than waited for on its interval: what the interval does is
// configuration, and configuration has its own seam.
//
// Everything here is about what a run leaves behind — the in-app row, the Delivery row, the claim on
// the appointment — never about which private function ran. The fixture slots are placed a given
// distance from the database's own "now", so the window is decided by the same clock the job compares
// against and the assertions hold whenever the suite happens to run.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { useTestApi } from '../harness.ts';
import { fakeEmailTransport, type FakeEmailTransport } from '../support/fake-email.ts';
import { seedClinic, type Clinic } from '../support/clinic.ts';

const api = await useTestApi();
const { useEmailTransport } = await import('../../src/integrations/email/seam.ts');
const { config } = await import('../../src/config.ts');
const { sendReminders, claimReminder } = await import('../../src/notify.ts');

beforeEach(() => useEmailTransport(null));

interface DeliveryRow {
  user_id: number;
  recipient: string;
  kind: string;
  appointment_id: number | null;
  provider_message_id: string | null;
  outcome: string;
  failure_reason: string | null;
}

async function deliveries(appointmentId: number): Promise<DeliveryRow[]> {
  const { rows } = await api.query<DeliveryRow>(
    `SELECT user_id, recipient, kind, appointment_id, provider_message_id, outcome, failure_reason
       FROM deliveries WHERE appointment_id = $1 ORDER BY delivery_id`,
    [appointmentId],
  );
  return rows;
}

async function notificationsFor(userId: number) {
  const { rows } = await api.query<{ message: string; link: string | null }>(
    `SELECT message, link FROM notifications WHERE user_id = $1 ORDER BY notification_id`,
    [userId],
  );
  return rows;
}

async function emailOf(userId: number) {
  const { rows } = await api.query<{ email: string }>(`SELECT email FROM users WHERE user_id = $1`, [userId]);
  return rows[0].email;
}

async function reminderSentAt(appointmentId: number): Promise<string | null> {
  const { rows } = await api.query<{ reminder_sent_at: string | null }>(
    `SELECT reminder_sent_at::text AS reminder_sent_at FROM appointments WHERE appointment_id = $1`,
    [appointmentId],
  );
  return rows[0].reminder_sent_at;
}

function sentTo(transport: FakeEmailTransport, address: string) {
  return transport.sent.filter((message) => message.to === address);
}

/** An appointment whose slot starts at the database's now plus an interval, e.g. '1 hour'. */
interface Fixture {
  appointment_id: number;
  date: string;
  start_time: string;
  doctor_name: string;
  service_name: string;
}

async function seedRemindable(clinic: Clinic, offset: string): Promise<Fixture> {
  const { rows: slot } = await api.query<{ schedule_id: number; schedule_date: string; start_time: string }>(
    `INSERT INTO schedules (dentist_id, schedule_date, start_time, end_time, status)
     VALUES ($1,
             (localtimestamp + $2::interval)::date,
             (localtimestamp + $2::interval)::time,
             (localtimestamp + $2::interval + interval '30 minutes')::time,
             'Booked')
     RETURNING schedule_id, schedule_date::text AS schedule_date, start_time::text AS start_time`,
    [clinic.dentist.dentist_id, offset],
  );
  const { rows } = await api.query<{ appointment_id: number }>(
    `INSERT INTO appointments (patient_id, schedule_id, service_id) VALUES ($1, $2, $3) RETURNING appointment_id`,
    [clinic.patient.user_id, slot[0].schedule_id, clinic.service_id],
  );
  // The dentist and service come from seedClinic's fixtures, and the date and time from the row that
  // was just written — the values the job will read back.
  return {
    appointment_id: rows[0].appointment_id,
    date: slot[0].schedule_date,
    start_time: slot[0].start_time,
    doctor_name: 'Dr. Dela Cruz',
    service_name: 'Teeth Cleaning',
  };
}

// Expected values are written out here rather than taken from src/utils.ts, so a change to the wording
// of the reminder has to be a deliberate change to this line too.
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function clock(t: string) {
  const [h, m] = t.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

function longDate(date: string) {
  const [year, month, day] = date.split('-').map(Number);
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

function expectedMessage(fixture: Fixture) {
  return `Reminder: your appointment with ${fixture.doctor_name} is on ${fixture.date} at ${clock(fixture.start_time)}. Please confirm you will come.`;
}

test('a patient inside the window is reminded in the app and by email, from one fact set', async () => {
  const clinic = await seedClinic(api);
  const transport = fakeEmailTransport();
  useEmailTransport(transport);
  const fixture = await seedRemindable(clinic, '1 hour');

  await sendReminders();

  // One in-app Notification, worded exactly as it always was.
  const rows = await notificationsFor(clinic.patient.user_id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].message, expectedMessage(fixture));
  assert.equal(rows[0].link, '/my-appointments');

  // One Delivery for the reminder, once, carrying the provider's id.
  const address = await emailOf(clinic.patient.user_id);
  assert.deepEqual(await deliveries(fixture.appointment_id), [
    {
      user_id: clinic.patient.user_id,
      recipient: address,
      kind: 'reminder',
      appointment_id: fixture.appointment_id,
      provider_message_id: 'resend-message-1',
      outcome: 'sent',
      failure_reason: null,
    },
  ]);

  // The same facts as the in-app reminder: dentist, service, date, time.
  const sent = sentTo(transport, address);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /reminder/i);
  for (const part of [sent[0].text, sent[0].html]) {
    assert.ok(part.includes(fixture.doctor_name), `the dentist is missing:\n${part}`);
    assert.ok(part.includes(fixture.service_name), `the service is missing:\n${part}`);
    assert.ok(part.includes(longDate(fixture.date)), `the date is missing:\n${part}`);
    assert.ok(part.includes(clock(fixture.start_time)), `the time is missing:\n${part}`);
  }

  // The row was claimed: that is what makes every later run a no-op.
  assert.notEqual(await reminderSentAt(fixture.appointment_id), null);
});

test('running the job twice produces no second Delivery and no second Notification', async () => {
  const clinic = await seedClinic(api);
  const transport = fakeEmailTransport();
  useEmailTransport(transport);
  const fixture = await seedRemindable(clinic, '1 hour');

  await sendReminders();
  await sendReminders();

  assert.equal((await notificationsFor(clinic.patient.user_id)).length, 1);
  assert.equal((await deliveries(fixture.appointment_id)).length, 1);
  assert.equal(sentTo(transport, await emailOf(clinic.patient.user_id)).length, 1);
});

test('a patient outside the window, or already past, is reminded about nothing', async () => {
  const clinic = await seedClinic(api);
  const transport = fakeEmailTransport();
  useEmailTransport(transport);
  // The bounds come from configuration, so these two offsets are derived from it rather than written
  // as 24 hours in the fixture.
  const beyond = await seedRemindable(clinic, `${config.reminderLookaheadHours + 1} hours`);
  const past = await seedRemindable(clinic, '-1 hour');

  await sendReminders();

  assert.deepEqual(await notificationsFor(clinic.patient.user_id), []);
  assert.deepEqual(sentTo(transport, await emailOf(clinic.patient.user_id)), []);
  assert.deepEqual(await deliveries(beyond.appointment_id), []);
  assert.deepEqual(await deliveries(past.appointment_id), []);
  assert.equal(await reminderSentAt(beyond.appointment_id), null, 'a row outside the window is not claimed');
  assert.equal(await reminderSentAt(past.appointment_id), null, 'a row in the past is not claimed');
});

test('a failed delivery is recorded and never becomes a duplicate on the next run', async () => {
  const clinic = await seedClinic(api);
  const transport = fakeEmailTransport();
  useEmailTransport(transport);
  const fixture = await seedRemindable(clinic, '1 hour');
  transport.failure = 'Resend refused the message (422): invalid to field';

  await sendReminders();

  // The attempt is on the record with the reason, and the patient still has the in-app reminder.
  assert.deepEqual(await deliveries(fixture.appointment_id), [
    {
      user_id: clinic.patient.user_id,
      recipient: await emailOf(clinic.patient.user_id),
      kind: 'reminder',
      appointment_id: fixture.appointment_id,
      provider_message_id: null,
      outcome: 'failed',
      failure_reason: 'Resend refused the message (422): invalid to field',
    },
  ]);
  assert.equal((await notificationsFor(clinic.patient.user_id)).length, 1);
  const claimed = await reminderSentAt(fixture.appointment_id);
  assert.notEqual(claimed, null);

  // The provider recovers. The next run adds nothing: the claim is not released for a retry, because
  // a retry is how a patient ends up with two reminders.
  transport.failure = null;
  await sendReminders();

  assert.equal((await deliveries(fixture.appointment_id)).length, 1, 'no second attempt');
  assert.equal((await notificationsFor(clinic.patient.user_id)).length, 1, 'no second notification');
  assert.equal(sentTo(transport, await emailOf(clinic.patient.user_id)).length, 1);
  assert.equal(await reminderSentAt(fixture.appointment_id), claimed, 'the claim stands');
});

test('the claim is atomic: concurrent claims for one appointment, exactly one wins', async () => {
  const clinic = await seedClinic(api);
  const fixture = await seedRemindable(clinic, '1 hour');

  // Four claims issued together, so they really are in flight at the same time: the first takes the
  // row lock, the others wait on it and then find reminder_sent_at no longer null.
  const won = await Promise.all([
    claimReminder(fixture.appointment_id),
    claimReminder(fixture.appointment_id),
    claimReminder(fixture.appointment_id),
    claimReminder(fixture.appointment_id),
  ]);

  assert.equal(won.filter(Boolean).length, 1, `exactly one claim wins, got ${JSON.stringify(won)}`);
  assert.notEqual(await reminderSentAt(fixture.appointment_id), null);
});

test('two job runs racing for the same due row deliver once', async () => {
  const clinic = await seedClinic(api);
  const transport = fakeEmailTransport();
  useEmailTransport(transport);
  const fixture = await seedRemindable(clinic, '1 hour');

  // A restart overlapping the run in progress: two runs over the same database, at the same time.
  await Promise.all([sendReminders(), sendReminders()]);

  assert.equal((await notificationsFor(clinic.patient.user_id)).length, 1);
  assert.equal((await deliveries(fixture.appointment_id)).length, 1);
  assert.equal(sentTo(transport, await emailOf(clinic.patient.user_id)).length, 1);
});

test('the interval and the lookahead window stay configuration, at their old values', () => {
  assert.equal(config.reminderIntervalMinutes, 15);
  assert.equal(config.reminderLookaheadHours, 24);
});
