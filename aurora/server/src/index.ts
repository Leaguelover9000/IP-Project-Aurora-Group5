import fs from 'node:fs';
import path from 'node:path';
import express, { type ErrorRequestHandler } from 'express';
import cors from 'cors';
import { config } from './config.ts';
import { pool } from './db/index.ts';
import authRoutes from './routes/auth.ts';
import dentistRoutes from './routes/dentists.ts';
import serviceRoutes from './routes/services.ts';
import scheduleRoutes from './routes/schedules.ts';
import appointmentRoutes from './routes/appointments.ts';
import patientRoutes from './routes/patients.ts';
import recordRoutes from './routes/records.ts';
import userRoutes from './routes/users.ts';
import notificationRoutes from './routes/notifications.ts';
import inventoryRoutes from './routes/inventory.ts';
import reportRoutes from './routes/reports.ts';
import { startReminderJob } from './notify.ts';

const app = express();
app.use(cors());
app.use(express.json());
// requests without a JSON body get an empty object, so routes can always read req.body.x
app.use((req, res, next) => {
  req.body ??= {};
  next();
});

// ---- API routes ----
app.use('/api/auth', authRoutes);
app.use('/api/dentists', dentistRoutes);
app.use('/api/services', serviceRoutes);
app.use('/api/schedules', scheduleRoutes);
app.use('/api/appointments', appointmentRoutes);
app.use('/api/patients', patientRoutes);
app.use('/api/records', recordRoutes);
app.use('/api/users', userRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/inventory', inventoryRoutes);
app.use('/api/reports', reportRoutes);

// unknown /api/... address
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API route not found' });
});

// ---- frontend: the Astro build in web/dist (made by "npm run build") ----
// "/book" serves book.html. During development Astro serves the pages itself (npm run dev).
const webDist = path.resolve(import.meta.dirname, '../../web/dist');
app.use(express.static(webDist, { extensions: ['html'] }));

// ---- error handler: every error ends up here ----
// Postgres error codes: https://www.postgresql.org/docs/current/errcodes-appendix.html
const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return void res.status(400).json({ error: 'Invalid JSON' });
  if (err.status) return void res.status(err.status).json({ error: err.message });
  const code = err.code ?? err.cause?.code; // Drizzle wraps the Postgres error in err.cause
  if (code === '23505') return void res.status(409).json({ error: 'That email is already registered' });
  if (code === '23503') {
    return void res.status(409).json({ error: 'This record is used by appointments, so it cannot be deleted' });
  }
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server' });
};
app.use(errorHandler);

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
