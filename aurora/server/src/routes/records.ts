// EMR (electronic medical records): each patient's medical profile and treatment history.
// Who can see a record: the admin (everyone), a dentist (only patients who have an appointment with them),
// a patient (only their own, read-only).
import { Router, type Request } from 'express';
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../db/index.ts';
import { appointments, dentists, patientRecords, schedules, services, treatmentRecords, users } from '../db/schema.ts';
import { auth, me, role } from '../middleware/auth.ts';
import { httpError, isDate, isFuture, toId } from '../utils.ts';

const router = Router();

const doctor = alias(users, 'du');

const SEXES = ['Male', 'Female'];
const BLOOD_TYPES = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];

// "  some text " -> "some text", "" -> null. Too long -> 400.
function clean(value: unknown, label: string, max: number) {
  const s = String(value ?? '').trim();
  if (s.length > max) throw httpError(400, `${label} must be at most ${max} characters`);
  return s || null;
}

// The patient IDs this dentist has (non-cancelled) appointments with.
const patientsOfDentist = (dentistId: number) =>
  db
    .select({ patient_id: appointments.patient_id })
    .from(appointments)
    .innerJoin(schedules, eq(schedules.schedule_id, appointments.schedule_id))
    .where(and(eq(schedules.dentist_id, dentistId), ne(appointments.status, 'Cancelled')));

// Checks that the patient exists and that the logged-in user may open their record. Returns the patient.
async function openRecord(req: Request, patientId: number) {
  const user = me(req);
  if (user.role === 'patient' && user.user_id !== patientId) throw httpError(403, 'You can only see your own record');

  const [patient] = await db
    .select({ user_id: users.user_id, name: users.name, email: users.email, phone: users.phone })
    .from(users)
    .where(and(eq(users.user_id, patientId), eq(users.role, 'patient')));
  if (!patient) throw httpError(404, 'Patient not found');

  if (user.role === 'dentist') {
    const [seen] = await db
      .select({ patient_id: appointments.patient_id })
      .from(appointments)
      .innerJoin(schedules, eq(schedules.schedule_id, appointments.schedule_id))
      .where(
        and(
          eq(appointments.patient_id, patientId),
          eq(schedules.dentist_id, Number(user.dentist_id)),
          ne(appointments.status, 'Cancelled'),
        ),
      )
      .limit(1);
    if (!seen) throw httpError(403, 'This patient has no appointment with you');
  }
  return patient;
}

// GET /api/records  (admin: all patients, dentist: their patients) -> list for the records page
router.get('/', auth, role('admin', 'dentist'), async (req, res) => {
  const user = me(req);
  const rows = await db
    .select({
      user_id: users.user_id,
      name: users.name,
      email: users.email,
      phone: users.phone,
      allergies: patientRecords.allergies,
      last_visit: sql<string | null>`(select max(${treatmentRecords.visit_date}) from ${treatmentRecords} where ${treatmentRecords.patient_id} = ${users.user_id})`,
    })
    .from(users)
    .leftJoin(patientRecords, eq(patientRecords.patient_id, users.user_id))
    .where(
      and(
        eq(users.role, 'patient'),
        user.role === 'dentist' ? inArray(users.user_id, patientsOfDentist(Number(user.dentist_id))) : undefined,
      ),
    )
    .orderBy(asc(users.name));
  res.json(rows);
});

// GET /api/records/:patientId -> { patient, profile, treatments, appointments }
// "appointments" (for linking a treatment to a visit) is only filled for the admin and dentist.
router.get('/:patientId', auth, async (req, res) => {
  const patientId = toId(req.params.patientId, 'Patient');
  const patient = await openRecord(req, patientId);
  const user = me(req);

  const [profile] = await db.select().from(patientRecords).where(eq(patientRecords.patient_id, patientId));

  const treatments = await db
    .select({
      record_id: treatmentRecords.record_id,
      appointment_id: treatmentRecords.appointment_id,
      dentist_id: treatmentRecords.dentist_id,
      doctor_name: doctor.name,
      service_name: services.name,
      visit_date: treatmentRecords.visit_date,
      teeth: treatmentRecords.teeth,
      diagnosis: treatmentRecords.diagnosis,
      treatment: treatmentRecords.treatment,
      notes: treatmentRecords.notes,
      created_at: treatmentRecords.created_at,
    })
    .from(treatmentRecords)
    .leftJoin(dentists, eq(dentists.dentist_id, treatmentRecords.dentist_id))
    .leftJoin(doctor, eq(doctor.user_id, dentists.user_id))
    .leftJoin(appointments, eq(appointments.appointment_id, treatmentRecords.appointment_id))
    .leftJoin(services, eq(services.service_id, appointments.service_id))
    .where(eq(treatmentRecords.patient_id, patientId))
    .orderBy(desc(treatmentRecords.visit_date), desc(treatmentRecords.record_id));

  const visits =
    user.role === 'patient'
      ? []
      : await db
          .select({
            appointment_id: appointments.appointment_id,
            schedule_date: schedules.schedule_date,
            start_time: schedules.start_time,
            status: appointments.status,
            service_name: services.name,
            doctor_name: doctor.name,
          })
          .from(appointments)
          .innerJoin(schedules, eq(schedules.schedule_id, appointments.schedule_id))
          .innerJoin(dentists, eq(dentists.dentist_id, schedules.dentist_id))
          .innerJoin(doctor, eq(doctor.user_id, dentists.user_id))
          .innerJoin(services, eq(services.service_id, appointments.service_id))
          .where(
            and(
              eq(appointments.patient_id, patientId),
              ne(appointments.status, 'Cancelled'),
              user.role === 'dentist' ? eq(schedules.dentist_id, Number(user.dentist_id)) : undefined,
            ),
          )
          .orderBy(desc(schedules.schedule_date), desc(schedules.start_time));

  // the clinic notes are for staff only
  if (profile && user.role === 'patient') profile.notes = null;
  res.json({ patient, profile: profile ?? null, treatments, appointments: visits });
});

