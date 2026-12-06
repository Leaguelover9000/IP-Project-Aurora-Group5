import { Router } from 'express';
import { and, desc, eq, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { calendar } from '../integrations/calendar/seam.ts';
import { findProviderStates } from '../integrations/calendar/state.ts';
import { findDeliveries } from '../integrations/email/deliveries.ts';
import { email } from '../integrations/email/seam.ts';
import type { AppointmentFacts } from '../integrations/calendar/provider.ts';
import { db } from '../db/index.ts';
import { appointmentStatus, appointments, dentists, schedules, services, users, type AppointmentStatus } from '../db/schema.ts';
import { auth, me, role, type Role } from '../middleware/auth.ts';
import type { EmailFacts } from '../integrations/email/bodies.ts';
import { dentistUserId, notify } from '../notify.ts';
import { clinicToday, httpError, isDate, isFuture, longDate, toClock, toId } from '../utils.ts';

const router = Router();

// The facts an email may state about an appointment: dentist, service, date and time. Built from the
// row, so the patient's reason for the visit and anything clinical on their record cannot ride along.
function emailFacts(appt: {
  appointment_id: number;
  doctor_name: string;
  service_name: string;
  schedule_date: string;
  start_time: string;
}): EmailFacts {
  return {
    appointmentId: appt.appointment_id,
    doctorName: appt.doctor_name,
    serviceName: appt.service_name,
    date: appt.schedule_date,
    startTime: appt.start_time,
  };
}

// The facts a calendar command needs, from the row this route already read: dentist, service, date
// and time. Built from the row, so the patient's reason for the visit and anything clinical on their
// record cannot ride along.
type CalendarFactsRow = {
  appointment_id: number;
  doctor_name: string;
  service_name: string;
  schedule_date: string;
  start_time: string;
  end_time: string;
  patient_name: string;
  patient_phone: string | null;
};

function calendarFacts(appt: CalendarFactsRow): AppointmentFacts {
  return {
    appointmentId: appt.appointment_id,
    date: appt.schedule_date,
    startTime: appt.start_time,
    endTime: appt.end_time,
    patientName: appt.patient_name,
    patientPhone: appt.patient_phone,
    doctorName: appt.doctor_name,
    serviceName: appt.service_name,
  };
}

// users appears twice: once as the patient, once as the dentist's login account
const patient = alias(users, 'p');
const doctor = alias(users, 'du');

// Shared SELECT that returns appointments with patient, dentist, service and time.
function findAppointments(where?: SQL) {
  return db
    .select({
      appointment_id: appointments.appointment_id,
      status: appointments.status,
      reason: appointments.reason,
      patient_confirmed_at: appointments.patient_confirmed_at,
      checked_in_at: appointments.checked_in_at,
      created_at: appointments.created_at,
      patient_id: appointments.patient_id,
      patient_name: patient.name,
      patient_phone: patient.phone,
      schedule_id: schedules.schedule_id,
      schedule_date: schedules.schedule_date,
      start_time: schedules.start_time,
      end_time: schedules.end_time,
      dentist_id: dentists.dentist_id,
      doctor_name: doctor.name,
      service_id: services.service_id,
      service_name: services.name,
      price: services.price,
    })
    .from(appointments)
    .innerJoin(patient, eq(patient.user_id, appointments.patient_id))
    .innerJoin(schedules, eq(schedules.schedule_id, appointments.schedule_id))
    .innerJoin(dentists, eq(dentists.dentist_id, schedules.dentist_id))
    .innerJoin(doctor, eq(doctor.user_id, dentists.user_id))
    .innerJoin(services, eq(services.service_id, appointments.service_id))
    .where(where)
    .orderBy(desc(schedules.schedule_date), desc(schedules.start_time));
}

// POST /api/appointments  (patient, receptionist or admin) -> book a slot
// body: { schedule_id, service_id, reason?, patient_id (staff only) }
router.post('/', auth, role('patient', 'admin', 'receptionist'), async (req, res) => {
  const scheduleId = Number(req.body.schedule_id);
  const serviceId = Number(req.body.service_id);
  if (!scheduleId || !serviceId) throw httpError(400, 'schedule_id and service_id are required');

  const patientId = me(req).role === 'patient' ? me(req).user_id : Number(req.body.patient_id);
  if (!patientId) throw httpError(400, 'patient_id is required');
  const reason = String(req.body.reason ?? '').trim().slice(0, 255) || null;

  const appointmentId = await db.transaction(async (tx) => {
    // lock the slot row so two people cannot book it at the same time
    const [slot] = await tx
      .select()
      .from(schedules)
      .where(eq(schedules.schedule_id, toId(scheduleId, 'Slot')))
      .for('update');
    if (!slot) throw httpError(404, 'Slot not found');
    if (slot.status !== 'Open') throw httpError(409, 'This slot is no longer available');
    if (!isFuture(slot.schedule_date, slot.start_time)) throw httpError(400, 'This slot is already in the past');

    const [svc] = await tx
      .select({ service_id: services.service_id })
      .from(services)
      .where(eq(services.service_id, toId(serviceId, 'Service')));
    if (!svc) throw httpError(404, 'Service not found');

    const [pat] = await tx
      .select({ user_id: users.user_id })
      .from(users)
      .where(and(eq(users.user_id, toId(patientId, 'Patient')), eq(users.role, 'patient')));
    if (!pat) throw httpError(404, 'Patient not found');

    const [appt] = await tx
      .insert(appointments)
      .values({ patient_id: patientId, schedule_id: scheduleId, service_id: serviceId, status: 'Pending', reason })
      .returning({ appointment_id: appointments.appointment_id });
    await tx.update(schedules).set({ status: 'Booked' }).where(eq(schedules.schedule_id, scheduleId));
    return appt.appointment_id;
  });

  // The booking is saved. Now hand it to every enabled calendar (never blocks or breaks the booking).
  const [booked] = await findAppointments(eq(appointments.appointment_id, appointmentId));
  if (booked) {
    // Both halves of the external work start before either is awaited, so the booking waits for the
    // slower one rather than for their sum: the fan-out is bounded at EXTERNAL_WORK_BUDGET_MS
    // (calendar/seam.ts) and the email at EMAIL_WORK_BUDGET_MS (email/seam.ts), so the total a 201 can
    // spend on a calendar and a mailbox is one of those, not the two added together.
    await Promise.all([
      calendar.booked(calendarFacts(booked)),
      (async () => {
        await notify(
          await dentistUserId(booked.dentist_id),
          `New booking: ${booked.patient_name} on ${booked.schedule_date} at ${booked.start_time.slice(0, 5)} (${booked.service_name})`,
          '/dentist-appointments',
          { kind: 'booking-notice' },
        );
        // The patient's own confirmation, in the app and by email: one event, one set of facts, so the two
        // views cannot drift apart.
        await notify(
          booked.patient_id,
          `Your appointment with ${booked.doctor_name} is booked for ${longDate(booked.schedule_date)} at ${toClock(booked.start_time)} (${booked.service_name}).`,
          '/my-appointments',
          { kind: 'booking-confirmation', email: emailFacts(booked) },
        );
      })(),
    ]);
  }

  res.status(201).json({ appointment_id: appointmentId, status: 'Pending', message: 'Appointment booked' });
});

// GET /api/appointments/me  (patient) -> my appointments
router.get('/me', auth, role('patient'), async (req, res) => {
  res.json(await findAppointments(eq(appointments.patient_id, me(req).user_id)));
});

// GET /api/appointments?status=&date=  (staff: all, dentist: only their own)
// date=YYYY-MM-DD gives one day, e.g. today's queue.
router.get('/', auth, role('admin', 'dentist', 'receptionist', 'assistant'), async (req, res) => {
  const status = req.query.status ? String(req.query.status) : '';
  if (status && !appointmentStatus.enumValues.includes(status as AppointmentStatus)) {
    throw httpError(400, `Status must be one of: ${appointmentStatus.enumValues.join(', ')}`);
  }
  const date = req.query.date ? String(req.query.date) : '';
  if (date && !isDate(date)) throw httpError(400, 'Date must look like 2026-11-20');
  const user = me(req);
  res.json(
    await findAppointments(
      and(
        user.role === 'dentist' ? eq(schedules.dentist_id, Number(user.dentist_id)) : undefined,
        status ? eq(appointments.status, status as AppointmentStatus) : undefined,
        date ? eq(schedules.schedule_date, date) : undefined,
      ),
    ),
  );
});

// PATCH /api/appointments/:id/attend  (patient, own) -> "I will come" (answers the reminder)
router.patch('/:id/attend', auth, role('patient'), async (req, res) => {
  const id = toId(req.params.id, 'Appointment');
  const [appt] = await db.select().from(appointments).where(eq(appointments.appointment_id, id));
  if (!appt || appt.patient_id !== me(req).user_id) throw httpError(404, 'Appointment not found');
  if (!['Pending', 'Confirmed'].includes(appt.status)) throw httpError(409, `A ${appt.status} appointment cannot be confirmed`);
  await db.update(appointments).set({ patient_confirmed_at: sql`now()` }).where(eq(appointments.appointment_id, id));
  res.json({ message: 'Thank you! The clinic knows you will come.' });
});

// PATCH /api/appointments/:id/cancel  (patient: own only, receptionist and admin: any)
// Cancelling frees the slot again and removes the appointment from every enabled calendar.
router.patch('/:id/cancel', auth, role('patient', 'admin', 'receptionist'), async (req, res) => {
  const id = toId(req.params.id, 'Appointment');
  await db.transaction(async (tx) => {
    const [appt] = await tx.select().from(appointments).where(eq(appointments.appointment_id, id)).for('update');
    if (!appt) throw httpError(404, 'Appointment not found');
    if (me(req).role === 'patient' && appt.patient_id !== me(req).user_id) {
      throw httpError(403, 'This is not your appointment');
    }
    if (!['Pending', 'Confirmed'].includes(appt.status)) {
      throw httpError(409, `A ${appt.status} appointment cannot be cancelled`);
    }
    await tx.update(appointments).set({ status: 'Cancelled' }).where(eq(appointments.appointment_id, id));
    await tx.update(schedules).set({ status: 'Open' }).where(eq(schedules.schedule_id, appt.schedule_id));
  });

  // The patient is told it is cancelled — in the app and by email, from the same appointment facts —
  // while the calendar removes the event. The two halves run together for the same reason the booking's
  // do: the request waits for the slower one, not for their sum. Only after the cancellation has
  // committed, so a provider problem cannot undo it.
  const [cancelled] = await findAppointments(eq(appointments.appointment_id, id));
  await Promise.all([
    calendar.cancelled(id),
    cancelled
      ? notify(
          cancelled.patient_id,
          `Your appointment with ${cancelled.doctor_name} on ${longDate(cancelled.schedule_date)} at ${toClock(cancelled.start_time)} (${cancelled.service_name}) has been cancelled.`,
          '/my-appointments',
          { kind: 'cancellation', email: emailFacts(cancelled) },
        )
      : Promise.resolve(),
  ]);
  res.json({ message: 'Appointment cancelled' });
});

// GET /api/appointments/:id/providers  (staff; a dentist only for their own appointments)
// Each enabled calendar's Provider State for one appointment: what it was asked, what it recorded,
// and why the last attempt failed. No row for a provider means "never attempted", which is normal.
router.get('/:id/providers', auth, role('admin', 'dentist', 'receptionist', 'assistant'), async (req, res) => {
  const id = toId(req.params.id, 'Appointment');
  const [appt] = await findAppointments(eq(appointments.appointment_id, id));
  if (!appt) throw httpError(404, 'Appointment not found');
  if (me(req).role === 'dentist' && appt.dentist_id !== me(req).dentist_id) {
    throw httpError(403, 'This is not your appointment');
  }
  res.json(await findProviderStates(id));
});

// GET /api/appointments/:id/deliveries  (staff; a dentist only for their own appointments)
// Every email attempt recorded for one appointment, oldest first: what was sent, to which address, and
// whether the provider took it. No row means no attempt was made, which is normal when the email
// Integration is off.
router.get('/:id/deliveries', auth, role('admin', 'dentist', 'receptionist', 'assistant'), async (req, res) => {
  const id = toId(req.params.id, 'Appointment');
  const [appt] = await findAppointments(eq(appointments.appointment_id, id));
  if (!appt) throw httpError(404, 'Appointment not found');
  if (me(req).role === 'dentist' && appt.dentist_id !== me(req).dentist_id) {
    throw httpError(403, 'This is not your appointment');
  }
  res.json(await findDeliveries(id));
});

// The visit flow: which status can follow which, and who may make the change.
const FLOW: Record<string, { from: AppointmentStatus[]; roles: Role[] }> = {
  Confirmed: { from: ['Pending'], roles: ['dentist', 'admin', 'receptionist'] },
  'Checked In': { from: ['Pending', 'Confirmed'], roles: ['receptionist', 'admin'] }, // patient arrived, joins the queue
  'In Progress': { from: ['Checked In'], roles: ['dentist', 'admin'] }, // dentist calls the patient in
  Done: { from: ['Pending', 'Confirmed', 'Checked In', 'In Progress'], roles: ['dentist', 'admin'] },
};

// PATCH /api/appointments/:id/status  (dentist: own only)
// body: { status: "Confirmed" | "Checked In" | "In Progress" | "Done" }
router.patch('/:id/status', auth, role('dentist', 'admin', 'receptionist'), async (req, res) => {
  const { status } = req.body;
  const step = FLOW[status];
  if (!step) throw httpError(400, `Status must be one of: ${Object.keys(FLOW).join(', ')}`);
  if (!step.roles.includes(me(req).role)) throw httpError(403, 'You are not allowed to do this');
  const id = toId(req.params.id, 'Appointment');

  const [appt] = await findAppointments(eq(appointments.appointment_id, id));
  if (!appt) throw httpError(404, 'Appointment not found');
  if (me(req).role === 'dentist' && appt.dentist_id !== me(req).dentist_id) {
    throw httpError(403, 'This is not your appointment');
  }
  if (!step.from.includes(appt.status)) {
    throw httpError(409, `Cannot change a ${appt.status} appointment to ${status}`);
  }
  if (status === 'Checked In' && appt.schedule_date !== clinicToday()) {
    throw httpError(409, 'Patients can only be checked in on the day of their appointment');
  }

  await db
    .update(appointments)
    .set({ status, ...(status === 'Checked In' ? { checked_in_at: sql`now()` } : {}) })
    .where(eq(appointments.appointment_id, id));

  // The visit has started or is over: the calendar should show what happened, not what was planned,
  // so the appointment's event is removed once the status change has committed (same ordering as
  // booking and cancellation). The seam records a failure instead of throwing, so a calendar problem
  // can neither undo the change nor alter the response.
  if (status === 'In Progress' || status === 'Done') await calendar.completed(id);

  // A confirmation or a check-in keeps the appointment going ahead, which is exactly the next
  // lifecycle change that retries a calendar which was down when it was booked. Only the providers
  // whose command is still due are re-asked — never the ones that already have the event, and never
  // the removal path, where `completed` above is the command and no event is wanted.
  //
  // The same moment is when a confirmation the patient never received is owed again: the email retry is
  // as narrow as the calendar's (only a failed booking-confirmation for this appointment), and the two
  // run together so the status change waits for the slower one rather than for their sum.
  if (status === 'Confirmed' || status === 'Checked In') {
    await Promise.all([
      calendar.retryDueCreates(calendarFacts(appt)),
      email.retryFailedConfirmation(emailFacts(appt)),
    ]);
  }

  if (status === 'Checked In') {
    await notify(
      await dentistUserId(appt.dentist_id),
      `${appt.patient_name} has checked in and is waiting (${appt.start_time.slice(0, 5)}, ${appt.service_name})`,
      '/queue',
      { kind: 'check-in' },
    );
  }
  res.json({ message: `Appointment marked ${status}` });
});

export default router;
