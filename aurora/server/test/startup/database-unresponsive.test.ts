// The startup contract has a third case beside "it works" and "the database said no": a database that
// says nothing at all. A host that accepts the connection while PostgreSQL is frozen, a proxy that
// has stopped forwarding, a machine that has lost its disk — none of them produce an error to report.
// The statement waits, the listener never opens, and the redeploy hangs: a platform healthcheck fails
// (correctly) but nobody gets a reason and nothing ever exits.
//
// So this file spawns the real server, the way a deploy does, against two databases that never
// answer — one that only accepts the TCP connection, one that completes the PostgreSQL handshake and
// then goes quiet — and against a port that refuses the connection outright. Each one has to end the
// process with code 1, a message naming the step and the reason, and no listener, and the port has to
// stay refused for the whole life of the process rather than just at the end.
//
// The bounds are not imported from ../src on purpose. A test that read the server's own constants
// would pass whatever they became, and "the process ended" is not the assertion here: the assertion is
// that it ends inside a window short enough for a deploy to notice. These two numbers restate the
// contract — the pool's connect bound (db/index.ts) and the startup step bound (index.ts) — so a bound
// that is removed, or raised past the window, fails this file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';

const serverDir = path.resolve(import.meta.dirname, '../../');

/** The pool's connect bound: how long getting a connection may take. */
const CONNECT_BOUND_MS = 10_000;
/** The startup step bound: how long a database step may go without an answer. */
const STEP_BOUND_MS = 30_000;
/**
 * Time for the process to start, log, and leave once a bound has fired. Measured generously on
 * purpose: this node has taken up to three seconds to load src/index.ts, and a window that fails a
 * correct boot would be worse than a loose one. It stays well clear of the other bound, so removing
 * either one still shows up here.
 */
const SLACK_MS = 10_000;

const STEPS = {
  migrations: /\[3\/6\] Database migrations:/,
  migrationsFailed: /\[3\/6\] Database migrations: failed: (.+)/,
  listener: /\[5\/6\] Listener:/,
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

/** Binds a server on a random port and resolves with it, so a test can point the database URL at it. */
async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return (server.address() as net.AddressInfo).port;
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

interface ServerProcess {
  /** Everything written to stdout and stderr so far, in the order it was written. */
  output(): string;
  /** True until the process has exited. */
  running(): boolean;
  /** Resolves with the exit code once the process ends. */
  exitCode(): Promise<number | null>;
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
      JWT_SECRET: 'aurora-unresponsive-test-secret',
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
    async stop() {
      if (this.running()) child.kill('SIGKILL');
      await exited;
    },
  };
}

/**
 * What one failing boot did, watched from outside: the port for as long as the process lived, the
 * moment it ended, and what it printed.
 */
interface Observed {
  exitedByItself: boolean;
  code: number | null;
  elapsedMs: number;
  output: string;
  portStates: PortState[];
}

/**
 * Watches the server's port for the whole run — not once at the end — while waiting for the process
 * to end on its own. Nothing may accept a connection to the server, at any moment, ever.
 */
async function watchBoot(server: ServerProcess, port: number, windowMs: number): Promise<Observed> {
  const started = Date.now();
  const portStates: PortState[] = [];
  const deadline = started + windowMs;

  while (server.running() && Date.now() < deadline) {
    portStates.push(await probePort(port));
    await delay(20);
  }

  const exitedByItself = !server.running();
  const code = exitedByItself ? await server.exitCode() : null;
  const elapsedMs = Date.now() - started;
  if (exitedByItself) await delay(50); // let the pipes deliver the last lines
  portStates.push(await probePort(port));

  return { exitedByItself, code, elapsedMs, output: server.output(), portStates };
}

/** The one shared assertion: the boot ended by itself, with code 1, inside its window. */
function assertFailedInsideWindow(observed: Observed, windowMs: number, why: string): void {
  assert.ok(
    observed.exitedByItself,
    `the server was still running ${Math.round(observed.elapsedMs / 1000)}s after it started instead of failing: ${why}\n${observed.output}`,
  );
  assert.equal(observed.code, 1, `expected exit code 1, got ${observed.code}:\n${observed.output}`);
  assert.ok(
    observed.elapsedMs < windowMs,
    `the server took ${Math.round(observed.elapsedMs / 1000)}s to fail, past the ${Math.round(windowMs / 1000)}s bound+slack window: ${why}\n${observed.output}`,
  );
  // Nothing was ever served: the database step failed before the listener existed, and the port the
  // process was told to listen on was refused every single time it was probed.
  assert.doesNotMatch(observed.output, STEPS.listener);
  assert.doesNotMatch(observed.output, STEPS.backgroundJob);
  assert.deepEqual(
    [...new Set(observed.portStates)],
    ['refused'],
    `the listener answered while the database was unresponsive: ${observed.portStates.join(',')}`,
  );
}

// The failure has to read like the ones ticket 03 already prints: the step, then what happened.
function assertNamesTheDatabaseStep(observed: Observed, reason: RegExp): void {
  const match = observed.output.match(STEPS.migrationsFailed);
  assert.ok(match, `no "[3/6] Database migrations: failed: ..." line in:\n${observed.output}`);
  assert.match(match[1], reason, `the reason does not explain what happened:\n${observed.output}`);
}

