// Starting the server is a process contract, not a function's return value: the schema has to be up
// to date before anything can connect, a failure has to end the process, and the order has to be
// readable in the log. So this file runs the real server the way a deploy does — `node src/index.ts`
// in a child process, against a throwaway database that has no tables — and watches three things
// from outside: what it prints, what it exits with, and whether the port ever answers.
//
// Nothing from ../src is imported here on purpose. Importing the app would run it in this process,
// with this process's settings, and would prove nothing about what a deploy actually does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import pg from 'pg';
import { useThrowawayDatabase } from '../harness.ts';

const serverDir = path.resolve(import.meta.dirname, '../../');

// The migration set the server has to record: the entries committed in the journal beside the SQL
// files. Read from the migrations themselves rather than from the server's own output, so a new
// migration added by later work needs no edit here — and a server that skipped one still fails.
const journal = JSON.parse(fs.readFileSync(path.resolve(serverDir, 'drizzle/meta/_journal.json'), 'utf8')) as {
  entries: unknown[];
};
const COMMITTED_MIGRATIONS = journal.entries.length;
assert.ok(COMMITTED_MIGRATIONS >= 4, `expected the four committed migrations at least, found ${COMMITTED_MIGRATIONS}`);

// Hand-written from the spec's fixed sequence — configuration, then the Integration summary, then
// migrations, then the database answering, then the listener, then the background job. One line
// per step, so an operator reading a deploy log can name the step that failed.
const STEPS = {
  configuration: /\[1\/6\] Configuration: validated/,
  integrations: /\[2\/6\] Integrations:/,
  migrations: /\[3\/6\] Database migrations:/,
  reachable: /\[4\/6\] Database: reachable/,
  listener: /\[5\/6\] Listener: listening on http:\/\/localhost:(\d+)/,
  backgroundJob: /\[6\/6\] Background job:/,
};

const ALL_STEPS = [STEPS.configuration, STEPS.integrations, STEPS.migrations, STEPS.reachable, STEPS.listener, STEPS.backgroundJob];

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

interface ServerProcess {
  /** Everything written to stdout and stderr so far, in the order it was written. */
  output(): string;
  /** True until the process has exited. */
  running(): boolean;
  /** Resolves with the exit code once the process ends. */
  exitCode(): Promise<number | null>;
  /** Resolves at the first line matching the pattern; rejects if the process exits or time runs out. */
  waitFor(pattern: RegExp, timeoutMs?: number): Promise<RegExpMatchArray>;
  stop(): Promise<void>;
}

/**
 * Starts the real server as a deploy does. Every Integration is blanked in the child's environment,
 * so no boot depends on what this machine's shell or server/.env happens to hold; `overrides` is how
 * a test asks for the environment a particular deploy would have (production, say).
 */
function startServer(databaseUrl: string, port: number, overrides: Record<string, string> = {}): ServerProcess {
  const child = spawn(process.execPath, ['src/index.ts'], {
    cwd: serverDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      PORT: String(port),
      NODE_ENV: 'test',
      JWT_SECRET: 'aurora-startup-test-secret',
      CLINIC_TIMEZONE: 'Asia/Manila',
      GOOGLE_CALENDAR_ID: '',
      GOOGLE_CREDENTIALS_FILE: '',
      BAIKAL_URL: '',
      BAIKAL_USERNAME: '',
      BAIKAL_PASSWORD: '',
      BAIKAL_CALENDAR_PATH: '',
      RESEND_API_KEY: '',
      EMAIL_FROM: '',
      ...overrides,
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
    async stop() {
      if (this.running()) child.kill('SIGKILL');
      await exited;
    },
  };
}

/** Runs one statement against the throwaway database, from this process, to see what the boot did. */
async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  databaseUrl: string,
  text: string,
): Promise<T[]> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const { rows } = await client.query<T>(text);
    return rows;
  } finally {
    await client.end();
  }
}

async function count(databaseUrl: string, table: string): Promise<number> {
  const rows = await query<{ count: string }>(databaseUrl, `SELECT count(*) AS count FROM ${table}`);
  return Number(rows[0].count);
}

// The endpoint a patient uses to sign up: it needs no account, and it writes a row — so a 201
// proves both that the listener answers and that the migrated schema is really there.
async function registerPatient(port: number): Promise<{ status: number; body: { user_id?: number } }> {
  const email = `boot-${randomBytes(4).toString('hex')}@example.com`;
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Boot Test Patient', email, password: 'patient123' }),
  });
  return { status: res.status, body: (await res.json()) as { user_id?: number } };
}

test('an empty database starts and serves with no manual migration command', async () => {
  const { url } = await useThrowawayDatabase();
  const port = await freePort();

  // Nothing has created a table in this database, and nothing here runs a migration for it.
  assert.equal(await count(url, 'information_schema.tables WHERE table_schema = \'public\''), 0);

  const server = startServer(url, port);
  try {
    await server.waitFor(STEPS.listener);
    await server.waitFor(STEPS.backgroundJob);

    const { status, body } = await registerPatient(port);
    assert.equal(status, 201);
    assert.equal(typeof body.user_id, 'number');

    // The schema the request just wrote into came from the server's own boot.
    assert.equal(await count(url, 'public.users'), 1);
    assert.equal(await count(url, 'drizzle.__drizzle_migrations'), COMMITTED_MIGRATIONS);
  } finally {
    await server.stop();
  }

  const output = server.output();
  // Every step of the fixed order is in the log, at increasing positions.
  const positions = ALL_STEPS.map((pattern) => {
    const index = output.search(pattern);
    assert.notEqual(index, -1, `missing startup step ${pattern} in:\n${output}`);
    return index;
  });
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b), `startup steps are out of order:\n${output}`);

  // The Integration summary is the block an operator reads, and it says what is off.
  assert.match(output, /googleCalendar\s+disabled/);
  assert.match(output, /baikal\s+disabled/);
  assert.match(output, /email\s+disabled/);

  // The old refusal — "no tables, run the migration yourself" — is gone.
  assert.doesNotMatch(output, /db:migrate/);
  assert.doesNotMatch(output, /no tables/i);
});

