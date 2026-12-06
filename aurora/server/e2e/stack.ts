// The local stack the three end-to-end flows run against, and nothing else.
//
// What it brings up, in the order a deployment would:
//
//   1. a throwaway PostgreSQL database, created empty and dropped at the end along with every session
//      that opened it;
//   2. the real migrations and the real seed data, run as their own processes (`src/db/migrate.ts`,
//      `src/db/seed.ts`) so the schema and the demo clinic are the ones the repository ships;
//   3. one Radicale container, publishing CalDAV on a free loopback port, with one calendar
//      collection created for this run — a run cannot see another run's objects;
//   4. a stand-in for Resend: a few dozen lines of `node:http` that answers the way Resend's send
//      endpoint does, and keeps what it was handed. The email Integration is on and points here
//      through RESEND_BASE_URL, so Delivery rows are written by the real seam — no test ever opens a
//      mailbox, and no key leaves the machine;
//   5. the frontend the server serves: the Astro build in `web/dist`, built here when it is missing;
//   6. the real server (`node src/index.ts`) on a free port, started as a deploy starts it.
//
// Everything is torn down at the end: the server by SIGTERM (its own graceful shutdown), the
// container by `docker rm --force --volumes`, the database by DROP ... WITH (FORCE). Every name —
// database, container, collection — carries this run's suffix, so two runs in a row cannot collide
// and a crashed run leaves nothing a later run trips over.
//
// Why the numbers below are what they are:
//   * the reminder cadence is narrowed to six seconds (0.1 minutes) and the window to two hours, so the
//     reminder job is exercised by the process's own timer, in seconds, instead of a test-only trigger.
//     Two hours rather than one is what keeps the flow honest at the edge of a clinic day: a half-hour
//     appointment has to start at least half an hour from now and may not run past midnight, so in the
//     last part of a clinic day it can sit more than an hour ahead — inside a two-hour window, outside
//     a one-hour one. The twenty-four-hour default would make the assertions depend on tomorrow not
//     existing;
//   * the clinic time zone is the clinic's own (Asia/Manila), so the calendar payload and the reminder
//     window are checked against wall-clock times a person can read off the seed data.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import path from 'node:path';
import pg from 'pg';

/** The server workspace, which every child process below runs from. */
export const SERVER_DIR = path.resolve(import.meta.dirname, '..');

/** The workspace root, where a frontend build is started from. */
export const WORKSPACE_DIR = path.resolve(SERVER_DIR, '..');

/** Where flow reports, screenshots and logs are staged. Outside the repository, on purpose. */
export const STAGING_DIR = '/tmp/aurora-e2e';

/** The clinic's zone: no daylight saving, so a wall clock is the UTC instant plus eight hours. */
export const CLINIC_TIMEZONE = 'Asia/Manila';

/** The CalDAV server. Already pulled on this machine; a deploy would point at a real Baikal. */
export const RADICALE_IMAGE = 'tomsquest/docker-radicale:latest';

export const REMINDER_INTERVAL_MINUTES = 0.1;
export const REMINDER_LOOKAHEAD_HOURS = 2;

/**
 * The startup line that reports the cadence, built from the constant above rather than written twice.
 * The value is fractional here, so the decimal point is escaped before it can match anything.
 */
const REMINDER_JOB_LINE = new RegExp(
  `\\[6/6\\] Background job: appointment reminders every ${String(REMINDER_INTERVAL_MINUTES).replace('.', '\\.')} minutes`,
);

/** The one message id shape the stub answers with, so a Delivery row can be checked against it. */
export const STUB_MESSAGE_ID_PREFIX = 'e2e-message-';

/**
 * Every variable that switches an Integration on, blanked before a child process starts. A
 * developer's shell or server/.env must not be able to reach a real provider from this stack.
 */
const BLANK_INTEGRATIONS: Record<string, string> = {
  GOOGLE_CALENDAR_ID: '',
  GOOGLE_CREDENTIALS_FILE: '',
  BAIKAL_URL: '',
  BAIKAL_USERNAME: '',
  BAIKAL_PASSWORD: '',
  BAIKAL_CALENDAR_PATH: '',
  RESEND_API_KEY: '',
  EMAIL_FROM: '',
  RESEND_BASE_URL: '',
  REMINDER_INTERVAL_MINUTES: '',
  REMINDER_LOOKAHEAD_HOURS: '',
};

export interface StubMessage {
  /** The provider's identifier this attempt was answered with. */
  readonly id: string;
  readonly to: string;
  readonly subject: string;
}

