import fs from 'node:fs';
import { config, formatIntegrationSummary } from './config.ts';
import { pool } from './db/index.ts';
import { app, webDist } from './app.ts';
import { startReminderJob } from './notify.ts';

// ---- start ----
async function start() {
  // Settings were validated when config.ts loaded; a wrong environment has already stopped the
  // process, naming what is wrong. This is the one line that says what came up enabled.
  console.log(formatIntegrationSummary(config));
  if (!config.databaseUrl) {
    console.error('\nDATABASE_URL is not set. Copy server/.env.example to server/.env and fill it in.\n');
    process.exit(1);
  }
  try {
    await pool.query('SELECT COUNT(*) FROM users');
  } catch (err) {
    console.error('\nCould not use the database:', (err as Error).message);
    console.error('1) Check that PostgreSQL is running and DATABASE_URL in server/.env is correct');
    console.error('2) Run:  npm run db:migrate   (creates the tables)');
    console.error('3) Run:  npm run db:seed      (adds the sample data)\n');
    process.exit(1);
  }
  if (!fs.existsSync(webDist)) {
    console.warn('Frontend is not built yet: run "npm run build", or use "npm run dev" while developing.');
  }
  app.listen(config.port, () => {
    console.log(`Aurora API running at http://localhost:${config.port}`);
  });
  startReminderJob();
}

start();
