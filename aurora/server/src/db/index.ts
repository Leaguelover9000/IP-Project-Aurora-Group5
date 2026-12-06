import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { config } from '../config.ts';
import * as schema from './schema.ts';

// Postgres works out "now" and "today" in the session time zone. Use the clinic time zone from
// configuration, so the database, the reminder window in notify.ts and the calendar payloads in
// calendar.ts all agree on what "9am" means, whatever zone the host machine runs in.
export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 10,
  options: `-c TimeZone=${config.clinicTimezone}`,
});

// A backend that disappears under an idle client (a database restart, a failover, an administrator
// terminating the connection) arrives as an 'error' event on the pool. Without a listener an emitted
// 'error' on an EventEmitter ends the process, so this is what turns a database outage into a report
// from the health endpoint instead of a crash.
pool.on('error', (error) => console.error('Database pool: connection lost:', error.message));

export const db = drizzle({ client: pool, schema });
