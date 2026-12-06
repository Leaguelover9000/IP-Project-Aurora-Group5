// S1 through the configuration: with only the Baikal block filled in, the registry is Baikal alone,
// and the whole appointment lifecycle runs through the process-wide calendar seam to real calendar
// objects — with the network replaced by the in-memory CalDAV fake.
//
// The Baikal settings are set before the app is imported (harness options), because the provider set
// is decided once from configuration. Google is left blank, so "Baikal only works on its own" is not
// a claim about the adapter but about the registry a deployment would actually build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { useTestApi } from '../harness.ts';
import { fakeCalDavServer } from '../support/fake-caldav.ts';
import { seedAppointment, seedClinic, SLOT_DATE, SLOT_END, SLOT_START } from '../support/clinic.ts';

const PASSWORD = 'baikal-super-secret-password';
const CALENDAR_PATH = 'calendars/aurora/default';

const api = await useTestApi({
  env: {
    CLINIC_TIMEZONE: 'Asia/Manila',
    BAIKAL_URL: 'https://dav.clinic.example/dav.php',
    BAIKAL_USERNAME: 'aurora-writer',
    BAIKAL_PASSWORD: PASSWORD,
    BAIKAL_CALENDAR_PATH: CALENDAR_PATH,
  },
});

const { calendar } = await import('../../src/integrations/calendar/seam.ts');
const { configuredProviders } = await import('../../src/integrations/calendar/seam.ts');
const { decodeIdentity, useCalDavTransport } = await import('../../src/integrations/calendar/baikal.ts');
import type { CalDavTransport } from '../../src/integrations/calendar/caldav.ts';

const server = fakeCalDavServer();
useCalDavTransport(server.transport);

const clinic = await seedClinic(api);

// The facts a calendar needs, written by hand: the fixture's slot is 09:00-09:30 on 1 June 2099,
// which in Asia/Manila (UTC+8) is 01:00Z-01:30Z.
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

async function providerRows(appointmentId: number) {
  const { rows } = await api.query<{ provider: string; state: string; external_identity: string | null }>(
    `SELECT provider, state, external_identity FROM provider_states WHERE appointment_id = $1 ORDER BY provider`,
    [appointmentId],
  );
  return rows;
}

test('with only Baikal configured, the registry holds Baikal and never Google', () => {
  assert.deepEqual(
    configuredProviders().map((provider) => provider.name),
    ['baikal'],
  );
  // The process-wide seam a booking actually uses is the same registry.
  assert.deepEqual(
    calendar.providers.map((provider) => provider.name),
    ['baikal'],
  );
});

test('booking creates exactly one object, and the recorded identity is the path and its ETag', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const objectPath = `/dav.php/${CALENDAR_PATH}/aurora-appointment-${appointmentId}.ics`;

  await calendar.booked(facts(appointmentId));

  // One calendar object, with the clinic's morning written in UTC.
  assert.equal(server.objects.size, 1);
  const body = server.bodyAt(objectPath);
  assert.ok(body, `the appointment should be at ${objectPath}`);
  assert.match(body, /\r\nDTSTART:20990601T010000Z\r\n/);
  assert.match(body, /\r\nDTEND:20990601T013000Z\r\n/);
  assert.match(body, new RegExp(`\\r\\nUID:aurora-appointment-${appointmentId}@aurora\\.local\\r\\n`));

  // Provider State names Baikal, is created, and records what a later update or delete needs.
  const rows = await providerRows(appointmentId);
  assert.equal(rows.length, 1, 'only Baikal was asked');
  assert.equal(rows[0].provider, 'baikal');
  assert.equal(rows[0].state, 'created');
  assert.deepEqual(decodeIdentity(rows[0].external_identity ?? ''), {
    path: objectPath,
    etag: server.objects.get(objectPath)?.etag,
  });
  assert.ok(!(rows[0].external_identity ?? '').includes(PASSWORD), 'the identity never holds the credential');
});

test('the same appointment never becomes a second object, however often the command runs', async () => {
  const appointmentId = await seedAppointment(api, clinic);
  const before = server.objects.size;

  await calendar.booked(facts(appointmentId));
  await calendar.booked(facts(appointmentId));
  await calendar.booked(facts(appointmentId));

  assert.equal(server.objects.size, before + 1, 'three bookings of one appointment made one object');
  assert.equal((await providerRows(appointmentId))[0].state, 'created');
});

test('a create whose write reported no ETag still records the object, and the event still comes off', async () => {
  const appointmentId = await seedAppointment(api, clinic);

  // The write succeeds and says nothing usable about the ETag — a server, or a proxy, that creates
  // the object and hides its identity. Only a re-read can say what the identity is; recording
  // `failed` instead would strand the object: the next removal settles a failed row with no identity
  // to `deleted` without ever asking the provider to delete anything.
  const hidesWriteEtag: CalDavTransport = async (request) => {
    const response = await server.transport(request);
    return request.method === 'PUT' ? { ...response, etag: null } : response;
  };

  useCalDavTransport(hidesWriteEtag);
  try {
    await calendar.booked(facts(appointmentId));
  } finally {
    useCalDavTransport(server.transport);
  }

  const rows = await providerRows(appointmentId);
  assert.equal(rows[0].state, 'created', 'the object exists, so the state says so');
  const identity = decodeIdentity(rows[0].external_identity ?? '');
  assert.equal(identity.path, `/dav.php/${CALENDAR_PATH}/aurora-appointment-${appointmentId}.ics`);
  assert.equal(identity.etag, server.objects.get(identity.path)?.etag, 'the identity is the one the object has');

  // And the object is removable: a cancellation takes it off rather than leaving it behind.
  await calendar.cancelled(appointmentId);
  assert.equal(server.bodyAt(identity.path), null, 'the cancelled appointment left the calendar');
  assert.equal((await providerRows(appointmentId))[0].state, 'deleted');
});

test('cancelling and completing remove the object and record it as deleted', async () => {
  const cancelledId = await seedAppointment(api, clinic);
  await calendar.booked(facts(cancelledId));
  await calendar.cancelled(cancelledId);

  const cancelledPath = (await providerRows(cancelledId))[0].external_identity ?? '';
  assert.equal(decodeIdentity(cancelledPath).path.startsWith('/dav.php/'), true);
  assert.equal(server.bodyAt(decodeIdentity(cancelledPath).path), null, 'the cancelled appointment left the calendar');
  assert.equal((await providerRows(cancelledId))[0].state, 'deleted');

  const completedId = await seedAppointment(api, clinic);
  await calendar.booked(facts(completedId));
  const completedPath = decodeIdentity((await providerRows(completedId))[0].external_identity ?? '').path;
  await calendar.completed(completedId);

  assert.equal(server.bodyAt(completedPath), null, 'the completed visit left the calendar');
  assert.equal((await providerRows(completedId))[0].state, 'deleted');
});

test('deleting a dentist removes that dentist\'s appointments from the calendar', async () => {
  const appointments = [await seedAppointment(api, clinic), await seedAppointment(api, clinic)];
  for (const appointmentId of appointments) await calendar.booked(facts(appointmentId));

  await calendar.dentistDeleted(appointments);

  for (const appointmentId of appointments) {
    const path = decodeIdentity((await providerRows(appointmentId))[0].external_identity ?? '').path;
    assert.equal(server.bodyAt(path), null);
    assert.equal((await providerRows(appointmentId))[0].state, 'deleted');
  }
});
