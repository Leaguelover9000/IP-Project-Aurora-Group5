// Starting up is one process contract (ticket 03); shutting down is the other one. A redeploy sends
// SIGTERM and then waits for the old process to go — so what happens between the signal and the exit
// is the difference between a booking that finishes and one that is cut in half.
//
// Everything here is observed from outside the process, the way a platform observes it: what the
// port does, what the in-flight request returns, what the process prints and what it exits with.
// Nothing from ../src is imported on purpose — importing the server would run it in this process,
// with this process's settings, and would prove nothing about what a deploy actually does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import pg from 'pg';
import { useThrowawayDatabase } from '../harness.ts';

const serverDir = path.resolve(import.meta.dirname, '../../');

const STEPS = {
  listener: /\[5\/6\] Listener: listening on http:\/\/localhost:(\d+)/,
  backgroundJob: /\[6\/6\] Background job:/,
};

/** A port nothing is listening on: bound, read, released. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** 'open' means something accepted a connection on that port; 'refused' means nothing did. */
type PortState = 'open' | 'refused';

function probePort(port: number): Promise<PortState> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const settle = (state: PortState) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(state);
    };
    socket.once('connect', () => settle('open'));
    socket.once('error', () => settle('refused'));
    socket.setTimeout(2000, () => settle('refused'));
  });
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until the port refuses connections, or gives up: the listener has to be released. */
async function waitForRefused(port: number, timeoutMs = 5000): Promise<PortState> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await probePort(port);
    if (state === 'refused' || Date.now() > deadline) return state;
    await delay(20);
  }
}

interface ServerProcess {
  /** Everything written to stdout and stderr so far, in the order it was written. */
  output(): string;
  running(): boolean;
  /** Resolves with the exit code once the process ends. */
  exitCode(): Promise<number | null>;
  waitFor(pattern: RegExp, timeoutMs?: number): Promise<RegExpMatchArray>;
  /** Sends a signal to the process, the way a platform does on redeploy. */
  signal(name: NodeJS.Signals): void;
  stop(): Promise<void>;
}

/**
 * Starts the real server as a deploy does. Every Integration is blanked in the child's environment,
 * so no boot depends on what this machine's shell or server/.env happens to hold.
 */
