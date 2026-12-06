// Applies every migration in ./drizzle that the database has not seen yet.
//   npm run db:migrate
//
// The server does this itself on every start, so this script is not a deploy step: it is the way to
// apply migrations without starting the server. Safe to run at any time — versions already applied
// are recorded and skipped.
import { config } from '../config.ts';
import { pool } from './index.ts';
import { applyMigrations, failureReason } from './migrations.ts';

if (!config.databaseUrl) {
  console.error('DATABASE_URL is not set. Copy server/.env.example to server/.env and fill it in.');
  process.exit(1);
}

try {
  await applyMigrations();
  console.log('Database is up to date.');
} catch (err) {
  console.error('\nMigration failed:', failureReason(err));
  console.error('Is PostgreSQL running, and is DATABASE_URL in server/.env correct?');
  process.exitCode = 1;
} finally {
  await pool.end();
}
