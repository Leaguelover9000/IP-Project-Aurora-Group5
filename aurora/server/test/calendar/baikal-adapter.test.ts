// S1/S2 over the real Baikal adapter, with the server replaced by an in-memory fake transport that
// answers the way the real one was measured doing. Nothing here reaches the network.
//
// The assertions are about what an observer can see: the requests the adapter made, what the
// "server" now holds, and the identity the adapter hands back to Provider State.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeCalDavServer, pathOf, type FakeCalDavServer } from '../support/fake-caldav.ts';
import { baikalCalendarProvider, decodeIdentity, encodeIdentity, objectPath } from '../../src/integrations/calendar/baikal.ts';
import { fetchTransport } from '../../src/integrations/calendar/caldav.ts';
import type { AppointmentFacts } from '../../src/integrations/calendar/provider.ts';

const PASSWORD = 'baikal-super-secret-password';
const NOW = new Date('2026-12-07T01:00:00Z');

const APPOINTMENT: AppointmentFacts = {
  appointmentId: 42,
  date: '2099-06-01',
  startTime: '09:00:00',
  endTime: '09:30:00',
  patientName: 'Pia Patient',
  patientPhone: '+63 917 000 0000',
  doctorName: 'Dr. Dela Cruz',
  serviceName: 'Teeth Cleaning',
};

// Asia/Manila is UTC+8, so 09:00 on the 1st is 01:00Z — the same hand-computed instant the builder
// test asserts. The path is the calendar the settings name.
const PATH = '/calendars/aurora/default/aurora-appointment-42.ics';

function adapter(server: FakeCalDavServer) {
  return baikalCalendarProvider({
    url: 'https://dav.clinic.example',
    username: 'aurora-writer',
    password: PASSWORD,
    calendarPath: 'calendars/aurora/default',
    clinicTimezone: 'Asia/Manila',
    transport: server.transport,
    now: () => NOW,
  });
}

function authorizationHeader(server: FakeCalDavServer, index = 0): string {
  const headers = server.requests[index].headers;
  const entry = Object.entries(headers).find(([name]) => name.toLowerCase() === 'authorization');
  assert.ok(entry, 'every request must authenticate');
  return entry[1];
}

function headerOf(server: FakeCalDavServer, index: number, name: string): string | null {
  const entry = Object.entries(server.requests[index].headers).find(([key]) => key.toLowerCase() === name);
  return entry?.[1] ?? null;
}

test('booking creates one calendar object, in UTC, authenticated, and asserts "must not already exist"', async () => {
  const server = fakeCalDavServer();
  const identity = await adapter(server).create(APPOINTMENT);

  assert.equal(server.requests.length, 1);
  const [request] = server.requests;
  assert.equal(request.method, 'PUT');
  assert.equal(pathOf(request.url), PATH);
  assert.equal(request.url, `https://dav.clinic.example${PATH}`);

  // Create-once, so the server can tell us the object is already there.
  assert.equal(headerOf(server, 0, 'if-none-match'), '*');
  assert.equal(headerOf(server, 0, 'if-match'), null);
  assert.equal(headerOf(server, 0, 'content-type'), 'text/calendar; charset=utf-8');
  assert.equal(authorizationHeader(server), `Basic ${Buffer.from(`aurora-writer:${PASSWORD}`).toString('base64')}`);

  // The object carries the appointment's UTC times and its deterministic UID.
  const body = server.bodyAt(PATH);
  assert.ok(body, 'the appointment was written');
  assert.match(body, /^BEGIN:VCALENDAR\r\n/);
  assert.match(body, /\r\nUID:aurora-appointment-42@aurora\.local\r\n/);
  assert.match(body, /\r\nDTSTART:20990601T010000Z\r\n/);
  assert.match(body, /\r\nDTEND:20990601T013000Z\r\n/);
  assert.match(body, /\r\nDTSTAMP:20261207T010000Z\r\n/);
  assert.match(body, /\r\nSUMMARY:Teeth Cleaning - Pia Patient\r\n/);

  // The identity is the resource path plus the ETag the server attached to it.
  assert.deepEqual(decodeIdentity(identity), { path: PATH, etag: server.objects.get(PATH)?.etag });
  assert.ok(!identity.includes(PASSWORD), 'the recorded identity must not contain the credential');
});

test('the same appointment never produces a second object, however many times it is booked', async () => {
  const server = fakeCalDavServer();
  const baikal = adapter(server);

  const first = await baikal.create(APPOINTMENT);
  const second = await baikal.create(APPOINTMENT);
  const third = await baikal.create(APPOINTMENT);

  // One object, and every call names the same resource.
  assert.equal(server.objects.size, 1);
  assert.deepEqual([first, second, third].map((identity) => decodeIdentity(identity).path), [PATH, PATH, PATH]);

  // The second and third calls were told "already exists" and updated under the ETag instead of
  // writing a second object: 412, then a conditional PUT.
  assert.deepEqual(
    server.requests.map((request) => request.method),
    ['PUT', 'PUT', 'PROPFIND', 'PUT', 'PUT', 'PROPFIND', 'PUT'],
  );
  assert.equal(headerOf(server, 1, 'if-none-match'), '*');
  assert.match(headerOf(server, 3, 'if-match') ?? '', /^".+"$/, 'the update is guarded by an ETag');

  // The identity still names the object that is there, with its current ETag.
  assert.equal(decodeIdentity(third).etag, server.objects.get(PATH)?.etag);
});

