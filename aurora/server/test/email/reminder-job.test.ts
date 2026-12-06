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
import pg from 'pg';
import { useTestApi, type TestApi } from '../harness.ts';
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

/**
 * A session of this file's own, connected to this file's throwaway database. Nothing is shared with
 * the pool the code under test draws from, which is the whole point: a row lock held here is held by
 * a different backend, so a claim that goes through the pool has to wait for it.
 */
async function connect(): Promise<pg.Client> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('the harness has not pointed DATABASE_URL at this file\'s database');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

/**
 * Waits until a claim is genuinely waiting on a row lock, as reported by the server itself. A claim
 * that returned early (a read-then-write that read before anyone else claimed) never appears here,
 * and neither does a claim this file merely has not awaited yet — so this is evidence that the two
 * statements really were in flight at once, not that they were started together.
 */
async function waitForBlockedClaim(watcher: TestApi, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rows } = await watcher.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND state = 'active'
          AND query ILIKE '%appointments%reminder_sent_at%'`,
    );
    if (rows[0].n > 0) return;
    if (Date.now() > deadline) throw new Error('no claim ever waited on the row lock: it decided without blocking');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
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

// The two tests below are about the once-only guarantee itself, so they arrange the interleaving
// instead of hoping for one. Promise.all over several claims does not produce it: the pool hands out
// a connection per call, so the calls queue up and each one finishes before the next starts — an
// ordinary SELECT-then-UPDATE passes that shape. What follows holds the row lock in a second session,
// so the claim under test is provably blocked on it, and the answer it gives afterwards is the only
// thing that can be right if the WHERE clause, not the earlier read, decides the claim.

test('a claim that loses to another session\'s commit is told to deliver nothing', async () => {
  const clinic = await seedClinic(api);
  const transport = fakeEmailTransport();
  useEmailTransport(transport);
  const fixture = await seedRemindable(clinic, '1 hour');

  const holder = await connect();
  try {
    // The winner's claim, taken but not yet committed: the row is locked against everyone else.
    await holder.query('BEGIN');
    await holder.query(`UPDATE appointments SET reminder_sent_at = now() WHERE appointment_id = $1`, [
      fixture.appointment_id,
    ]);

    let outcome: boolean | undefined;
    const claim = claimReminder(fixture.appointment_id).then((won) => {
      outcome = won;
      return won;
    });
    // A failed assertion below would otherwise leave this rejection unobserved.
    claim.catch(() => {});

    await waitForBlockedClaim(api);
    assert.equal(outcome, undefined, 'the claim is still waiting on the row lock, not decided');

    // Committing the winner's claim is what the blocked statement now has to look at. It re-reads
    // the row (READ COMMITTED) and finds reminder_sent_at set, so a WHERE clause that says "not
    // reminded yet" matches nothing: the loser is told to deliver nothing.
    await holder.query('COMMIT');

    assert.equal(await claim, false, 'the blocked claim loses to the committed one');
  } finally {
    await holder.end();
  }

  assert.notEqual(await reminderSentAt(fixture.appointment_id), null, "the winner's claim stands");

  // And the loser delivered nothing: a later run finds the row claimed and leaves the patient with
  // no second reminder — not one the winner never sent either.
  await sendReminders();
  assert.deepEqual(await notificationsFor(clinic.patient.user_id), []);
  assert.deepEqual(await deliveries(fixture.appointment_id), []);
  assert.deepEqual(sentTo(transport, await emailOf(clinic.patient.user_id)), []);
});

test('a claim released by a rollback frees the waiter, which then delivers exactly once', async () => {
  const clinic = await seedClinic(api);
  const transport = fakeEmailTransport();
  useEmailTransport(transport);
  const fixture = await seedRemindable(clinic, '1 hour');

  const holder = await connect();
  await holder.query('BEGIN');
  await holder.query('SELECT 1 FROM appointments WHERE appointment_id = $1 FOR UPDATE', [fixture.appointment_id]);

  // The whole job, not just the claim: the run reads its due rows, then waits on the lock here.
  const run = sendReminders();
  run.catch(() => {});
  try {
    await waitForBlockedClaim(api);

    // While the other session holds the lock, nothing has been delivered.
    assert.deepEqual(await notificationsFor(clinic.patient.user_id), []);
    assert.deepEqual(await deliveries(fixture.appointment_id), []);
    assert.deepEqual(sentTo(transport, await emailOf(clinic.patient.user_id)), []);

    // The other session lets go without claiming: the reminder is still owed.
    await holder.query('ROLLBACK');
  } finally {
    await holder.end();
  }

  await run;

  // The blocked run wins, and delivers once: one in-app row, one Delivery, one email.
  const notifications = await notificationsFor(clinic.patient.user_id);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].message, expectedMessage(fixture));
  assert.deepEqual(
    (await deliveries(fixture.appointment_id)).map((d) => [d.kind, d.appointment_id, d.outcome]),
    [['reminder', fixture.appointment_id, 'sent']],
  );
  assert.equal(sentTo(transport, await emailOf(clinic.patient.user_id)).length, 1);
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
  assert.notEqual(await reminderSentAt(fixture.appointment_id), null);
});

test('the interval and the lookahead window stay configuration, at their old values', () => {
  assert.equal(config.reminderIntervalMinutes, 15);
  assert.equal(config.reminderLookaheadHours, 24);
});