// PUT /api/records/:patientId  (admin, dentist) -> save the medical profile (creates it the first time)
router.put('/:patientId', auth, role('admin', 'dentist'), async (req, res) => {
  const patientId = toId(req.params.patientId, 'Patient');
  await openRecord(req, patientId);
  const b = req.body;

  const birthDate = clean(b.birth_date, 'Birth date', 10);
  if (birthDate && (!isDate(birthDate) || isFuture(birthDate, '00:00:00'))) {
    throw httpError(400, 'Birth date must be a real date in the past, like 1990-05-14');
  }
  const sex = clean(b.sex, 'Sex', 10);
  if (sex && !SEXES.includes(sex)) throw httpError(400, `Sex must be one of: ${SEXES.join(', ')}`);
  const bloodType = clean(b.blood_type, 'Blood type', 5);
  if (bloodType && !BLOOD_TYPES.includes(bloodType)) throw httpError(400, `Blood type must be one of: ${BLOOD_TYPES.join(', ')}`);

  const values = {
    birth_date: birthDate,
    sex,
    blood_type: bloodType,
    address: clean(b.address, 'Address', 255),
    emergency_contact_name: clean(b.emergency_contact_name, 'Emergency contact name', 100),
    emergency_contact_phone: clean(b.emergency_contact_phone, 'Emergency contact phone', 20),
    allergies: clean(b.allergies, 'Allergies', 2000),
    medical_conditions: clean(b.medical_conditions, 'Medical conditions', 2000),
    medications: clean(b.medications, 'Medications', 2000),
    notes: clean(b.notes, 'Notes', 5000),
    updated_at: sql`now()`,
  };
  await db
    .insert(patientRecords)
    .values({ patient_id: patientId, ...values })
    .onConflictDoUpdate({ target: patientRecords.patient_id, set: values });
  res.json({ message: 'Medical profile saved' });
});

// POST /api/records/:patientId/treatments  (admin, dentist) -> add a treatment note
// body: { visit_date, diagnosis, treatment, teeth?, notes?, appointment_id? }
// The dentist is the one logged in, or (for the admin) the dentist of the linked appointment.
router.post('/:patientId/treatments', auth, role('admin', 'dentist'), async (req, res) => {
  const patientId = toId(req.params.patientId, 'Patient');
  await openRecord(req, patientId);
  const user = me(req);
  const b = req.body;

  if (!isDate(b.visit_date)) throw httpError(400, 'Visit date must look like 2026-11-20');
  if (isFuture(b.visit_date, '00:00:00')) throw httpError(400, 'Visit date cannot be in the future');
  const diagnosis = clean(b.diagnosis, 'Diagnosis', 2000);
  const treatment = clean(b.treatment, 'Treatment', 2000);
  if (!diagnosis) throw httpError(400, 'Diagnosis is required');
  if (!treatment) throw httpError(400, 'Treatment is required');

  let dentistId = user.role === 'dentist' ? Number(user.dentist_id) : null;
  let appointmentId: number | null = null;
  if (b.appointment_id) {
    const [appt] = await db
      .select({ patient_id: appointments.patient_id, status: appointments.status, dentist_id: schedules.dentist_id })
      .from(appointments)
      .innerJoin(schedules, eq(schedules.schedule_id, appointments.schedule_id))
      .where(eq(appointments.appointment_id, toId(b.appointment_id, 'Appointment')));
    if (!appt || appt.patient_id !== patientId) throw httpError(404, 'Appointment not found for this patient');
    if (appt.status === 'Cancelled') throw httpError(409, 'Cannot add a treatment to a cancelled appointment');
    if (user.role === 'dentist' && appt.dentist_id !== dentistId) throw httpError(403, 'This is not your appointment');
    appointmentId = Number(b.appointment_id);
    dentistId = appt.dentist_id;
  }

  const [row] = await db
    .insert(treatmentRecords)
    .values({
      patient_id: patientId,
      appointment_id: appointmentId,
      dentist_id: dentistId,
      visit_date: b.visit_date,
      teeth: clean(b.teeth, 'Teeth', 100),
      diagnosis,
      treatment,
      notes: clean(b.notes, 'Notes', 5000),
    })
    .returning({ record_id: treatmentRecords.record_id });
  res.status(201).json({ record_id: row.record_id, message: 'Treatment added' });
});

// DELETE /api/records/treatments/:id  (admin: any, dentist: only the ones they wrote) -> remove a wrong entry
router.delete('/treatments/:id', auth, role('admin', 'dentist'), async (req, res) => {
  const id = toId(req.params.id, 'Treatment');
  const [row] = await db.select().from(treatmentRecords).where(eq(treatmentRecords.record_id, id));
  if (!row) throw httpError(404, 'Treatment not found');
  if (me(req).role === 'dentist' && row.dentist_id !== me(req).dentist_id) {
    throw httpError(403, 'You can only remove treatments you wrote');
  }
  await db.delete(treatmentRecords).where(eq(treatmentRecords.record_id, id));
  res.json({ message: 'Treatment removed' });
});

export default router;
