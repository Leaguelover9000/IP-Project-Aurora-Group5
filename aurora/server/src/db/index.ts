import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { config } from '../config.ts';
import * as schema from './schema.ts';

/**
 * How long getting a connection may take, in milliseconds, before the pool gives up on it.
 *
 * A database that accepts the TCP connection and then says nothing — a host that is up while
 * PostgreSQL is frozen, a proxy that has stopped forwarding, a machine that has lost its disk —
 * makes the client's handshake wait for an answer that never comes. pg then has nothing to report:
 * the connect never succeeds and never fails, so a caller waits for ever. A fixed constant, not a
 * setting: no legitimate connection to the clinic's database takes ten seconds.
 *
 * This bounds getting a connection, not running a statement on one: an ordinary request query keeps
 * exactly the semantics it had, and the bound on the work done at startup lives in index.ts beside
 * the steps it bounds.
 */
const CONNECT_TIMEOUT_MS = 10_000;

// Postgres works out "now" and "today" in the session time zone. Use the clinic time zone from
// configuration, so the database, the reminder window in notify.ts and the calendar payloads in
// calendar.ts all agree on what "9am" means, whatever zone the host machine runs in.
export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 10,
  connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  options: `-c TimeZone=${config.clinicTimezone}`,
});

// A backend that disappears under an idle client (a database restart, a failover, an administrator
// terminating the connection) arrives as an 'error' event on the pool. Without a listener an emitted
// 'error' on an EventEmitter ends the process, so this is what turns a database outage into a report
// from the health endpoint instead of a crash.
pool.on('error', (error) => console.error('Database pool: connection lost:', error.message));

export const db = drizzle({ client: pool, schema });
