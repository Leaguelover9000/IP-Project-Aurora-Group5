// S3 (HTTP), the outage half: a database that does not answer is a reportable state, not a crash.
//
// The app is imported here with DATABASE_URL pointing at a TCP port that accepts connections and then
// says nothing — a database that is neither up nor refusing. That is the harder outage of the two:
// a refused connection fails by itself, while a silent one is exactly what makes an unbounded
// healthcheck hang. Nothing in this file reaches a real database, so ../harness.ts is not used: it
// would point the app at a live throwaway database, which is the one thing this test must not have.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import supertest from 'supertest';

// The black hole. Sockets are kept so they can be destroyed at the end rather than leaving the test
// process held open by a connection to nowhere.
const sockets = new Set<net.Socket>();
const silent = net.createServer((socket) => {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  socket.on('error', () => sockets.delete(socket));
});
await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', () => resolve()));
const { port } = silent.address() as net.AddressInfo;

const DATABASE_URL = `postgres://aurora:outage-secret-password@127.0.0.1:${port}/aurora`;
process.env.DATABASE_URL = DATABASE_URL;
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'health-outage-test-secret';
process.env.GOOGLE_CALENDAR_ID = '';
process.env.GOOGLE_CREDENTIALS_FILE = '';

const { app } = await import('../../src/app.ts');
const request = supertest(app);

after(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => silent.close(() => resolve()));
});

async function health() {
  const startedAt = Date.now();
  const res = await request.get('/api/health');
  return { res, elapsed: Date.now() - startedAt };
}

test('an unreachable database is reported as unhealthy, with a non-2xx answer, not a 500', async () => {
  const { res, elapsed } = await health();

  // A healthcheck needs a failure signal, and 503 is the one that means "not able to serve now".
  assert.equal(res.status, 503);
  assert.equal(res.body.status, 'unhealthy');
  assert.deepEqual(res.body.database, { reachable: false });

  // The process is alive and still knows what it was configured with: an outage costs the state of
  // the Integrations nothing, because that comes from configuration, not from the database.
  assert.equal(typeof res.body.uptimeSeconds, 'number');
  assert.deepEqual(res.body.integrations, {
    googleCalendar: 'disabled',
    baikal: 'disabled',
    email: 'disabled',
  });

  // The check is bounded: a silent database cannot hold the answer open.
  assert.ok(elapsed < 5000, `the health check took ${elapsed}ms, so it is not bounded`);
});

test('the endpoint keeps answering while the database stays down', async () => {
  // Twice in a row: no crash, no unhandled rejection from the first failed check, no 500.
  const first = await health();
  const second = await health();
  for (const { res } of [first, second]) {
    assert.equal(res.status, 503);
    assert.equal(res.body.database.reachable, false);
  }
});

test('the outage body leaks no connection string', async () => {
  const { res } = await health();
  const text = JSON.stringify(res.body);
  for (const fragment of ['postgres://', 'outage-secret-password', '127.0.0.1']) {
    assert.equal(text.includes(fragment), false, `the health body contains "${fragment}": ${text}`);
  }
});
