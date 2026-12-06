// Dental Clinic Appointment System - database structure (PostgreSQL).
// After changing this file, run:  npm run db:generate   (writes a migration into ./drizzle)
// The server applies it on its next start; "npm run db:migrate" applies it without starting it.
import {
  boolean,
  date,
  index,
  integer,
  numeric,
  pgEnum,
  pgTable,
  text,
  time,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

export const userRole = pgEnum('user_role', ['patient', 'dentist', 'admin', 'receptionist', 'assistant']);
export const slotStatus = pgEnum('slot_status', ['Open', 'Booked']);
// Pending -> Confirmed -> Checked In (in the waiting queue) -> In Progress (with the dentist) -> Done
export const appointmentStatus = pgEnum('appointment_status', [
  'Pending',
  'Confirmed',
  'Cancelled',
  'Done',
  'Checked In',
  'In Progress',
]);
export const toothCondition = pgEnum('tooth_condition', [
  'Healthy',
  'Caries',
  'Missing',
  'Filled',
  'Crown',
  'Fractured',
  'Extracted',
  'Root Canal',
  'Impacted',
]);
export const planStatus = pgEnum('plan_status', ['Proposed', 'Approved', 'Declined', 'Completed']);
export const inventoryReason = pgEnum('inventory_reason', ['Stock In', 'Used', 'Adjustment', 'Expired']);
// Where one Calendar Binding believes one appointment stands. `failed` means the command is still
// due, so the next lifecycle touch retries it; `deleted` never comes back.
export const providerState = pgEnum('provider_state', ['pending', 'created', 'failed', 'deleted']);
// What became of one Delivery attempt: `pending` while the send is in flight (so a send that never
// returns is still visible), `sent` once the provider took it, `failed` with the reason it did not.
export const deliveryOutcome = pgEnum('delivery_outcome', ['pending', 'sent', 'failed']);
// What became of one probe object: `active` while it exists at the provider, `deleted` once it was
// removed (by the admin, the timer, or the expiry sweep), `failed` when the provider refused.
export const probeOutcome = pgEnum('probe_outcome', ['active', 'deleted', 'failed']);

export const users = pgTable('users', {
  user_id: integer().primaryKey().generatedAlwaysAsIdentity(),
  name: varchar({ length: 100 }).notNull(),
  email: varchar({ length: 100 }).notNull().unique(),
  password_hash: varchar({ length: 255 }).notNull(),
  phone: varchar({ length: 20 }),
  role: userRole().notNull().default('patient'),
  active: boolean().notNull().default(true), // the admin can switch an account off instead of deleting it
  created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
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
    reason: varchar({ length: 255 }), // the patient's chief complaint / reason for the visit
    patient_confirmed_at: timestamp({ withTimezone: true, mode: 'string' }), // patient said "I will come"
    reminder_sent_at: timestamp({ withTimezone: true, mode: 'string' }),
    checked_in_at: timestamp({ withTimezone: true, mode: 'string' }), // arrival time = place in the waiting queue
    created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  // Postgres does not index foreign keys on its own; these keep the joins fast.
  (t) => [index('idx_appointments_schedule').on(t.schedule_id), index('idx_appointments_patient').on(t.patient_id)],
);

// Calendar bookkeeping: one Provider State row per (appointment, provider).
// A missing row is a normal state, not an error: it means the provider was never asked about this
// appointment — the appointment was booked before the row table existed, or that provider is off.
// appointments.google_event_id stays the Google adapter's source of truth and is kept in step, so the
// rows are additive and in-flight bookings need no backfill.
export const providerStates = pgTable(
  'provider_states',
  {
    provider_state_id: integer().primaryKey().generatedAlwaysAsIdentity(),
    appointment_id: integer()
      .notNull()
      .references(() => appointments.appointment_id, { onDelete: 'cascade' }),
    provider: varchar({ length: 50 }).notNull(), // the Calendar Binding's name, e.g. "google"
    external_identity: text(), // the event id for Google; path and etag for Baikal
    state: providerState().notNull(),
    last_error: text(), // why the last attempt failed, kept while the command is still due
    created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('idx_provider_states_appointment_provider').on(t.appointment_id, t.provider)],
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

// EMR: one visit, written by the dentist: consultation (complaint, findings, diagnosis),
// the procedure done, and what comes after (aftercare, follow-up).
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
    chief_complaint: text(),
    findings: text(),
    diagnosis: text().notNull(),
    treatment: text(), // the procedure done (empty if this visit was a consultation only)
    consent_given: boolean().notNull().default(false),
    materials_used: text(),
    post_op_notes: text(),
    aftercare: text(),
    follow_up_date: date({ mode: 'string' }),
    notes: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [index('idx_treatment_records_patient').on(t.patient_id)],
);

// EMR odontogram: every finding saved on a tooth, oldest first. The newest row per tooth is the
// tooth's current state (no row = healthy), the older ones are its examination history.
// Teeth use FDI numbers: 11-48 for adult teeth, 51-85 for baby teeth.
export const toothFindings = pgTable(
  'tooth_findings',
  {
    finding_id: integer().primaryKey().generatedAlwaysAsIdentity(),
    patient_id: integer().notNull().references(() => users.user_id, { onDelete: 'cascade' }),
    tooth: integer().notNull(),
    condition: toothCondition().notNull(),
    surfaces: varchar({ length: 5 }), // affected surfaces, e.g. "MO" (Mesial, Occlusal, Distal, Buccal, Lingual)
    notes: varchar({ length: 255 }),
    dentist_id: integer().references(() => dentists.dentist_id, { onDelete: 'set null' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [index('idx_tooth_findings_patient').on(t.patient_id, t.tooth)],
);

// Treatment plan: the procedures the dentist recommends, with the estimated cost.
// The patient approves or declines it; it is Completed when every item has been done.
export const treatmentPlans = pgTable(
  'treatment_plans',
  {
    plan_id: integer().primaryKey().generatedAlwaysAsIdentity(),
    patient_id: integer().notNull().references(() => users.user_id, { onDelete: 'cascade' }),
    dentist_id: integer().references(() => dentists.dentist_id, { onDelete: 'set null' }),
    diagnosis: text().notNull(),
    notes: text(),
    status: planStatus().notNull().default('Proposed'),
    decision_note: text(), // why it was declined, or what was agreed
    decided_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [index('idx_treatment_plans_patient').on(t.patient_id)],
);

export const treatmentPlanItems = pgTable(
  'treatment_plan_items',
  {
    item_id: integer().primaryKey().generatedAlwaysAsIdentity(),
    plan_id: integer().notNull().references(() => treatmentPlans.plan_id, { onDelete: 'cascade' }),
    service_id: integer().notNull().references(() => services.service_id),
    tooth: integer(),
    price: numeric({ precision: 8, scale: 2, mode: 'number' }).notNull(), // the service price when the plan was made
    // set when the procedure is done, pointing at the visit where it was done
    record_id: integer().references(() => treatmentRecords.record_id, { onDelete: 'set null' }),
    done_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  (t) => [index('idx_treatment_plan_items_plan').on(t.plan_id)],
);

// In-app notifications (shown under the bell in the menu): reminders, "patient is ready", low stock...
export const notifications = pgTable(
  'notifications',
  {
    notification_id: integer().primaryKey().generatedAlwaysAsIdentity(),
    user_id: integer().notNull().references(() => users.user_id, { onDelete: 'cascade' }),
    message: varchar({ length: 255 }).notNull(),
    link: varchar({ length: 255 }),
    read_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [index('idx_notifications_user').on(t.user_id)],
);

// Email bookkeeping: one Delivery row per attempt to hand one message to one recipient.
// A Delivery is not a Notification. A Notification is the in-app row a user reads (the table above);
// a Delivery is one attempt to reach that person over the email Integration, with the outcome — which
// is what makes "did this patient get reminded?" answerable. No row means no attempt was made: the
// Integration is disabled, or the event kind is not on the allowlist. That is a normal state.
// kind is text, not an enum, on purpose: the allowlist is policy in code, so widening it must not need
// a migration.
export const deliveries = pgTable(
  'deliveries',
  {
    delivery_id: integer().primaryKey().generatedAlwaysAsIdentity(),
    // kept when the appointment or the account is deleted, so the record of the attempt survives
    appointment_id: integer().references(() => appointments.appointment_id, { onDelete: 'set null' }),
    user_id: integer().references(() => users.user_id, { onDelete: 'set null' }),
    recipient: varchar({ length: 255 }).notNull(), // the address the message was handed to
    kind: varchar({ length: 50 }).notNull(), // the event kind, e.g. "booking-confirmation"
    provider_message_id: text(), // the provider's identifier for the message, once it is accepted
    outcome: deliveryOutcome().notNull().default('pending'),
    failure_reason: text(), // why the attempt failed, kept so a provider blip is diagnosable
    created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [index('idx_deliveries_appointment_kind').on(t.appointment_id, t.kind)],
);

// The admin test console's record: one row per probe the console fired, so the object it left in a
// real calendar can be listed, counted down and deleted. It is a table of its own on purpose: a probe
// must not write a Provider State row or a Delivery row, because those two are the record of the
// clinic's real work, and a diagnostic cannot invent a booking or a message. Health reads this table
// as well, as the newest attempt at the Integration the probe was fired at.
export const probeObjects = pgTable(
  'probe_objects',
  {
    probe_id: integer().primaryKey().generatedAlwaysAsIdentity(),
    integration: varchar({ length: 20 }).notNull(), // 'google' | 'baikal' | 'resend'
    external_identity: text(), // event id | JSON {path, etag} | provider message id
    outcome: probeOutcome().notNull(),
    error: text(), // the provider's reason when outcome = 'failed'
    created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(), // created_at + 60s
    deleted_at: timestamp({ withTimezone: true, mode: 'string' }), // when the object was removed
  },
  (t) => [index('idx_probe_objects_expires_at').on(t.expires_at)],
);

// Inventory: dental supplies and materials, with every stock change kept in inventory_transactions.
export const inventoryItems = pgTable('inventory_items', {
  item_id: integer().primaryKey().generatedAlwaysAsIdentity(),
  name: varchar({ length: 100 }).notNull(),
  category: varchar({ length: 50 }).notNull().default('Supplies'),
  unit: varchar({ length: 20 }).notNull().default('pcs'),
  quantity: integer().notNull().default(0),
  reorder_level: integer().notNull().default(10), // at or below this the item is "low stock"
  expiry_date: date({ mode: 'string' }),
  created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
});

export const inventoryTransactions = pgTable(
  'inventory_transactions',
  {
    txn_id: integer().primaryKey().generatedAlwaysAsIdentity(),
    item_id: integer().notNull().references(() => inventoryItems.item_id, { onDelete: 'cascade' }),
    change: integer().notNull(), // +10 restock, -2 used
    quantity_after: integer().notNull(),
    reason: inventoryReason().notNull(),
    note: varchar({ length: 255 }),
    user_id: integer().references(() => users.user_id, { onDelete: 'set null' }),
    record_id: integer().references(() => treatmentRecords.record_id, { onDelete: 'set null' }), // used in this visit
    created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [index('idx_inventory_transactions_item').on(t.item_id)],
);

export type AppointmentStatus = (typeof appointmentStatus.enumValues)[number];
export type ToothCondition = (typeof toothCondition.enumValues)[number];
export type PlanStatus = (typeof planStatus.enumValues)[number];
export type Role = (typeof userRole.enumValues)[number];
export type ProviderState = (typeof providerState.enumValues)[number];
export type DeliveryOutcome = (typeof deliveryOutcome.enumValues)[number];
export type ProbeOutcome = (typeof probeOutcome.enumValues)[number];
