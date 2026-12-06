// Seam S4 (email delivery and allowlist) meets S3 (HTTP API): the real routes over a real database,
// with a fake transport injected through the email seam. No test reaches the network, and no test
// asserts that a private function was called — every expectation is about a Delivery row, the notified
// user, the captured payload, or the HTTP response.
//
// The two words are kept apart everywhere below: a Notification is the in-app row a user reads, a
// Delivery is one attempt to hand one message to one recipient by email.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { useTestApi } from '../harness.ts';
import { fakeEmailTransport } from '../support/fake-email.ts';
import { bearer, seedAppointment, seedClinic, SLOT_DATE, type Clinic } from '../support/clinic.ts';

const api = await useTestApi();
const { useEmailTransport, configuredTransport } = await import('../../src/integrations/email/seam.ts');
const { CLINIC_NAME } = await import('../../src/integrations/email/bodies.ts');
const { notify, NOTIFICATION_KINDS } = await import('../../src/notify.ts');
const { config, DEFAULT_EMAIL_FROM } = await import('../../src/config.ts');

// Email is off by default in a test, exactly as it is when the Integration is not configured.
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

function accountedFor(rows: DeliveryRow[], userId: number) {
  return rows.filter((row) => row.user_id === userId).length;
}

async function emailOf(userId: number) {
  const { rows } = await api.query<{ email: string }>(`SELECT email FROM users WHERE user_id = $1`, [userId]);
  return rows[0].email;
}

async function book(clinic: Clinic, reason = 'Routine cleaning') {
  return api.request
    .post('/api/appointments')
    .set(bearer(clinic.patient))
    .send({ schedule_id: clinic.slot_id, service_id: clinic.service_id, reason });
}

// An appointment the clinic can check in today: the fixture slot is in 2099, and check-in only happens
// on the day.
async function seedTodayAppointment(clinic: Clinic): Promise<number> {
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
  return rows[0].appointment_id;
}

test('booking emails the patient a confirmation and keeps the dentist in the app', async () => {
  const clinic = await seedClinic(api);
  const transport = fakeEmailTransport();
  useEmailTransport(transport);

  const res = await book(clinic);

  assert.equal(res.status, 201);
  assert.deepEqual(res.body, {
    appointment_id: res.body.appointment_id,
    status: 'Pending',
    message: 'Appointment booked',
  });
  const appointmentId = res.body.appointment_id as number;

  // One attempt, one recipient, one Delivery record, carrying the provider's id for the message.
  const patientEmail = await emailOf(clinic.patient.user_id);
  assert.deepEqual(await deliveries(appointmentId), [
    {
      user_id: clinic.patient.user_id,
      recipient: patientEmail,
      kind: 'booking-confirmation',
      appointment_id: appointmentId,
      provider_message_id: 'resend-message-1',
      outcome: 'sent',
      failure_reason: null,
    },
  ]);
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0].to, patientEmail);
  assert.ok(transport.sent[0].subject.length > 0);
  assert.ok(transport.sent[0].text.length > 0);
  assert.ok(transport.sent[0].html.length > 0);

  // The in-app view of the same event: the patient is told, and so is the dentist as before.
  const patientRows = await notificationsFor(clinic.patient.user_id);
  assert.equal(patientRows.length, 1);
  assert.equal(patientRows[0].link, '/my-appointments');
  assert.ok(patientRows[0].message.includes('Dr. Dela Cruz'), patientRows[0].message);
  assert.equal(accountedFor(await deliveries(appointmentId), clinic.dentist.user_id), 0, 'the dentist is not emailed');
  assert.equal((await notificationsFor(clinic.dentist.user_id)).length, 1);
  assert.equal((await notificationsFor(clinic.dentist.user_id))[0].link, '/dentist-appointments');
});

test('the confirmation says the same thing in its plain-text and HTML parts', async () => {
  const clinic = await seedClinic(api);
  const transport = fakeEmailTransport();
  useEmailTransport(transport);

  await book(clinic);

  const [message] = transport.sent;
  // The facts a patient is allowed to be told, in both parts, from the one shared fact set.
  const facts = ['Dr. Dela Cruz', 'Teeth Cleaning', '1 June 2099', '9:00 AM', CLINIC_NAME, 'https://aurora.test/my-appointments'];
  for (const fact of facts) {
    assert.ok(message.text.includes(fact), `text part is missing ${fact}:\n${message.text}`);
    assert.ok(message.html.includes(fact), `HTML part is missing ${fact}:\n${message.html}`);
  }
});