// ── the PostgreSQL wire protocol, as much of it as a silent database needs ───────────────────────
//
// The second case below cannot be built from a plain net.createServer: pg has to believe it is
// talking to a database before a statement can be left waiting. A backend message is a type byte, a
// length and a payload; the handshake that makes pg hand a client to the pool is AuthenticationOk,
// the server's parameters, BackendKeyData and ReadyForQuery. Nothing more is ever sent, which is
// exactly the database that never answers a query.

function backendMessage(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, 'latin1');
  header.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([header, payload]);
}

function handshake(): Buffer {
  const authenticationOk = Buffer.alloc(4); // int32 0: no password needed
  const backendKeyData = Buffer.alloc(8);
  backendKeyData.writeInt32BE(1234, 0);
  backendKeyData.writeInt32BE(5678, 4);
  const parameters = [
    ['server_version', '16.4'],
    ['client_encoding', 'UTF8'],
    ['DateStyle', 'ISO, MDY'],
    ['integer_datetimes', 'on'],
    ['TimeZone', 'Asia/Manila'],
    ['standard_conforming_strings', 'on'],
  ].map(([name, value]) => backendMessage('S', Buffer.from(`${name}\0${value}\0`, 'utf8')));

  return Buffer.concat([
    backendMessage('R', authenticationOk),
    ...parameters,
    backendMessage('K', backendKeyData),
    backendMessage('Z', Buffer.from('I')), // ReadyForQuery: from here on, silence
  ]);
}

/**
 * A database that accepts the connection, completes the handshake and then never answers a query.
 * The socket stays open, so nothing times out at the transport level — the same thing a frozen
 * PostgreSQL behind a working network looks like.
 */
function silentAfterHandshake(): net.Server {
  return net.createServer((socket) => {
    let greeted = false;
    let buffered = Buffer.alloc(0);
    socket.on('error', () => {}); // the client hanging up is the test finishing, not a failure
    socket.on('data', (chunk: Buffer) => {
      if (greeted) return; // a query arrives and is ignored: the answer that never comes
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length < 4) return;
      const length = buffered.readInt32BE(0);
      if (buffered.length < length) return;

      // pg asks before it speaks: a refusal ('N') is enough for it to continue in the clear.
      if (length === 8 && buffered.readInt32BE(4) === 80877103) {
        socket.write('N');
        buffered = buffered.subarray(8);
        return;
      }

      socket.write(handshake());
      greeted = true;
    });
  });
}

test('a database that accepts the connection and never replies fails the boot instead of hanging it', async () => {
  // The reported defect, exactly: the port is open, the TCP connection succeeds, and nothing the
  // server asks is ever answered. No PostgreSQL is involved at all.
  const silent = net.createServer(() => {
    /* accept the connection, and say nothing, ever */
  });
  const databasePort = await listen(silent);
  const port = await freePort();
  const server = startServer(`postgres://aurora:tests@127.0.0.1:${databasePort}/aurora`, port);

  try {
    const observed = await watchBoot(server, port, CONNECT_BOUND_MS + SLACK_MS);
    assertFailedInsideWindow(observed, CONNECT_BOUND_MS + SLACK_MS, 'a database that never replies');
    assert.match(observed.output, STEPS.migrations);
    assertNamesTheDatabaseStep(observed, /timeout|timed out/i);
    // The boot stopped where it should have: no reachability probe, no listener, no background job.
    assert.doesNotMatch(observed.output, /\[4\/6\] Database:/);
  } finally {
    await server.stop();
    silent.close();
  }
});

test('a database that completes the handshake and then stops answering fails on the step bound', async () => {
  // The other half of the defect, and the one a connect bound alone cannot catch: the connection is
  // made — pg gets its ReadyForQuery — and then the first statement of the migration run is never
  // answered. Nothing raises an error; only the startup bound can end this boot.
  const silent = silentAfterHandshake();
  const databasePort = await listen(silent);
  const port = await freePort();
  const server = startServer(`postgres://aurora:tests@127.0.0.1:${databasePort}/aurora`, port);

  try {
    const observed = await watchBoot(server, port, STEP_BOUND_MS + SLACK_MS);
    assertFailedInsideWindow(observed, STEP_BOUND_MS + SLACK_MS, 'a database that answers the handshake, then nothing');
    assertNamesTheDatabaseStep(observed, new RegExp(`no answer from the database within ${STEP_BOUND_MS / 1000}s`));
    // It waited for the bound rather than failing early for some other reason: this is the statement
    // bound doing the work, not a connect that never happened.
    assert.ok(
      observed.elapsedMs >= STEP_BOUND_MS - 1000,
      `the boot failed after only ${Math.round(observed.elapsedMs / 1000)}s, which is not the step bound:\n${observed.output}`,
    );
  } finally {
    await server.stop();
    silent.close();
  }
});

test('a database that refuses the connection fails at once, with the reason', async () => {
  // The cheap case, and a different path inside pg: there is no connection to time out, the connect
  // is refused outright, and the boot must report that immediately rather than waiting out a bound.
  const databasePort = await freePort(); // nothing is listening on it
  const port = await freePort();
  const server = startServer(`postgres://aurora:tests@127.0.0.1:${databasePort}/aurora`, port);

  try {
    const observed = await watchBoot(server, port, SLACK_MS);
    assertFailedInsideWindow(observed, SLACK_MS, 'a refused connection');
    assertNamesTheDatabaseStep(observed, /ECONNREFUSED|refused/i);
  } finally {
    await server.stop();
  }
});
