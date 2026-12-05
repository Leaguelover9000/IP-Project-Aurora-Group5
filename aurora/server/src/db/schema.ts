// Dental Clinic Appointment System - database structure (PostgreSQL).
// After changing this file, run:  npm run db:generate   (writes a migration into ./drizzle)
// and then:                       npm run db:migrate    (applies it to the database)
import { date, index, integer, numeric, pgEnum, pgTable, text, time, timestamp, varchar } from 'drizzle-orm/pg-core';

export const userRole = pgEnum('user_role', ['patient', 'dentist', 'admin']);
export const slotStatus = pgEnum('slot_status', ['Open', 'Booked']);
export const appointmentStatus = pgEnum('appointment_status', ['Pending', 'Confirmed', 'Cancelled', 'Done']);

export const users = pgTable('users', {
  user_id: integer().primaryKey().generatedAlwaysAsIdentity(),
  name: varchar({ length: 100 }).notNull(),
  email: varchar({ length: 100 }).notNull().unique(),
  password_hash: varchar({ length: 255 }).notNull(),
  phone: varchar({ length: 20 }),
  role: userRole().notNull().default('patient'),
});

export const dentists = pgTable('dentists', {
  dentist_id: integer().primaryKey().generatedAlwaysAsIdentity(),
  user_id: integer().notNull().unique().references(() => users.user_id, { onDelete: 'cascade' }),
  specialization: varchar({ length: 100 }).notNull().default('General Dentistry'),
});

export const services = pgTable('services', {
  service_id: integer().primaryKey().generatedAlwaysAsIdentity(),
  name: varchar({ length: 100 }).notNull(),
  duration_minutes: integer().notNull().default(30),
  price: numeric({ precision: 8, scale: 2, mode: 'number' }).notNull().default(0),
});

// The dentist's available time slots.
// DATE and TIME come back as text ("2026-11-20", "09:00:00"), not JavaScript Date objects.
export const schedules = pgTable(
  'schedules',
  {
    schedule_id: integer().primaryKey().generatedAlwaysAsIdentity(),
    dentist_id: integer().notNull().references(() => dentists.dentist_id, { onDelete: 'cascade' }),
    schedule_date: date({ mode: 'string' }).notNull(),
    start_time: time().notNull(),
    end_time: time().notNull(),
    status: slotStatus().notNull().default('Open'),
  },
  (t) => [index('idx_dentist_date').on(t.dentist_id, t.schedule_date)],
);

export const appointments = pgTable(
  'appointments',
  {
    appointment_id: integer().primaryKey().generatedAlwaysAsIdentity(),
    patient_id: integer().notNull().references(() => users.user_id, { onDelete: 'cascade' }),
    schedule_id: integer().notNull().references(() => schedules.schedule_id, { onDelete: 'cascade' }),
    service_id: integer().notNull().references(() => services.service_id),
    status: appointmentStatus().notNull().default('Pending'),
    google_event_id: varchar({ length: 255 }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  // Postgres does not index foreign keys on its own; these keep the joins fast.
  (t) => [index('idx_appointments_schedule').on(t.schedule_id), index('idx_appointments_patient').on(t.patient_id)],
);

// EMR: the patient's medical profile. One row per patient, created the first time it is saved.
export const patientRecords = pgTable('patient_records', {
  patient_id: integer().primaryKey().references(() => users.user_id, { onDelete: 'cascade' }),
  birth_date: date({ mode: 'string' }),
  sex: varchar({ length: 10 }),
  blood_type: varchar({ length: 5 }),
  address: varchar({ length: 255 }),
  emergency_contact_name: varchar({ length: 100 }),
  emergency_contact_phone: varchar({ length: 20 }),
  allergies: text(),
  medical_conditions: text(),
  medications: text(),
  notes: text(),
  updated_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
});

// EMR: what was found and done at each visit, written by the dentist.
export const treatmentRecords = pgTable(
  'treatment_records',
  {
    record_id: integer().primaryKey().generatedAlwaysAsIdentity(),
    patient_id: integer().notNull().references(() => users.user_id, { onDelete: 'cascade' }),
    // kept when the appointment or dentist is deleted, so the medical history is not lost
    appointment_id: integer().references(() => appointments.appointment_id, { onDelete: 'set null' }),
    dentist_id: integer().references(() => dentists.dentist_id, { onDelete: 'set null' }),
    visit_date: date({ mode: 'string' }).notNull(),
    teeth: varchar({ length: 100 }),
    diagnosis: text().notNull(),
    treatment: text().notNull(),
    notes: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [index('idx_treatment_records_patient').on(t.patient_id)],
);

export type AppointmentStatus = (typeof appointmentStatus.enumValues)[number];
