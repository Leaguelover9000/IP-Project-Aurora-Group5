import fs from 'node:fs';
import { config } from './config.ts';
import { pool } from './db/index.ts';
import { app, webDist } from './app.ts';
import { startReminderJob } from './notify.ts';

// ---- start ----
async function start() {
  if (config.production && config.usingDefaultSecret) {
    console.error('\nSet JWT_SECRET in server/.env to a long random value before running in production.\n');
    process.exit(1);
  }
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
