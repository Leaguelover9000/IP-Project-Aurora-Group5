// The Express application: middleware, the API routes, the built frontend and the error handler.
// Building it here (rather than in index.ts) means it can be imported without binding a port, which
// is what the tests do: they hand "app" straight to supertest. Nothing in this file starts anything.
import path from 'node:path';
import express, { type ErrorRequestHandler } from 'express';
import cors from 'cors';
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
import testingRoutes from './routes/testing.ts';
import healthRoutes from './routes/health.ts';
import openapiRoutes from './routes/openapi.ts';

export const app = express();
app.use(cors());
app.use(express.json());
// requests without a JSON body get an empty object, so routes can always read req.body.x
app.use((req, res, next) => {
  req.body ??= {};
  next();
});

// ---- API routes ----
// Health first and without a guard: a platform healthcheck reaches it before anything else, and a
// database or Integration problem must not hide behind a login.
app.use('/api/health', healthRoutes);
// The API's own description: the document and its reference page, both public, both mounted before
// the guarded routes for the same reason the health check is — a client author has no account yet.
app.use('/api', openapiRoutes);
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
app.use('/api/testing', testingRoutes);

// unknown /api/... address
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API route not found' });
});

// ---- frontend: the Astro build in web/dist (made by "npm run build") ----
// "/book" serves book.html. During development Astro serves the pages itself (npm run dev).
export const webDist = path.resolve(import.meta.dirname, '../../web/dist');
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

export default app;
