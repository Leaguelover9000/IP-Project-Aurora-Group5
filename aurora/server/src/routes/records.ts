// EMR (electronic medical records): each patient's profile and medical history, odontogram,
// treatment plans and visit records.
// Who can open a record: the admin, receptionist and assistant (every patient), a dentist (only patients who
// have an appointment with them), a patient (only their own).
// The receptionist sees the profile and treatment plans, not the clinical notes or the odontogram.
import { Router, type Request } from 'express';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, notExists, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../db/index.ts';
import {
  appointments,
  dentists,
  inventoryItems,
  inventoryTransactions,
  patientRecords,
  schedules,
  services,
  toothCondition,
  toothFindings,
  treatmentPlanItems,
  treatmentPlans,
  treatmentRecords,
  users,
  type ToothCondition,
} from '../db/schema.ts';
import { auth, me, role, type AuthUser } from '../middleware/auth.ts';
import { dentistUserId, notify, notifyRole } from '../notify.ts';
import { changeStock, warnLowStock } from '../stock.ts';
import { httpError, isDate, isFuture, toId } from '../utils.ts';

const router = Router();

const doctor = alias(users, 'du');
const later = alias(appointments, 'later');
const laterSlot = alias(schedules, 'later_slot');

const SEXES = ['Male', 'Female'];
const BLOOD_TYPES = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];
// conditions drawn on the chosen surfaces; the others mark the whole tooth
const SURFACE_CONDITIONS: ToothCondition[] = ['Caries', 'Filled', 'Fractured'];

const seesClinical = (user: AuthUser) => user.role !== 'receptionist';

// FDI tooth numbers: adult quadrants 1-4 have teeth 1-8, baby quadrants 5-8 have teeth 1-5.
function isTooth(n: number) {
  const q = Math.floor(n / 10);
  const t = n % 10;
  return Number.isInteger(n) && t >= 1 && ((q >= 1 && q <= 4 && t <= 8) || (q >= 5 && q <= 8 && t <= 5));
}

// "  some text " -> "some text", "" -> null. Too long -> 400.
function clean(value: unknown, label: string, max: number) {
  const s = String(value ?? '').trim();
  if (s.length > max) throw httpError(400, `${label} must be at most ${max} characters`);
  return s || null;
}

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

// GET /api/records  (admin, receptionist, assistant) -> every patient, for the Patient Records page
router.get('/', auth, role('admin', 'receptionist', 'assistant'), async (req, res) => {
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
    .where(eq(users.role, 'patient'))
    .orderBy(asc(users.name));
  res.json(rows);
});