test('restarting an already up-to-date database is a no-op that still starts cleanly', async () => {
  const { url } = await useThrowawayDatabase();

  const first = startServer(url, await freePort());
  await first.waitFor(STEPS.listener);
  await first.stop();

  const versionsAfterFirstBoot = await count(url, 'drizzle.__drizzle_migrations');
  assert.equal(versionsAfterFirstBoot, COMMITTED_MIGRATIONS);

  const secondPort = await freePort();
  const second = startServer(url, secondPort);
  try {
    await second.waitFor(STEPS.listener);
    await second.waitFor(STEPS.backgroundJob);

    const { status } = await registerPatient(secondPort);
    assert.equal(status, 201);

    // The second boot applied nothing: same versions, no duplicate work.
    assert.equal(await count(url, 'drizzle.__drizzle_migrations'), versionsAfterFirstBoot);
  } finally {
    await second.stop();
  }
});

// Ticket 09's last condition, verified the way a deploy meets it: the same source, the same empty
// database, and only the environment changed. Configuration refuses in production (S6 checks the
// loader itself; this checks the process) and the refusal happens before the migrations, so nothing
// has touched the database and nothing is listening.
test('production refuses to start with no calendar configured; development starts normally', async () => {
  const production = await useThrowawayDatabase();
  const productionPort = await freePort();
  const refused = startServer(production.url, productionPort, {
    NODE_ENV: 'production',
    JWT_SECRET: 'a-long-random-production-secret-for-the-boot-test',
  });

  assert.equal(await refused.exitCode(), 1, `expected a refused start:\n${refused.output()}`);
  const refusal = refused.output();
  assert.match(refusal, /No calendar provider is configured/);
  assert.match(refusal, /GOOGLE_CALENDAR_ID|BAIKAL_URL/); // it names what to set, not just that it is wrong
  assert.doesNotMatch(refusal, STEPS.integrations);
  assert.doesNotMatch(refusal, STEPS.migrations);
  assert.doesNotMatch(refusal, STEPS.listener);
  assert.equal(await probePort(productionPort), 'refused');
  assert.equal(await count(production.url, `information_schema.tables WHERE table_schema = 'public'`), 0);

  // The same environment, not in production: no calendar is normal, and the clinic still runs.
  const development = await useThrowawayDatabase();
  const developmentPort = await freePort();
  const started = startServer(development.url, developmentPort, { NODE_ENV: 'development' });
  try {
    await started.waitFor(STEPS.listener);
    await started.waitFor(STEPS.backgroundJob);
    assert.match(started.output(), /googleCalendar\s+disabled/);
    assert.match(started.output(), /baikal\s+disabled/);
  } finally {
    await started.stop();
  }
});

test('a failing migration exits non-zero, names the reason, and never opens the listener', async () => {
  const { url } = await useThrowawayDatabase();

  // Break the migration the way a real deploy breaks — a table it has to create is already there,
  // so the first statement group fails exactly as a bad or half-applied migration would.
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('CREATE TABLE users (user_id integer PRIMARY KEY)');
  } finally {
    await client.end();
  }

  const port = await freePort();
  const server = startServer(url, port);
  const observed: PortState[] = [];
  try {
    // Watch the port for the whole run. Nothing may accept a connection at any moment, before the
    // failure or after it.
    const deadline = Date.now() + 20_000;
    while (server.running() && Date.now() < deadline) {
      observed.push(await probePort(port));
      await delay(20);
    }
    const exitedByItself = !server.running();
    const code = exitedByItself ? await server.exitCode() : null;
    await delay(50); // let the pipes deliver the last lines

    const output = server.output();
    assert.ok(exitedByItself, `the server was still running after 20s instead of failing:\n${output}`);
    assert.equal(code, 1, `expected exit code 1, got ${code}:\n${output}`);
    assert.match(output, /relation "users" already exists/);
    assert.match(output, /Database migrations: failed/i);
    assert.doesNotMatch(output, STEPS.listener);
    assert.doesNotMatch(output, STEPS.backgroundJob);

    // Nothing was half-applied: the pending migrations run in one transaction, so it is all or
    // nothing, and no version is recorded — the next start retries from the same place.
    assert.equal(await count(url, 'drizzle.__drizzle_migrations'), 0);
    assert.equal(await count(url, 'information_schema.tables WHERE table_name = \'appointments\''), 0);
  } finally {
    await server.stop();
  }

  // And the port, watched throughout the run, was refused every single time.
  observed.push(await probePort(port));
  assert.ok(observed.length > 0, 'the port was never probed');
  assert.deepEqual([...new Set(observed)], ['refused'], `the listener answered while the migration was failing: ${observed.join(',')}`);
});