test('cancelling emails the patient, notifies them in the app, and changes no response', async () => {
  const clinic = await seedClinic(api);
  const transport = fakeEmailTransport();
  useEmailTransport(transport);
  const appointmentId = (await book(clinic)).body.appointment_id as number;
  const afterBooking = transport.sent.length;

  const res = await api.request.patch(`/api/appointments/${appointmentId}/cancel`).set(bearer(clinic.patient));

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { message: 'Appointment cancelled' });

  assert.equal(transport.sent.length, afterBooking + 1);
  const cancellation = transport.sent[afterBooking];
  assert.equal(cancellation.to, await emailOf(clinic.patient.user_id));
  assert.match(cancellation.subject, /cancel/i);
  assert.ok(cancellation.text.includes('Dr. Dela Cruz'), cancellation.text);

  // Two attempts on this appointment, each recorded once: the confirmation and the cancellation.
  const rows = await deliveries(appointmentId);
  assert.deepEqual(
    rows.map((row) => [row.kind, row.outcome, row.provider_message_id]),
    [
      ['booking-confirmation', 'sent', 'resend-message-1'],
      ['cancellation', 'sent', 'resend-message-1'],
    ],
  );

  const patientRows = await notificationsFor(clinic.patient.user_id);
  assert.equal(patientRows.filter((row) => /cancel/i.test(row.message)).length, 1, 'the patient is told in the app');
});

test('a booking still succeeds when the email fails, and the failure is recorded with its reason', async () => {
  const clinic = await seedClinic(api);
  const transport = fakeEmailTransport();
  transport.failure = 'Resend refused the message (422): invalid to field';
  useEmailTransport(transport);

  const res = await book(clinic);

  assert.equal(res.status, 201);
  assert.deepEqual(res.body, {
    appointment_id: res.body.appointment_id,
    status: 'Pending',
    message: 'Appointment booked',
  });
  const appointmentId = res.body.appointment_id as number;

  // The booking committed; email trouble did not roll it back.
  const { rows } = await api.query<{ status: string }>(
    `SELECT status FROM appointments WHERE appointment_id = $1`,
    [appointmentId],
  );
  assert.equal(rows[0].status, 'Pending');

  assert.deepEqual(await deliveries(appointmentId), [
    {
      user_id: clinic.patient.user_id,
      recipient: await emailOf(clinic.patient.user_id),
      kind: 'booking-confirmation',
      appointment_id: appointmentId,
      provider_message_id: null,
      outcome: 'failed',
      failure_reason: 'Resend refused the message (422): invalid to field',
    },
  ]);
  // A failed send is not a failed notification: the in-app rows are still written for both people.
  assert.equal((await notificationsFor(clinic.patient.user_id)).length, 1);
  assert.equal((await notificationsFor(clinic.dentist.user_id)).length, 1);
});

test('a check-in still pings the dentist in the app and emails nobody', async () => {
  const clinic = await seedClinic(api);
  const transport = fakeEmailTransport();
  useEmailTransport(transport);
  const appointmentId = await seedTodayAppointment(clinic);

  const res = await api.request
    .patch(`/api/appointments/${appointmentId}/status`)
    .set(bearer(clinic.receptionist))
    .send({ status: 'Checked In' });

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { message: 'Appointment marked Checked In' });
  assert.equal((await notificationsFor(clinic.dentist.user_id)).length, 1);
  assert.deepEqual(transport.sent, []);
  assert.deepEqual(await deliveries(appointmentId), []);
});

test('a low-stock alert stays in the app and emails nobody', async () => {
  const clinic = await seedClinic(api);
  const transport = fakeEmailTransport();
  useEmailTransport(transport);

  const created = await api.request
    .post('/api/inventory')
    .set(bearer(clinic.admin))
    .send({ name: 'Composite resin', category: 'Supplies', unit: 'tube', quantity: 5, reorder_level: 4 });
  assert.equal(created.status, 201);

  const adjusted = await api.request
    .post(`/api/inventory/${created.body.item_id}/adjust`)
    .set(bearer(clinic.admin))
    .send({ change: -2, reason: 'Used', note: 'Two fillings' });

  assert.equal(adjusted.status, 200);
  const adminRows = await notificationsFor(clinic.admin.user_id);
  assert.equal(adminRows.filter((row) => /low stock/i.test(row.message)).length, 1);
  assert.deepEqual(transport.sent, []);
});

test('raised through the chokepoint, only the three patient-facing kinds email', async () => {
  const clinic = await seedClinic(api);
  const transport = fakeEmailTransport();
  useEmailTransport(transport);
  const appointmentId = await seedAppointment(api, clinic);

  // Every kind is raised for the same person with appointment facts attached (the most a caller can
  // do); the chokepoint decides which kinds actually reach a transport.
  for (const kind of NOTIFICATION_KINDS) {
    await notify(clinic.patient.user_id, `${kind} happened`, null, {
      kind,
      email: {
        appointmentId,
        doctorName: 'Dr. Dela Cruz',
        serviceName: 'Teeth Cleaning',
        date: SLOT_DATE,
        startTime: '09:00:00',
      },
    });
  }

  // The in-app path keeps its breadth: one Notification per kind, emailable or not.
  assert.equal((await notificationsFor(clinic.patient.user_id)).length, NOTIFICATION_KINDS.length);

  const emailed = (await deliveries(appointmentId)).map((row) => row.kind).sort();
  assert.deepEqual(emailed, ['booking-confirmation', 'cancellation', 'reminder']);
  assert.equal(transport.sent.length, 3);
});