test('cancelling deletes the object under the ETag that was recorded', async () => {
  const server = fakeCalDavServer();
  const baikal = adapter(server);
  const identity = await baikal.create(APPOINTMENT);
  const before = server.objects.get(PATH)?.etag ?? null;

  await baikal.remove(identity);

  const [deleteRequest] = server.requests.slice(-1);
  assert.equal(deleteRequest.method, 'DELETE');
  assert.equal(pathOf(deleteRequest.url), PATH);
  assert.equal(headerOf(server, server.requests.length - 1, 'if-match'), before);
  assert.equal(server.objects.size, 0);
});

test('deleting an object that is already gone is a success, not an error', async () => {
  const server = fakeCalDavServer();
  const baikal = adapter(server);
  const identity = await baikal.create(APPOINTMENT);

  // Somebody else removed it: the DELETE is refused as stale, the re-read finds nothing, and that
  // is the outcome we wanted anyway.
  server.forget(PATH);
  await assert.doesNotReject(baikal.remove(identity));

  assert.deepEqual(
    server.requests.map((request) => request.method),
    ['PUT', 'DELETE', 'PROPFIND'],
  );
});

test('a stale ETag is recovered by re-reading and retrying once, never by duplicating', async () => {
  const server = fakeCalDavServer();
  const baikal = adapter(server);
  const identity = await baikal.create(APPOINTMENT);

  // Between booking and cancelling, the object changed: the recorded ETag is now stale.
  server.interfere(PATH);
  await baikal.remove(identity);

  assert.deepEqual(
    server.requests.map((request) => request.method),
    ['PUT', 'DELETE', 'PROPFIND', 'DELETE'],
  );
  assert.notEqual(
    headerOf(server, 3, 'if-match'),
    decodeIdentity(identity).etag,
    'the retry carries the ETag it just read, not the stale one',
  );
  assert.equal(server.objects.size, 0);
  assert.equal(server.requests.filter((request) => request.method === 'PUT').length, 1, 'nothing was duplicated');
});

test('a second stale rejection is a normal provider failure, with its reason', async () => {
  const server = fakeCalDavServer();
  const baikal = adapter(server);
  const identity = await baikal.create(APPOINTMENT);

  server.interfere(PATH);
  server.interfere(PATH);

  const error = await baikal.remove(identity).then(
    () => assert.fail('a second stale rejection should throw, so the seam can record it as failed'),
    (reason: Error) => reason,
  );

  assert.match(error.message, /stale/i);
  assert.match(error.message, /aurora-appointment-42\.ics/);
  assert.ok(!error.message.includes(PASSWORD), 'a failure reason must never carry the credential');
  assert.equal(server.objects.size, 1, 'the object is still there, so the command stays due');
});

test('an object whose ETag is unknown can still be deleted', async () => {
  const server = fakeCalDavServer();
  const baikal = adapter(server);
  await baikal.create(APPOINTMENT);

  // An identity recorded from a bare path (no ETag) sends no If-Match: nothing to guard with.
  await baikal.remove(PATH);

  assert.equal(headerOf(server, server.requests.length - 1, 'if-match'), null);
  assert.equal(server.objects.size, 0);
});

test('a refused write is reported with the status and the path, and never the credential', async () => {
  const server = fakeCalDavServer();
  const baikal = baikalCalendarProvider({
    url: 'https://dav.clinic.example',
    username: 'aurora-writer',
    password: PASSWORD,
    calendarPath: 'calendars/aurora/default',
    clinicTimezone: 'Asia/Manila',
    now: () => NOW,
    transport: async () => ({ status: 503, etag: null, body: 'Service Unavailable' }),
  });

  const error = await baikal.create(APPOINTMENT).then(
    () => assert.fail('a 503 should throw'),
    (reason: Error) => reason,
  );

  assert.match(error.message, /503/);
  assert.match(error.message, /aurora-appointment-42\.ics/);
  assert.ok(!error.message.includes(PASSWORD), 'a failure reason must never carry the credential');
});