export interface EmailStub {
  /** The base address to point RESEND_BASE_URL at. */
  readonly url: string;
  /** Every message handed to the stub, in the order it arrived. */
  readonly messages: readonly StubMessage[];
  close(): Promise<void>;
}

export interface StackQuery {
  <T extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<T[]>;
}

export interface Stack {
  /** The origin the browser and the assertions talk to: `http://127.0.0.1:<port>`. */
  readonly origin: string;
  /** The throwaway database's name, for the report. */
  readonly database: string;
  /** The CalDAV collection this run wrote to, e.g. "aurora-e2e-ab12cd34/default". */
  readonly calendarPath: string;
  /** The Radicale base address, without the collection. */
  readonly radicaleUrl: string;
  readonly emailStub: EmailStub;
  /** SQL against the stack's own database, for asserting stored rows. */
  readonly query: StackQuery;
  /** Everything the stack did, in order, for the report. */
  readonly log: readonly string[];
  /** Everything the server printed, for the report and for a failure nobody expected. */
  serverOutput(): string;
  stop(): Promise<void>;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const runId = () => randomBytes(4).toString('hex');

/** A port nothing is listening on: bound, read, released. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/**
 * Credentials and host for the server that creates the throwaway database — never the app's
 * DATABASE_URL. Mirrors the unit suite's harness, so `npm test` and `npm run test:e2e` agree about
 * which PostgreSQL they use; TEST_DATABASE_URL points both elsewhere.
 */
function maintenanceUrl(): URL {
  const override = process.env.TEST_DATABASE_URL;
  const url = new URL(override || 'postgres://localhost');
  if (!override) {
    url.hostname = process.env.PGHOST || 'localhost';
    url.port = process.env.PGPORT || '5432';
    url.username = process.env.PGUSER || process.env.USER || '';
    url.password = process.env.PGPASSWORD ?? '';
    url.pathname = '/postgres'; // a database that already exists; this stack only creates and drops
  }
  return url;
}

function databaseUrlFor(name: string): string {
  const url = maintenanceUrl();
  url.pathname = `/${name}`;
  return url.toString();
}

/** A child process's environment: this machine's, minus every Integration, plus what is asked for. */
function childEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ...BLANK_INTEGRATIONS, ...overrides };
}

/** Runs one of the server's own scripts in a child process and returns what it printed. */
function runNode(script: string, env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { cwd: SERVER_DIR, env: childEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => (output += chunk));
    child.stderr.on('data', (chunk: string) => (output += chunk));
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) return resolve(output);
      reject(new Error(`node ${script} exited with code ${code}:\n${output}`));
    });
  });
}

/** Runs one docker command, so no shell is involved and the arguments are exactly these. */
function docker(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => (output += chunk));
    child.stderr.on('data', (chunk: string) => (output += chunk));
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) return resolve(output.trim());
      reject(new Error(`docker ${args.join(' ')} exited with code ${code}:\n${output}`));
    });
  });
}

/** Runs one npm script in the workspace root, for the frontend the server serves. */
function runNpm(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('npm', args, { cwd: WORKSPACE_DIR, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => (output += chunk));
    child.stderr.on('data', (chunk: string) => (output += chunk));
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) return resolve(output);
      reject(new Error(`npm ${args.join(' ')} exited with code ${code}:\n${output}`));
    });
  });
}

/**
 * The stand-in for Resend. It answers a send the way the real endpoint does — 200 with the
 * provider's identifier for the message — and keeps the address and subject so the report can say
 * what the stack mailed. It is not an assertion surface: the Delivery rows are.
 */
async function startEmailStub(): Promise<EmailStub> {
  const messages: StubMessage[] = [];
  let sent = 0;

  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => (body += chunk));
    request.on('end', () => {
      if (request.method !== 'POST' || !(request.url ?? '').endsWith('/emails')) {
        response.writeHead(404, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ message: 'not found' }));
      }
      // A real Resend answers 401 for a key it does not know; requiring the header here keeps the
      // stack honest about the adapter actually sending one.
      if (!request.headers.authorization?.startsWith('Bearer ')) {
        response.writeHead(401, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ message: 'Missing API key' }));
      }
      let payload: { to?: unknown; subject?: unknown } = {};
      try {
        payload = JSON.parse(body) as { to?: unknown; subject?: unknown };
      } catch {
        response.writeHead(400, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ message: 'Invalid JSON' }));
      }
      sent += 1;
      const id = `${STUB_MESSAGE_ID_PREFIX}${sent}`;
      messages.push({
        id,
        to: Array.isArray(payload.to) ? String(payload.to[0] ?? '') : String(payload.to ?? ''),
        subject: String(payload.subject ?? ''),
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    messages,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Waits until Radicale answers at all: it prints "server ready" long before its socket dances. */
async function waitForRadicale(url: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(`${url}/`, { redirect: 'manual' });
      if (response.status < 500) return;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`Radicale did not answer at ${url} within ${timeoutMs}ms`);
    await delay(200);
  }
}