test('an event raised without appointment facts is still a Notification and emails nothing', async () => {
  const clinic = await seedClinic(api);
  const transport = fakeEmailTransport();
  useEmailTransport(transport);
  const appointmentId = await seedAppointment(api, clinic);

  // This is the reminder path before its email exists: emailable kind, no facts to state yet.
  await notify(clinic.patient.user_id, 'Reminder: your appointment is tomorrow.', '/my-appointments', {
    kind: 'reminder',
  });

  assert.equal((await notificationsFor(clinic.patient.user_id)).length, 1);
  assert.deepEqual(transport.sent, []);
  assert.deepEqual(await deliveries(appointmentId), []);
});

test('with email unconfigured the system runs normally and sends nothing', async () => {
  // The switch is the Integration's state, never the truthiness of a sender address: EMAIL_FROM always
  // has a default, so it could never be the switch.
  assert.equal(config.integrations.email, 'disabled');
  assert.equal(config.emailFrom, DEFAULT_EMAIL_FROM);
  assert.equal(configuredTransport(), null);

  const clinic = await seedClinic(api);
  const res = await book(clinic);

  assert.equal(res.status, 201);
  const appointmentId = res.body.appointment_id as number;
  assert.deepEqual(await deliveries(appointmentId), []);
  assert.equal((await notificationsFor(clinic.patient.user_id)).length, 1, 'the in-app row is still written');

  const cancelled = await api.request.patch(`/api/appointments/${appointmentId}/cancel`).set(bearer(clinic.patient));
  assert.equal(cancelled.status, 200);
  assert.deepEqual(await deliveries(appointmentId), []);
});

test('no email body carries clinical text, even for a patient with a full record', async () => {
  const clinic = await seedClinic(api);
  const transport = fakeEmailTransport();
  useEmailTransport(transport);

  // Clinical material on the patient's record, the visit and the appointment's own reason — every
  // field an email body must never quote.
  await api.query(
    `INSERT INTO patient_records (patient_id, allergies, medical_conditions, medications, notes)
     VALUES ($1, 'CLINICAL_ALLERGY', 'CLINICAL_CONDITION', 'CLINICAL_MEDICATION', 'CLINICAL_PROFILE_NOTE')`,
    [clinic.patient.user_id],
  );
  await api.query(
    `INSERT INTO treatment_records (patient_id, dentist_id, visit_date, chief_complaint, findings, diagnosis,
                                    treatment, materials_used, post_op_notes, aftercare, notes)
     VALUES ($1, $2, current_date, 'CLINICAL_COMPLAINT', 'CLINICAL_FINDING', 'CLINICAL_DIAGNOSIS',
             'CLINICAL_TREATMENT', 'CLINICAL_MATERIAL', 'CLINICAL_POSTOP', 'CLINICAL_AFTERCARE', 'CLINICAL_NOTE')`,
    [clinic.patient.user_id, clinic.dentist.dentist_id],
  );

  const booked = await book(clinic, 'CLINICAL_REASON');
  assert.equal(booked.status, 201);
  const appointmentId = booked.body.appointment_id as number;
  const cancelled = await api.request.patch(`/api/appointments/${appointmentId}/cancel`).set(bearer(clinic.patient));
  assert.equal(cancelled.status, 200);

  const clinical = [
    'CLINICAL_ALLERGY',
    'CLINICAL_CONDITION',
    'CLINICAL_MEDICATION',
    'CLINICAL_PROFILE_NOTE',
    'CLINICAL_COMPLAINT',
    'CLINICAL_FINDING',
    'CLINICAL_DIAGNOSIS',
    'CLINICAL_TREATMENT',
    'CLINICAL_MATERIAL',
    'CLINICAL_POSTOP',
    'CLINICAL_AFTERCARE',
    'CLINICAL_NOTE',
    'CLINICAL_REASON',
    'Routine cleaning',
  ];

  assert.equal(transport.sent.length, 2, 'the confirmation and the cancellation were both emailed');
  for (const message of transport.sent) {
    for (const part of [message.subject, message.text, message.html]) {
      for (const text of clinical) {
        assert.ok(!part.includes(text), `"${text}" reached an email body:\n${part}`);
      }
    }
  }

  // And the bodies are not empty by accident: they carry the appointment facts instead.
  for (const message of transport.sent) {
    assert.ok(message.text.includes('Dr. Dela Cruz'));
    assert.ok(message.text.includes('Teeth Cleaning'));
    assert.ok(message.text.includes('1 June 2099'));
  }
});