test('a write that reports no usable ETag re-reads the object and records a real identity', async () => {
  // A server, or a proxy in front of one, that creates the object but says nothing usable about its
  // ETag on the write itself. The object exists, so failing here would record `failed` for something
  // that is there — and the next removal would then settle the row to `deleted` without ever asking
  // the provider to delete anything, stranding the object on the calendar for ever.
  for (const reported of [null, '', '   ']) {
    const server = fakeCalDavServer();
    const baikal = baikalCalendarProvider({
      url: 'https://dav.clinic.example',
      username: 'aurora-writer',
      password: PASSWORD,
      calendarPath: 'calendars/aurora/default',
      clinicTimezone: 'Asia/Manila',
      now: () => NOW,
      transport: async (request) => {
        const response = await server.transport(request);
        return request.method === 'PUT' ? { ...response, etag: reported } : response;
      },
    });

    const identity = await baikal.create(APPOINTMENT);

    // The identity is the one the object actually has: re-read with a PROPFIND, not guessed.
    assert.deepEqual(
      decodeIdentity(identity),
      { path: PATH, etag: server.objects.get(PATH)?.etag },
      `a PUT that reported ${JSON.stringify(reported)} should still record the object's real ETag`,
    );
    assert.deepEqual(server.requests.map((request) => request.method), ['PUT', 'PROPFIND']);
  }
});

test('an unquoted ETag header is recorded as a usable If-Match value', async () => {
  const server = fakeCalDavServer();
  const baikal = baikalCalendarProvider({
    url: 'https://dav.clinic.example',
    username: 'aurora-writer',
    password: PASSWORD,
    calendarPath: 'calendars/aurora/default',
    clinicTimezone: 'Asia/Manila',
    now: () => NOW,
    transport: async (request) => {
      const response = await server.transport(request);
      return request.method === 'PUT' ? { ...response, etag: 'bare-etag-1' } : response;
    },
  });

  const identity = await baikal.create(APPOINTMENT);

  // An ETag is a quoted string (RFC 9110); a server that sends it bare is answered in the form the
  // next guarded write has to carry, which is what readEtag has always done.
  assert.deepEqual(decodeIdentity(identity), { path: PATH, etag: '"bare-etag-1"' });
  assert.deepEqual(server.requests.map((request) => request.method), ['PUT'], 'a usable ETag needs no re-read');
});

test('a write that reports no ETag anywhere still fails, and says so', async () => {
  const server = fakeCalDavServer();
  const baikal = baikalCalendarProvider({
    url: 'https://dav.clinic.example',
    username: 'aurora-writer',
    password: PASSWORD,
    calendarPath: 'calendars/aurora/default',
    clinicTimezone: 'Asia/Manila',
    now: () => NOW,
    // The write strips its ETag, and the re-read cannot produce one either: there is no identity to
    // record, so the command must stay due rather than be recorded as done.
    transport: async (request) => {
      const response = await server.transport(request);
      if (request.method === 'PUT') return { ...response, etag: null };
      return { status: 207, etag: null, body: '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"/>' };
    },
  });

  const error = await baikal.create(APPOINTMENT).then(
    () => assert.fail('a write with no identity anywhere should throw'),
    (reason: Error) => reason,
  );

  // Either the re-read or the write itself names the problem; both say there is no ETag to record.
  assert.match(error.message, /ETag/);
  assert.match(error.message, /aurora-appointment-42\.ics/);
});

test('the identity encodes the resource path and its ETag, and reads back exactly', () => {
  const identity = encodeIdentity({ path: PATH, etag: '"abc123"' });

  assert.deepEqual(decodeIdentity(identity), { path: PATH, etag: '"abc123"' });
  assert.deepEqual(decodeIdentity(PATH), { path: PATH, etag: null }, 'a bare path is an identity without an ETag');
  assert.throws(() => decodeIdentity(''), /identity/i);
});

test('the resource path is derived from the appointment, and honours a URL path prefix', () => {
  assert.equal(objectPath('calendars/aurora/default', 42), PATH);

  // A server mounted under a prefix (Baikal's is /dav.php): the prefix is part of the resource path.
  assert.equal(objectPath('/dav.php/calendars/aurora/default/', 7), '/dav.php/calendars/aurora/default/aurora-appointment-7.ics');
});

test('every request is time-boxed, so a hung server cannot hang a request', async () => {
  const timeoutMs = 20;
  // A holder, because the signal is produced inside the injected fetch: TypeScript's flow analysis
  // cannot see an assignment made in a closure, so a plain `let` would be narrowed to null here.
  const observed: { signal: AbortSignal | null } = { signal: null };
  const transport = fetchTransport({
    timeoutMs,
    fetch: async (_url, init) => {
      const signal = init?.signal ?? null;
      observed.signal = signal;
      assert.ok(signal, 'the request must carry an abort signal');
      // A server that never answers: the call has to end when the signal fires.
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
      });
    },
  });

  const started = Date.now();
  const error = await transport({
    method: 'PUT',
    url: 'https://dav.clinic.example/calendars/aurora/default/aurora-appointment-42.ics',
    headers: {},
    body: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n',
  }).then(
    () => assert.fail('a request that never answers must be abandoned'),
    (reason: Error) => reason,
  );

  assert.ok(observed.signal instanceof AbortSignal);
  assert.equal(observed.signal.aborted, true, 'the signal aborted the request');
  assert.ok(Date.now() - started < 5_000, 'the call ended when the time box did');
  assert.match(error.message, /did not answer within 20ms/);
});