// GET /api/records/follow-ups  (admin, receptionist) -> follow-ups the dentist asked for that are not booked yet
router.get('/follow-ups', auth, role('admin', 'receptionist'), async (req, res) => {
  const rows = await db
    .select({
      record_id: treatmentRecords.record_id,
      patient_id: users.user_id,
      patient_name: users.name,
      patient_phone: users.phone,
      visit_date: treatmentRecords.visit_date,
      follow_up_date: treatmentRecords.follow_up_date,
      doctor_name: doctor.name,
      reason: treatmentRecords.treatment,
    })
    .from(treatmentRecords)
    .innerJoin(users, eq(users.user_id, treatmentRecords.patient_id))
    .leftJoin(dentists, eq(dentists.dentist_id, treatmentRecords.dentist_id))
    .leftJoin(doctor, eq(doctor.user_id, dentists.user_id))
    .where(
      and(
        isNotNull(treatmentRecords.follow_up_date),
        // no appointment booked after that visit yet
        notExists(
          db
            .select({ one: sql`1` })
            .from(later)
            .innerJoin(laterSlot, eq(laterSlot.schedule_id, later.schedule_id))
            .where(
              and(
                eq(later.patient_id, treatmentRecords.patient_id),
                ne(later.status, 'Cancelled'),
                gt(laterSlot.schedule_date, treatmentRecords.visit_date),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(treatmentRecords.follow_up_date));
  res.json(rows);
});

// GET /api/records/:patientId -> { patient, profile, findings, plans, treatments, appointments }
// The receptionist gets no findings or treatments. "appointments" (to link a visit) is only for dentists and the admin.
router.get('/:patientId', auth, async (req, res) => {
  const patientId = toId(req.params.patientId, 'Patient');
  const patient = await openRecord(req, patientId);
  const user = me(req);
  const clinical = seesClinical(user);

  const [profile] = await db.select().from(patientRecords).where(eq(patientRecords.patient_id, patientId));
  // the clinic notes are for the clinical staff only
  if (profile && (user.role === 'patient' || user.role === 'receptionist')) profile.notes = null;

  // every odontogram finding, oldest first: the newest per tooth is its current state
  const findings = !clinical
    ? []
    : await db
        .select({
          finding_id: toothFindings.finding_id,
          tooth: toothFindings.tooth,
          condition: toothFindings.condition,
          surfaces: toothFindings.surfaces,
          notes: toothFindings.notes,
          doctor_name: doctor.name,
          created_at: toothFindings.created_at,
        })
        .from(toothFindings)
        .leftJoin(dentists, eq(dentists.dentist_id, toothFindings.dentist_id))
        .leftJoin(doctor, eq(doctor.user_id, dentists.user_id))
        .where(eq(toothFindings.patient_id, patientId))
        .orderBy(asc(toothFindings.created_at), asc(toothFindings.finding_id));

  const planRows = await db
    .select({
      plan_id: treatmentPlans.plan_id,
      dentist_id: treatmentPlans.dentist_id,
      doctor_name: doctor.name,
      diagnosis: treatmentPlans.diagnosis,
      notes: treatmentPlans.notes,
      status: treatmentPlans.status,
      decision_note: treatmentPlans.decision_note,
      decided_at: treatmentPlans.decided_at,
      created_at: treatmentPlans.created_at,
    })
    .from(treatmentPlans)
    .leftJoin(dentists, eq(dentists.dentist_id, treatmentPlans.dentist_id))
    .leftJoin(doctor, eq(doctor.user_id, dentists.user_id))
    .where(eq(treatmentPlans.patient_id, patientId))
    .orderBy(desc(treatmentPlans.created_at));
  const items = planRows.length
    ? await db
        .select({
          item_id: treatmentPlanItems.item_id,
          plan_id: treatmentPlanItems.plan_id,
          service_id: treatmentPlanItems.service_id,
          service_name: services.name,
          tooth: treatmentPlanItems.tooth,
          price: treatmentPlanItems.price,
          record_id: treatmentPlanItems.record_id,
          done_at: treatmentPlanItems.done_at,
        })
        .from(treatmentPlanItems)
        .innerJoin(services, eq(services.service_id, treatmentPlanItems.service_id))
        .where(inArray(treatmentPlanItems.plan_id, planRows.map((p) => p.plan_id)))
        .orderBy(asc(treatmentPlanItems.item_id))
    : [];
  const plans = planRows.map((p) => {
    const mine = items.filter((i) => i.plan_id === p.plan_id);
    return { ...p, items: mine, total: mine.reduce((sum, i) => sum + i.price, 0) };
  });

  const treatmentRows = !clinical
    ? []
    : await db
        .select({
          record_id: treatmentRecords.record_id,
          appointment_id: treatmentRecords.appointment_id,
          dentist_id: treatmentRecords.dentist_id,
          doctor_name: doctor.name,
          service_name: services.name,
          visit_date: treatmentRecords.visit_date,
          teeth: treatmentRecords.teeth,
          chief_complaint: treatmentRecords.chief_complaint,
          findings: treatmentRecords.findings,
          diagnosis: treatmentRecords.diagnosis,
          treatment: treatmentRecords.treatment,
          consent_given: treatmentRecords.consent_given,
          materials_used: treatmentRecords.materials_used,
          post_op_notes: treatmentRecords.post_op_notes,
          aftercare: treatmentRecords.aftercare,
          follow_up_date: treatmentRecords.follow_up_date,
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
  // stock taken from the inventory during each visit
  const used = treatmentRows.length
    ? await db
        .select({
          record_id: inventoryTransactions.record_id,
          name: inventoryItems.name,
          unit: inventoryItems.unit,
          quantity: sql<number>`-${inventoryTransactions.change}`.mapWith(Number),
        })
        .from(inventoryTransactions)
        .innerJoin(inventoryItems, eq(inventoryItems.item_id, inventoryTransactions.item_id))
        .where(inArray(inventoryTransactions.record_id, treatmentRows.map((t) => t.record_id)))
    : [];
  const treatments = treatmentRows.map((t) => ({
    ...t,
    stock_used: used.filter((u) => u.record_id === t.record_id).map(({ name, unit, quantity }) => ({ name, unit, quantity })),
    plan_items: items.filter((i) => i.record_id === t.record_id).map((i) => i.service_name + (i.tooth ? ` (tooth ${i.tooth})` : '')),
  }));

  const visits =
    user.role === 'dentist' || user.role === 'admin'
      ? await db
          .select({
            appointment_id: appointments.appointment_id,
            schedule_date: schedules.schedule_date,
            start_time: schedules.start_time,
            status: appointments.status,
            reason: appointments.reason,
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
          .orderBy(desc(schedules.schedule_date), desc(schedules.start_time))
      : [];

  res.json({ patient, profile: profile ?? null, findings, plans, treatments, appointments: visits });
});

// PUT /api/records/:patientId  (admin, dentist, receptionist; a patient for their own record)
// -> save the personal details and medical history (creates the profile the first time).
// The patient cannot change the clinic notes.
router.put('/:patientId', auth, role('admin', 'dentist', 'receptionist', 'patient'), async (req, res) => {
  const patientId = toId(req.params.patientId, 'Patient');
  await openRecord(req, patientId);
  const b = req.body;

  const name = clean(b.name, 'Name', 100);
  if (!name) throw httpError(400, 'Name is required');
  const phone = clean(b.phone, 'Phone', 20);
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
    ...(me(req).role === 'patient' || me(req).role === 'receptionist' ? {} : { notes: clean(b.notes, 'Notes', 5000) }),
    updated_at: sql`now()`,
  };
  await db.transaction(async (tx) => {
    await tx.update(users).set({ name, phone }).where(eq(users.user_id, patientId));
    await tx
      .insert(patientRecords)
      .values({ patient_id: patientId, ...values })
      .onConflictDoUpdate({ target: patientRecords.patient_id, set: values });
  });
  res.json({ message: 'Patient information saved' });
});

// POST /api/records/:patientId/teeth/:tooth  (dentist, admin) -> save a finding on one tooth of the odontogram
// body: { condition, surfaces?, notes? }. Every save is kept, so the tooth's history stays visible.
router.post('/:patientId/teeth/:tooth', auth, role('dentist', 'admin'), async (req, res) => {
  const patientId = toId(req.params.patientId, 'Patient');
  await openRecord(req, patientId);
  const tooth = Number(req.params.tooth);
  if (!isTooth(tooth)) throw httpError(400, 'Tooth must be an FDI number, like 11-48 (adult) or 51-85 (baby)');

  const condition = String(req.body.condition ?? '') as ToothCondition;
  if (!toothCondition.enumValues.includes(condition)) {
    throw httpError(400, `Condition must be one of: ${toothCondition.enumValues.join(', ')}`);
  }
  // "om" -> "MO": known letters only, each once, in a fixed order
  const raw = String(req.body.surfaces ?? '').toUpperCase();
  if (/[^MODBL]/.test(raw)) throw httpError(400, 'Surfaces can only use the letters M, O, D, B and L');
  const surfaces = SURFACE_CONDITIONS.includes(condition) ? [...'MODBL'].filter((c) => raw.includes(c)).join('') || null : null;

  await db.insert(toothFindings).values({
    patient_id: patientId,
    tooth,
    condition,
    surfaces,
    notes: clean(req.body.notes, 'Notes', 255),
    dentist_id: me(req).role === 'dentist' ? me(req).dentist_id : null,
  });
  res.status(201).json({ message: `Tooth ${tooth} saved` });
});

// POST /api/records/:patientId/plans  (dentist, admin) -> propose a treatment plan
// body: { diagnosis, notes?, items: [{ service_id, tooth? }] }. The cost comes from the service prices.
router.post('/:patientId/plans', auth, role('dentist', 'admin'), async (req, res) => {
  const patientId = toId(req.params.patientId, 'Patient');
  await openRecord(req, patientId);
  const diagnosis = clean(req.body.diagnosis, 'Diagnosis', 2000);
  if (!diagnosis) throw httpError(400, 'Diagnosis is required');
  const list: { service_id: unknown; tooth?: unknown }[] = Array.isArray(req.body.items) ? req.body.items : [];
  if (list.length === 0) throw httpError(400, 'Add at least one procedure to the plan');
  if (list.length > 30) throw httpError(400, 'A plan can have at most 30 procedures');

  const ids = list.map((i) => toId(i.service_id, 'Service'));
  const found = await db.select().from(services).where(inArray(services.service_id, ids));
  const rows = list.map((i, n) => {
    const svc = found.find((s) => s.service_id === ids[n]);
    if (!svc) throw httpError(404, 'Service not found');
    const tooth = i.tooth ? Number(i.tooth) : null;
    if (tooth !== null && !isTooth(tooth)) throw httpError(400, `${tooth} is not a valid tooth number`);
    return { service_id: svc.service_id, tooth, price: svc.price };
  });

  const planId = await db.transaction(async (tx) => {
    const [plan] = await tx
      .insert(treatmentPlans)
      .values({
        patient_id: patientId,
        dentist_id: me(req).role === 'dentist' ? me(req).dentist_id : null,
        diagnosis,
        notes: clean(req.body.notes, 'Notes', 2000),
      })
      .returning({ plan_id: treatmentPlans.plan_id });
    await tx.insert(treatmentPlanItems).values(rows.map((r) => ({ ...r, plan_id: plan.plan_id })));
    return plan.plan_id;
  });
  const total = rows.reduce((sum, r) => sum + r.price, 0);
  await notify(patientId, `A new treatment plan (estimated ₱${total.toLocaleString('en-PH')}) is ready for you to review.`, '/record', {
    kind: 'treatment-plan-proposed',
  });
  res.status(201).json({ plan_id: planId, message: 'Treatment plan created' });
});

// PATCH /api/records/plans/:planId/decision  (the patient, or staff on the patient's behalf)
// body: { decision: "Approved" | "Declined", note? }
router.patch('/plans/:planId/decision', auth, role('patient', 'dentist', 'admin', 'receptionist'), async (req, res) => {
  const planId = toId(req.params.planId, 'Plan');
  const [plan] = await db.select().from(treatmentPlans).where(eq(treatmentPlans.plan_id, planId));
  if (!plan) throw httpError(404, 'Plan not found');
  const patient = await openRecord(req, plan.patient_id);
  const { decision } = req.body;
  if (decision !== 'Approved' && decision !== 'Declined') throw httpError(400, 'Decision must be Approved or Declined');
  if (plan.status !== 'Proposed') throw httpError(409, `This plan is already ${plan.status}`);

  await db
    .update(treatmentPlans)
    .set({ status: decision, decision_note: clean(req.body.note, 'Note', 2000), decided_at: sql`now()` })
    .where(eq(treatmentPlans.plan_id, planId));
  if (plan.dentist_id) {
    await notify(
      await dentistUserId(plan.dentist_id),
      `${patient.name} ${decision === 'Approved' ? 'approved' : 'declined'} the treatment plan "${plan.diagnosis.slice(0, 80)}".`,
      `/record?id=${plan.patient_id}`,
      { kind: 'treatment-plan-decided' },
    );
  }
  res.json({ message: `Plan ${decision.toLowerCase()}` });
});

// DELETE /api/records/plans/:planId  (dentist who made it, admin) -> only while not approved
router.delete('/plans/:planId', auth, role('dentist', 'admin'), async (req, res) => {
  const planId = toId(req.params.planId, 'Plan');
  const [plan] = await db.select().from(treatmentPlans).where(eq(treatmentPlans.plan_id, planId));
  if (!plan) throw httpError(404, 'Plan not found');
  if (me(req).role === 'dentist' && plan.dentist_id !== me(req).dentist_id) throw httpError(403, 'You can only remove plans you made');
  if (plan.status === 'Approved' || plan.status === 'Completed') throw httpError(409, `An ${plan.status.toLowerCase()} plan cannot be removed`);
  await db.delete(treatmentPlans).where(eq(treatmentPlans.plan_id, planId));
  res.json({ message: 'Plan removed' });
});

// The text fields of a visit, checked. Used when adding and when editing a visit.
function visitFields(b: Record<string, unknown>) {
  if (!isDate(b.visit_date)) throw httpError(400, 'Visit date must look like 2026-11-20');
  if (isFuture(b.visit_date, '00:00:00')) throw httpError(400, 'Visit date cannot be in the future');
  const diagnosis = clean(b.diagnosis, 'Diagnosis', 2000);
  if (!diagnosis) throw httpError(400, 'Diagnosis is required');
  const treatment = clean(b.treatment, 'Procedure', 2000);
  const consent = b.consent_given === true;
  if (treatment && !consent) throw httpError(400, 'Confirm that the patient gave consent before recording a procedure');
  const followUp = clean(b.follow_up_date, 'Follow-up date', 10);
  if (followUp && (!isDate(followUp) || followUp <= b.visit_date)) {
    throw httpError(400, 'The follow-up date must be a real date after the visit');
  }
  return {
    visit_date: b.visit_date,
    teeth: clean(b.teeth, 'Teeth', 100),
    chief_complaint: clean(b.chief_complaint, 'Chief complaint', 2000),
    findings: clean(b.findings, 'Findings', 5000),
    diagnosis,
    treatment,
    consent_given: consent,
    materials_used: clean(b.materials_used, 'Materials used', 2000),
    post_op_notes: clean(b.post_op_notes, 'Post-treatment observations', 2000),
    aftercare: clean(b.aftercare, 'Aftercare instructions', 2000),
    follow_up_date: followUp,
    notes: clean(b.notes, 'Notes', 5000),
  };
}

// POST /api/records/:patientId/treatments  (dentist, admin) -> record a visit
// body: visit fields (see visitFields) + appointment_id?, plan_item_ids? (procedures from an approved plan done
// in this visit), stock? ([{ item_id, quantity }] taken from the inventory).
router.post('/:patientId/treatments', auth, role('dentist', 'admin'), async (req, res) => {
  const patientId = toId(req.params.patientId, 'Patient');
  const patient = await openRecord(req, patientId);
  const user = me(req);
  const fields = visitFields(req.body);

  let dentistId = user.role === 'dentist' ? Number(user.dentist_id) : null;
  let appointmentId: number | null = null;
  if (req.body.appointment_id) {
    const [appt] = await db
      .select({ patient_id: appointments.patient_id, status: appointments.status, dentist_id: schedules.dentist_id })
      .from(appointments)
      .innerJoin(schedules, eq(schedules.schedule_id, appointments.schedule_id))
      .where(eq(appointments.appointment_id, toId(req.body.appointment_id, 'Appointment')));
    if (!appt || appt.patient_id !== patientId) throw httpError(404, 'Appointment not found for this patient');
    if (appt.status === 'Cancelled') throw httpError(409, 'Cannot add a visit to a cancelled appointment');
    if (user.role === 'dentist' && appt.dentist_id !== dentistId) throw httpError(403, 'This is not your appointment');
    appointmentId = Number(req.body.appointment_id);
    dentistId = appt.dentist_id;
  }

  const itemIds: number[] = (Array.isArray(req.body.plan_item_ids) ? req.body.plan_item_ids : []).map((i: unknown) => toId(i, 'Plan item'));
  const stock: { item_id: number; quantity: number }[] = (Array.isArray(req.body.stock) ? req.body.stock : []).map(
    (s: { item_id: unknown; quantity: unknown }) => {
      const quantity = Number(s.quantity);
      if (!Number.isInteger(quantity) || quantity < 1) throw httpError(400, 'Material quantities must be whole numbers above 0');
      return { item_id: toId(s.item_id, 'Inventory item'), quantity };
    },
  );

  const { recordId, low } = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(treatmentRecords)
      .values({ patient_id: patientId, appointment_id: appointmentId, dentist_id: dentistId, ...fields })
      .returning({ record_id: treatmentRecords.record_id });
    // the patient was seen: close the appointment if it is still open
    if (appointmentId) {
      await tx
        .update(appointments)
        .set({ status: 'Done' })
        .where(and(eq(appointments.appointment_id, appointmentId), inArray(appointments.status, ['Pending', 'Confirmed', 'Checked In', 'In Progress'])));
    }

    if (itemIds.length) {
      const planItems = await tx
        .select({ item_id: treatmentPlanItems.item_id, plan_id: treatmentPlanItems.plan_id, status: treatmentPlans.status, patient_id: treatmentPlans.patient_id, done_at: treatmentPlanItems.done_at })
        .from(treatmentPlanItems)
        .innerJoin(treatmentPlans, eq(treatmentPlans.plan_id, treatmentPlanItems.plan_id))
        .where(inArray(treatmentPlanItems.item_id, itemIds));
      for (const id of itemIds) {
        const it = planItems.find((p) => p.item_id === id);
        if (!it || it.patient_id !== patientId) throw httpError(404, 'Plan item not found for this patient');
        if (it.status !== 'Approved') throw httpError(409, 'Only procedures from an approved plan can be marked done');
        if (it.done_at) throw httpError(409, 'One of the procedures is already done');
      }
      await tx.update(treatmentPlanItems).set({ record_id: row.record_id, done_at: sql`now()` }).where(inArray(treatmentPlanItems.item_id, itemIds));
      // a plan is completed when all of its procedures are done
      for (const planId of new Set(planItems.map((p) => p.plan_id))) {
        const [open] = await tx
          .select({ item_id: treatmentPlanItems.item_id })
          .from(treatmentPlanItems)
          .where(and(eq(treatmentPlanItems.plan_id, planId), isNull(treatmentPlanItems.done_at)))
          .limit(1);
        if (!open) await tx.update(treatmentPlans).set({ status: 'Completed' }).where(eq(treatmentPlans.plan_id, planId));
      }
    }

    const lowItems = [];
    for (const s of stock) {
      lowItems.push(
        await changeStock(tx, { itemId: s.item_id, change: -s.quantity, reason: 'Used', userId: user.user_id, recordId: row.record_id, note: `Used for ${patient.name}` }),
      );
    }
    return { recordId: row.record_id, low: lowItems };
  });

  await warnLowStock(low);
  if (fields.follow_up_date) {
    await notifyRole(
      ['receptionist'],
      `Follow-up for ${patient.name} recommended on ${fields.follow_up_date}. Please book it.`,
      '/queue',
      { kind: 'follow-up' },
    );
  }
  res.status(201).json({ record_id: recordId, message: 'Visit recorded' });
});

// The visit, checked: it exists, and a dentist may only change visits they wrote.
async function ownVisit(req: Request) {
  const id = toId(req.params.id, 'Visit');
  const [row] = await db.select().from(treatmentRecords).where(eq(treatmentRecords.record_id, id));
  if (!row) throw httpError(404, 'Visit not found');
  if (me(req).role === 'dentist' && row.dentist_id !== me(req).dentist_id) {
    throw httpError(403, 'You can only change visits you wrote');
  }
  return row;
}

// PUT /api/records/treatments/:id  (dentist who wrote it, admin) -> correct the visit's notes
router.put('/treatments/:id', auth, role('dentist', 'admin'), async (req, res) => {
  const row = await ownVisit(req);
  await db.update(treatmentRecords).set(visitFields(req.body)).where(eq(treatmentRecords.record_id, row.record_id));
  res.json({ message: 'Visit updated' });
});

// DELETE /api/records/treatments/:id  (dentist who wrote it, admin) -> remove a wrong entry.
// Plan procedures done in it become "not done" again. Stock taken stays taken (the inventory history keeps it).
router.delete('/treatments/:id', auth, role('dentist', 'admin'), async (req, res) => {
  const row = await ownVisit(req);
  await db.transaction(async (tx) => {
    const reopened = await tx
      .update(treatmentPlanItems)
      .set({ record_id: null, done_at: null })
      .where(eq(treatmentPlanItems.record_id, row.record_id))
      .returning({ plan_id: treatmentPlanItems.plan_id });
    const planIds = [...new Set(reopened.map((r) => r.plan_id))];
    if (planIds.length) {
      await tx
        .update(treatmentPlans)
        .set({ status: 'Approved' })
        .where(and(inArray(treatmentPlans.plan_id, planIds), eq(treatmentPlans.status, 'Completed')));
    }
    await tx.delete(treatmentRecords).where(eq(treatmentRecords.record_id, row.record_id));
  });
  res.json({ message: 'Visit removed' });
});

export default router;
