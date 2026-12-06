// S3 (HTTP API) meets S4 (email delivery): the recorded email attempts for one appointment, read back
// through the route that exists for exactly that question — "was this patient emailed, and did it
// succeed?".
//
// The rows are written directly, because what the seam writes on a booking is Delivery's own test's
// business; this file is about the reader: which roles may see the record, what a dentist may see, and
// the two normal answers (nothing attempted, appointment not there).
import test from 'node:test';
import assert from 'node:assert/strict';
import { useTestApi } from '../harness.ts';
import { bearer, seedAppointment, seedClinic } from '../support/clinic.ts';

const api = await useTestApi();
const clinic = await seedClinic(api);

interface DeliveryResponse {
  delivery_id: number;
  user_id: number | null;
  recipient: string;
  kind: string;
  provider_message_id: string | null;
  outcome: string;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
}

/** One Delivery row, written the way the seam writes one: opened, then closed with an outcome. */
async function seedDelivery(
  appointmentId: number,
  fields: { kind: string; outcome: 'sent' | 'failed' | 'pending'; providerMessageId?: string; failureReason?: string },
): Promise<number> {
  const { rows } = await api.query<{ delivery_id: number }>(
    `INSERT INTO deliveries (appointment_id, user_id, recipient, kind, outcome, provider_message_id, failure_reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING delivery_id`,
    [
      appointmentId,
      clinic.patient.user_id,
      'patient@example.com',
      fields.kind,
      fields.outcome,
      fields.providerMessageId ?? null,
      fields.failureReason ?? null,
    ],
  );
  return rows[0].delivery_id;
}

function deliveriesOf(appointmentId: number, account = clinic.admin) {
  return api.request.get(`/api/appointments/${appointmentId}/deliveries`).set(bearer(account));
}

test('the email attempts of one appointment are returned oldest first, with their outcome and reason', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const another = await seedAppointment(api, clinic);

  const first = await seedDelivery(appointmentId, {
    kind: 'booking-confirmation',
    outcome: 'failed',
    failureReason: 'Resend refused the message (422): invalid to field',
  });
  const second = await seedDelivery(appointmentId, { kind: 'booking-confirmation', outcome: 'sent', providerMessageId: 'resend-2' });
  const third = await seedDelivery(appointmentId, { kind: 'reminder', outcome: 'sent', providerMessageId: 'resend-3' });
  // Another appointment's attempts, which this route must never mix in.
  await seedDelivery(another, { kind: 'booking-confirmation', outcome: 'sent', providerMessageId: 'not-this-one' });

  const res = await deliveriesOf(appointmentId);
  assert.equal(res.status, 200, res.text);

  const rows = res.body as DeliveryResponse[];
  assert.deepEqual(
    rows.map((row) => [row.delivery_id, row.kind, row.outcome, row.provider_message_id, row.failure_reason]),
    [
      [first, 'booking-confirmation', 'failed', null, 'Resend refused the message (422): invalid to field'],
      [second, 'booking-confirmation', 'sent', 'resend-2', null],
      [third, 'reminder', 'sent', 'resend-3', null],
    ],
    'one entry per attempt, oldest first, scoped to this appointment',
  );

  // The whole record a reader needs, and nothing else on the row: the address it went to, who it was
  // addressed to, and when the two writes happened.
  assert.deepEqual(Object.keys(rows[0]).sort(), [
    'created_at',
    'delivery_id',
    'failure_reason',
    'kind',
    'outcome',
    'provider_message_id',
    'recipient',
    'updated_at',
    'user_id',
  ]);
  assert.equal(rows[0].recipient, 'patient@example.com');
  assert.equal(rows[0].user_id, clinic.patient.user_id);
});

test('an appointment with nothing attempted answers with an empty array', async () => {
  const appointmentId = await seedAppointment(api, clinic);

  const res = await deliveriesOf(appointmentId);

  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, [], 'no row is a normal answer: nothing was attempted, so nothing is claimed');
});

test('a dentist reads only their own appointment, and the other staff roles read any', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  await seedDelivery(appointmentId, { kind: 'booking-confirmation', outcome: 'sent', providerMessageId: 'resend-1' });

  const own = await deliveriesOf(appointmentId, clinic.dentist);
  assert.equal(own.status, 200, own.text);
  assert.equal((own.body as DeliveryResponse[]).length, 1);

  const theirs = await deliveriesOf(appointmentId, clinic.otherDentist);
  assert.equal(theirs.status, 403);
  assert.deepEqual(theirs.body, { error: 'This is not your appointment' });

  for (const account of [clinic.admin, clinic.receptionist]) {
    const allowed = await deliveriesOf(appointmentId, account);
    assert.equal(allowed.status, 200, `${account.role} should read any appointment's deliveries`);
  }
});

test('the route is guarded like the other staff routes: a patient is refused, and so is an anonymous caller', async () => {
  const appointmentId = await seedAppointment(api, clinic);

  const asPatient = await deliveriesOf(appointmentId, clinic.patient);
  assert.equal(asPatient.status, 403);

  const anonymous = await api.request.get(`/api/appointments/${appointmentId}/deliveries`);
  assert.equal(anonymous.status, 401);
  assert.deepEqual(anonymous.body, { error: 'Please log in first' });
});

test('an appointment that is not there is a 404, and so is an id that is not a whole number', async () => {
  const missing = await deliveriesOf(9_999_999);
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.body, { error: 'Appointment not found' });

  // `toId` answers 404 rather than 400: a malformed id is a record that does not exist, never a
  // validation problem of this endpoint.
  const malformed = await deliveriesOf(0);
  assert.equal(malformed.status, 404);
  assert.deepEqual(malformed.body, { error: 'Appointment not found' });
});
