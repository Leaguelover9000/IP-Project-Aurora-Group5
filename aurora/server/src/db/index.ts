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

export const db = drizzle({ client: pool, schema });