/**
 * Creates this run's calendar collection on the container: the parent folder first (CalDAV requires
 * it), then the collection itself, announcing the component type Aurora writes.
 */
async function createCalendar(radicaleUrl: string, collection: string): Promise<void> {
  const parent = await fetch(`${radicaleUrl}/${collection}/`, { method: 'MKCOL' });
  if (!parent.ok && parent.status !== 405) throw new Error(`Radicale refused MKCOL /${collection}/: ${parent.status}`);

  const created = await fetch(`${radicaleUrl}/${collection}/default/`, {
    method: 'MKCALENDAR',
    headers: { 'content-type': 'application/xml; charset=utf-8' },
    body:
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:set><D:prop>' +
      '<D:displayname>Aurora end-to-end</D:displayname>' +
      '<C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>' +
      '</D:prop></D:set></C:mkcalendar>',
  });
  if (!created.ok && created.status !== 405) throw new Error(`Radicale refused MKCALENDAR: ${created.status}`);
}

interface ServerProcess {
  output(): string;
  running(): boolean;
  waitFor(pattern: RegExp, timeoutMs?: number): Promise<void>;
  stop(): Promise<number | null>;
}

/**
 * Starts the real server the way a deploy does, and waits for the last startup step.
 *
 * Every member is a closure over `child`, not a method reading `this`: these are handed around and
 * destructured by the flows, and a method that depended on `this` would break silently the day one of
 * them was pulled out of the object.
 */
