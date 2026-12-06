// Clinic fixtures for tests that need an appointment to exist. Everything goes in through plain SQL
// against the file's throwaway database, so a test states the row it needs instead of driving three
// endpoints to get there. Tokens are real ones, signed the way the login route signs them, so the
// authentication middleware is exercised for real.
//
// The slot is far in the future on purpose: booking refuses a slot that is already in the past, and a
// fixed date keeps the assertions hand-writable.
import jwt from 'jsonwebtoken';
import type { TestApi } from '../harness.ts';

export const SLOT_DATE = '2099-06-01';
export const SLOT_START = '09:00:00';
export const SLOT_END = '09:30:00';

export interface Account {
  user_id: number;
  name: string;
  role: 'patient' | 'dentist' | 'admin' | 'receptionist' | 'assistant';
  dentist_id: number | null;
  token: string;
}

export interface Clinic {
  patient: Account;
  dentist: Account;
  otherDentist: Account;
  admin: Account;
  receptionist: Account;
  service_id: number;
  slot_id: number;
}

// The app reads JWT_SECRET when its modules load, which the harness has already done by the time a
// test calls this: importing it dynamically keeps that order.
async function token(account: Omit<Account, 'token'>): Promise<string> {
  const { config } = await import('../../src/config.ts');
  return jwt.sign(
    { user_id: account.user_id, name: account.name, role: account.role, dentist_id: account.dentist_id },
    config.jwtSecret,
    { expiresIn: '1h' },
  );
}

async function addUser(
  api: TestApi,
  name: string,
  email: string,
  role: Account['role'],
): Promise<Omit<Account, 'token'>> {
  const { rows } = await api.query<{ user_id: number }>(
    `INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, 'not-a-real-hash', $3) RETURNING user_id`,
    [name, email, role],
  );
  return { user_id: rows[0].user_id, name, role, dentist_id: null };
}

async function sign(account: Omit<Account, 'token'>): Promise<Account> {
  return { ...account, token: await token(account) };
}

// Several tests in one file share one database, so every seeded account needs its own address.
let seeded = 0;

/**
 * Two dentists (so ownership rules can be tested), one patient, an admin, a receptionist, one
 * service and one open slot far in the future.
 */
export async function seedClinic(api: TestApi): Promise<Clinic> {
  const tag = ++seeded;
  const patient = await sign(await addUser(api, 'Pia Patient', `pia${tag}@example.com`, 'patient'));
  const admin = await sign(await addUser(api, 'Ada Admin', `ada${tag}@example.com`, 'admin'));
  const receptionist = await sign(await addUser(api, 'Rina Reception', `rina${tag}@example.com`, 'receptionist'));

  async function addDentist(name: string, email: string) {
    const login = await addUser(api, name, email, 'dentist');
    const { rows } = await api.query<{ dentist_id: number }>(
      `INSERT INTO dentists (user_id, specialization) VALUES ($1, 'General Dentistry') RETURNING dentist_id`,
      [login.user_id],
    );
    const account = { ...login, dentist_id: rows[0].dentist_id };
    return sign(account);
  }

  const dentist = await addDentist('Dr. Dela Cruz', `dentist${tag}@example.com`);
  const otherDentist = await addDentist('Dr. Reyes', `other-dentist${tag}@example.com`);

  const service = await api.query<{ service_id: number }>(
    `INSERT INTO services (name, duration_minutes, price) VALUES ('Teeth Cleaning', 30, 800) RETURNING service_id`,
  );
  const slot = await api.query<{ schedule_id: number }>(
    `INSERT INTO schedules (dentist_id, schedule_date, start_time, end_time) VALUES ($1, $2, $3, $4) RETURNING schedule_id`,
    [dentist.dentist_id, SLOT_DATE, SLOT_START, SLOT_END],
  );

  return {
    patient,
    dentist,
    otherDentist,
    admin,
    receptionist,
    service_id: service.rows[0].service_id,
    slot_id: slot.rows[0].schedule_id,
  };
}

/** An appointment row, written directly, with the fields a calendar command needs. */
export async function seedAppointment(
  api: TestApi,
  clinic: Clinic,
  fields: { google_event_id?: string | null } = {},
): Promise<number> {
  const { rows } = await api.query<{ appointment_id: number }>(
    `INSERT INTO appointments (patient_id, schedule_id, service_id, google_event_id)
     VALUES ($1, $2, $3, $4) RETURNING appointment_id`,
    [clinic.patient.user_id, clinic.slot_id, clinic.service_id, fields.google_event_id ?? null],
  );
  return rows[0].appointment_id;
}

export const bearer = (account: Account) => ({ Authorization: `Bearer ${account.token}` });