function startServer(databaseUrl: string, port: number): ServerProcess {
  const child = spawn(process.execPath, ['src/index.ts'], {
    cwd: serverDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      PORT: String(port),
      NODE_ENV: 'test',
      JWT_SECRET: 'aurora-shutdown-test-secret',
      CLINIC_TIMEZONE: 'Asia/Manila',
      GOOGLE_CALENDAR_ID: '',
      GOOGLE_CREDENTIALS_FILE: '',
      BAIKAL_URL: '',
      BAIKAL_USERNAME: '',
      BAIKAL_PASSWORD: '',
      BAIKAL_CALENDAR_PATH: '',
      RESEND_API_KEY: '',
      EMAIL_FROM: '',
    },
  });

  let text = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => (text += chunk));
  child.stderr.on('data', (chunk: string) => (text += chunk));

  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));

  return {
    output: () => text,
    running: () => child.exitCode === null && child.signalCode === null,
    exitCode: () => exited,
    async waitFor(pattern, timeoutMs = 30_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const match = text.match(pattern);
        if (match) return match;
        if (!this.running()) {
          await delay(50); // let the pipes deliver whatever the process wrote last
          const last = text.match(pattern);
          if (last) return last;
          throw new Error(`The server exited (code ${child.exitCode}) without printing ${pattern}:\n${text}`);
        }
        if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${pattern}:\n${text}`);
        await delay(20);
      }
    },
    signal(name) {
      child.kill(name);
    },
    async stop() {
      if (this.running()) child.kill('SIGKILL');
      await exited;
    },
  };
}

/** A client of its own, for the statements this file runs against the throwaway database. */
async function connect(databaseUrl: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  return client;
}

/**
 * Waits until the server is serving an INSERT into "users" that cannot proceed because this file
 * holds the table's lock. That is the evidence the request is genuinely in flight — inside the
 * handler, past the password hashing, waiting on the database — rather than merely sent.
 */
async function waitForInFlightSignup(watcher: pg.Client, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rows } = await watcher.query<{ n: string }>(
      `SELECT count(*) AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock' AND state = 'active'
         AND query ILIKE '%insert into "users"%'`,
    );
    if (Number(rows[0].n) > 0) return;
    if (Date.now() > deadline) throw new Error('no blocked sign-up appeared: the request never reached the database');
    await delay(20);
  }
}

test('SIGTERM drains an in-flight request, refuses the next one, and exits 0', async () => {
  const { url } = await useThrowawayDatabase();
  const port = await freePort();
  const server = startServer(url, port);

  // Two clients of this file's own: one holds the lock, one watches what the server is doing.
  const locker = await connect(url);
  const watcher = await connect(url);

  try {
    await server.waitFor(STEPS.listener);
    await server.waitFor(STEPS.backgroundJob);

    // Hold every write to "users" in an uncommitted transaction. The sign-up below is a request the
    // server is really serving and really cannot finish — a stand-in for a booking mid-flight.
    await locker.query('BEGIN');
    await locker.query('LOCK TABLE users IN ACCESS EXCLUSIVE MODE');

    const email = `drain-${randomBytes(4).toString('hex')}@example.com`;
    const inFlight = fetch(`http://127.0.0.1:${port}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Drain Test Patient', email, password: 'patient123' }),
    });
    await waitForInFlightSignup(watcher);

    // The signal a redeploy sends. Everything after this is what the old process does with the work
    // it already accepted.
    const signalledAt = Date.now();
    server.signal('SIGTERM');

    // New connections are refused from here on: the listener is gone, so a health probe from the
    // platform gets a refusal instead of a served request.
    assert.equal(await waitForRefused(port), 'refused');
    await assert.rejects(
      () => fetch(`http://127.0.0.1:${port}/api/health`),
      'a request arriving after the signal must not be served',
    );

    // The request that was already being served is still being served: it has not been cut, and it
    // has not been answered with an error either.
    assert.equal(server.running(), true);
    const settled = await Promise.race([
      inFlight.then(() => 'settled', () => 'settled'),
      delay(500).then(() => 'pending' as const),
    ]);
    assert.equal(settled, 'pending', 'the in-flight request was severed instead of being drained');

    // Let it finish. The response is the ordinary one the endpoint always gives.
    await locker.query('ROLLBACK');
    const response = await inFlight;
    assert.equal(response.status, 201);
    assert.equal(typeof (await response.json()).user_id, 'number');

    const code = await server.exitCode();
    const elapsed = Date.now() - signalledAt;
    assert.equal(code, 0, `expected exit code 0:\n${server.output()}`);
    assert.ok(elapsed < 8000, `the drain took ${elapsed}ms, so it waited for the bound instead of the request`);

    // The row the request committed is in the database: the work was finished, not merely replied to.
    const stored = await watcher.query<{ n: string }>('SELECT count(*) AS n FROM users WHERE email = $1', [email]);
    assert.equal(Number(stored.rows[0].n), 1);

    // The port is released for good.
    assert.equal(await probePort(port), 'refused');
  } finally {
    await server.stop();
    await locker.end().catch(() => {});
    await watcher.end().catch(() => {});
  }

  const output = server.output();
  // The order an operator reads in a redeploy log: the signal, the job stopping, the exit.
  assert.match(output, /\[shutdown\] SIGTERM: no new connections/);
  assert.match(output, /\[shutdown\] Background job: stopped/);
  const signalAt = output.search(/\[shutdown\] SIGTERM/);
  const jobAt = output.search(/\[shutdown\] Background job: stopped/);
  assert.ok(signalAt < jobAt, `the shutdown steps are out of order:\n${output}`);
  assert.doesNotMatch(output, /Drain bound/, `the drain bound was reached, so a request was cut:\n${output}`);
});

test('SIGTERM with nothing in flight exits 0 at once and stops answering', async () => {
  const { url } = await useThrowawayDatabase();
  const port = await freePort();
  const server = startServer(url, port);

  try {
    await server.waitFor(STEPS.listener);
    await server.waitFor(STEPS.backgroundJob);
    assert.equal(await probePort(port), 'open');

    const signalledAt = Date.now();
    server.signal('SIGTERM');
    const code = await server.exitCode();
    const elapsed = Date.now() - signalledAt;

    assert.equal(code, 0, `expected exit code 0:\n${server.output()}`);
    // Nothing was left holding the process open. The reminder interval is the handle that would: if
    // shutdown did not clear it, this await above would still be waiting and the test would fail on
    // its own timeout instead of on an assertion.
    assert.ok(elapsed < 5000, `the process took ${elapsed}ms to exit, so something kept it alive`);
    assert.equal(await probePort(port), 'refused');
  } finally {
    await server.stop();
  }

  const output = server.output();
  assert.match(output, /\[shutdown\] SIGTERM: no new connections/);
  assert.match(output, /\[shutdown\] Background job: stopped/);
  assert.doesNotMatch(output, /Drain bound/, `nothing was in flight, so nothing should have been cut:\n${output}`);
});