function startServer(env: Record<string, string>): ServerProcess {
  const child: ChildProcess = spawn(process.execPath, ['src/index.ts'], {
    cwd: SERVER_DIR,
    env: childEnv(env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let text = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => (text += chunk));
  child.stderr?.on('data', (chunk: string) => (text += chunk));

  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  const running = () => child.exitCode === null && child.signalCode === null;

  return {
    output: () => text,
    running,
    waitFor: async (pattern: RegExp, timeoutMs = 60_000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (pattern.test(text)) return;
        if (!running()) {
          await delay(50); // let the pipes deliver whatever the process wrote last
          if (pattern.test(text)) return;
          throw new Error(`The server exited (code ${child.exitCode}) without printing ${pattern}:\n${text}`);
        }
        if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${pattern}:\n${text}`);
        await delay(20);
      }
    },
    stop: async () => {
      if (!running()) return exited;
      child.kill('SIGTERM');
      // Its own drain is bounded at 10s; past that the process is not going to leave on its own.
      const bound = setTimeout(() => child.kill('SIGKILL'), 15_000);
      bound.unref();
      const code = await exited;
      clearTimeout(bound);
      return code;
    },
  };
}

/**
 * Brings the whole stack up and returns the handles the flows need. Every step is written to the
 * returned `log`, and the server's own output is kept for the report.
 */
export async function startStack(): Promise<Stack> {
  const log: string[] = [];
  const step = (message: string) => {
    log.push(message);
    console.log(`[stack] ${message}`);
  };

  fs.mkdirSync(path.join(STAGING_DIR, 'screenshots'), { recursive: true });
  const serverLogPath = path.join(STAGING_DIR, 'server.log');
  fs.writeFileSync(serverLogPath, '');

  const id = runId();

  // ---- 1. the database -------------------------------------------------------------------
  const database = `aurora_e2e_${Date.now().toString(36)}_${id}`;
  const admin = new pg.Client({ connectionString: maintenanceUrl().toString() });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${database}"`);
  const databaseUrl = databaseUrlFor(database);
  step(`database: created ${database}`);

  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const query: StackQuery = async (text, values) => (await client.query(text, values as unknown[] | undefined)).rows;

  let server: ServerProcess | undefined;
  let containerName: string | undefined;
  let stub: EmailStub | undefined;
  let stopped = false;

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;

    if (server) {
      const code = await server.stop();
      fs.writeFileSync(serverLogPath, server.output());
      step(`server: stopped (exit code ${code})`);
    }
    await stub?.close();

    await client.end().catch(() => {});
    // WITH (FORCE) ends anything still attached, so a run that left a connection open cannot make
    // the next run fail on a database nobody can drop.
    await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch((error: unknown) => {
      step(`database: drop failed (${String(error)})`);
    });
    await admin.end().catch(() => {});
    step(`database: dropped ${database}`);

    if (containerName) {
      const remaining = await docker(['rm', '--force', '--volumes', containerName]).catch((error: unknown) => {
        step(`container: remove failed (${String(error)})`);
        return '';
      });
      step(`container: removed ${containerName}${remaining ? ` (${remaining})` : ''}`);
    }
  };

  // A run interrupted from the terminal still cleans up: residue is the one thing this stack must
  // never leave, and Ctrl-C is the ordinary way to interrupt it.
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
  const onSignal = (signal: NodeJS.Signals) => {
    void stop().then(() => process.exit(signal === 'SIGINT' ? 130 : 143));
  };
  for (const signal of signals) process.once(signal, onSignal);

  try {
    // ---- 2. schema and demo data, by the repository's own scripts --------------------------
    const common = { DATABASE_URL: databaseUrl, CLINIC_TIMEZONE, NODE_ENV: 'test' };
    await runNode('src/db/migrate.ts', common);
    step('database: migrations applied by src/db/migrate.ts');
    const seeded = await runNode('src/db/seed.ts', common);
    step(`database: seeded by src/db/seed.ts (${seeded.split('\n')[0]})`);

    // ---- 3. the CalDAV server --------------------------------------------------------------
    const radicalePort = await freePort();
    const radicaleUrl = `http://127.0.0.1:${radicalePort}`;
    const collection = `aurora-e2e-${id}`;
    containerName = `aurora-e2e-radicale-${id}`;
    await docker(['run', '--detach', '--rm', '--name', containerName, '--publish', `127.0.0.1:${radicalePort}:5232`, RADICALE_IMAGE]);
    await waitForRadicale(radicaleUrl);
    await createCalendar(radicaleUrl, collection);
    step(`caldav: ${RADICALE_IMAGE} on ${radicaleUrl}, collection ${collection}/default ready`);

    // ---- 4. the Resend stand-in ------------------------------------------------------------
    stub = await startEmailStub();
    step(`email: stub answering at ${stub.url} (Resend's send contract, no mailbox)`);

    // ---- 5. the frontend the server serves ------------------------------------------------
    // The Express process serves the Astro build, so a stack without it would answer every page with
    // a 404. Built only when it is not there: a machine that already built it pays nothing.
    if (!fs.existsSync(path.join(WORKSPACE_DIR, 'web/dist/book.html'))) {
      step('frontend: no build found, running the workspace build');
      await runNpm(['run', 'build']);
    }
    step('frontend: web/dist is present');

    // ---- 6. the server ---------------------------------------------------------------------
    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    server = startServer({
      DATABASE_URL: databaseUrl,
      PORT: String(port),
      NODE_ENV: 'test',
      JWT_SECRET: 'aurora-e2e-secret-not-a-deployment-value',
      CLINIC_TIMEZONE,
      PUBLIC_ORIGIN: origin,
      BAIKAL_URL: `${radicaleUrl}/`,
      BAIKAL_USERNAME: 'aurora-e2e',
      BAIKAL_PASSWORD: 'aurora-e2e-not-a-real-credential',
      BAIKAL_CALENDAR_PATH: `${collection}/default`,
      RESEND_API_KEY: 're_e2e_key_the_stub_accepts',
      EMAIL_FROM: 'no-reply@aurora.test',
      RESEND_BASE_URL: stub.url,
      REMINDER_INTERVAL_MINUTES: String(REMINDER_INTERVAL_MINUTES),
      REMINDER_LOOKAHEAD_HOURS: String(REMINDER_LOOKAHEAD_HOURS),
    });
    await server.waitFor(/\[5\/6\] Listener: listening on http:\/\/localhost:\d+/);
    await server.waitFor(REMINDER_JOB_LINE);
    step(`server: listening on ${origin}, reminders every ${REMINDER_INTERVAL_MINUTES} min over ${REMINDER_LOOKAHEAD_HOURS} h`);

    const health = await fetch(`${origin}/api/health`);
    if (!health.ok) throw new Error(`the server answered ${health.status} on /api/health`);
    step(`server: /api/health ${health.status}`);

    return {
      origin,
      database,
      calendarPath: `${collection}/default`,
      radicaleUrl,
      emailStub: stub,
      query,
      log,
      serverOutput: () => server?.output() ?? '',
      stop: async () => {
        for (const signal of signals) process.off(signal, onSignal);
        await stop();
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
