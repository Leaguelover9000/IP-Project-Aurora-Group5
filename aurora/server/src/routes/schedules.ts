import { Router } from 'express';
import { and, asc, eq, gt, gte, lt, ne, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { appointments, dentists, schedules, users } from '../db/schema.ts';
import { auth, me, role } from '../middleware/auth.ts';
import { httpError, isDate, isFuture, normTime, toId, toMinutes, toTime } from '../utils.ts';

const router = Router();

// GET /api/schedules/me  (dentist) -> my upcoming slots, with the patient if booked
//
// A booked slot carries the appointment that holds it, whatever state that visit is in — a slot whose
// patient has already checked in is still somebody's appointment, and a page that cannot name them
// leaves a dentist looking at a slot they cannot explain. Only a `Cancelled` appointment is left out:
// it frees its slot again (the cancel route sets the slot back to `Open`), so one still sitting on a
// `Booked` slot is stale data and is not that slot's occupant. At most one row can match per slot:
// booking refuses a slot that is not `Open` (409), so a slot never has two live appointments.
router.get('/me', auth, role('dentist'), async (req, res) => {
  const rows = await db
    .select({
      schedule_id: schedules.schedule_id,
      schedule_date: schedules.schedule_date,
      start_time: schedules.start_time,
      end_time: schedules.end_time,
      status: schedules.status,
      appointment_id: appointments.appointment_id,
      appointment_status: appointments.status,
      patient_name: users.name,
    })
    .from(schedules)
    .leftJoin(
      appointments,
      and(
        eq(appointments.schedule_id, schedules.schedule_id),
        ne(appointments.status, 'Cancelled'),
      ),
    )
    .leftJoin(users, eq(users.user_id, appointments.patient_id))
    .where(and(eq(schedules.dentist_id, Number(me(req).dentist_id)), gte(schedules.schedule_date, sql`current_date`)))
    .orderBy(asc(schedules.schedule_date), asc(schedules.start_time));
  res.json(rows);
});

// POST /api/schedules  (dentist or admin) -> add one slot, or many slots at once
// body: { schedule_date, start_time, end_time, slot_minutes?, dentist_id? (admin only) }
// If slot_minutes is given, the time range is cut into slots of that length.
router.post('/', auth, role('dentist', 'admin'), async (req, res) => {
  const dentistId = me(req).role === 'dentist' ? Number(me(req).dentist_id) : Number(req.body.dentist_id);
  if (!dentistId) throw httpError(400, 'dentist_id is required');

  const [d] = await db
    .select({ dentist_id: dentists.dentist_id })
    .from(dentists)
    .where(eq(dentists.dentist_id, toId(dentistId, 'Dentist')));
  if (!d) throw httpError(404, 'Dentist not found');

  const { schedule_date: date } = req.body;
  const start = normTime(req.body.start_time);
  const end = normTime(req.body.end_time);
  if (!isDate(date)) throw httpError(400, 'Date must look like 2026-11-20');
  if (!start || !end) throw httpError(400, 'Start and end time must look like 09:00');
  if (toMinutes(end) <= toMinutes(start)) throw httpError(400, 'End time must be later than start time');
  if (!isFuture(date, start)) throw httpError(400, 'You can only add slots in the future');

  // cut the range into slots
  const slotMinutes = req.body.slot_minutes ? Number(req.body.slot_minutes) : null;
  const slots: (typeof schedules.$inferInsert)[] = [];
  if (slotMinutes) {
    if (!Number.isInteger(slotMinutes) || slotMinutes < 10) throw httpError(400, 'Slot length must be at least 10 minutes');
    const total = toMinutes(end) - toMinutes(start);
    if (total % slotMinutes !== 0) {
      throw httpError(400, `The time range (${total} min) must divide evenly into ${slotMinutes}-minute slots`);
    }
    for (let m = toMinutes(start); m < toMinutes(end); m += slotMinutes) {
      slots.push({ dentist_id: dentistId, schedule_date: date, start_time: toTime(m), end_time: toTime(m + slotMinutes) });
    }
  } else {
    slots.push({ dentist_id: dentistId, schedule_date: date, start_time: start, end_time: end });
  }
  if (slots.length > 48) throw httpError(400, 'Too many slots at once (maximum 48)');

  // a dentist cannot have overlapping slots
  const [overlap] = await db
    .select({ schedule_id: schedules.schedule_id })
    .from(schedules)
    .where(
      and(
        eq(schedules.dentist_id, dentistId),
        eq(schedules.schedule_date, date),
        lt(schedules.start_time, end),
        gt(schedules.end_time, start),
      ),
    )
    .limit(1);
  if (overlap) throw httpError(409, 'These times overlap with a slot you already have on that date');

  await db.insert(schedules).values(slots);
  res.status(201).json({ created: slots.length, message: `${slots.length} slot(s) added` });
});

// DELETE /api/schedules?date=YYYY-MM-DD  (dentist or admin) -> clear one day's availability at once
// query: { date, dentist_id? (admin only) }
// Only Open slots go; a booked slot is somebody's appointment, so it is kept and counted, and the way
// to free it is to cancel that appointment.
router.delete('/', auth, role('dentist', 'admin'), async (req, res) => {
  const date = req.query.date;
  if (!isDate(date)) throw httpError(400, 'Date must look like 2026-11-20');

  const dentistId = me(req).role === 'dentist' ? Number(me(req).dentist_id) : Number(req.query.dentist_id);
  if (!dentistId) throw httpError(400, 'dentist_id is required');

  const [d] = await db
    .select({ dentist_id: dentists.dentist_id })
    .from(dentists)
    .where(eq(dentists.dentist_id, toId(dentistId, 'Dentist')));
  if (!d) throw httpError(404, 'Dentist not found');

  const removed = await db
    .delete(schedules)
    .where(and(eq(schedules.dentist_id, dentistId), eq(schedules.schedule_date, date), eq(schedules.status, 'Open')))
    .returning({ schedule_id: schedules.schedule_id });
  // What is left on that day is exactly the booked slots, so the UI can say why the day did not empty.
  const kept = await db
    .select({ schedule_id: schedules.schedule_id })
    .from(schedules)
    .where(and(eq(schedules.dentist_id, dentistId), eq(schedules.schedule_date, date), eq(schedules.status, 'Booked')));

  res.json({ date, removed: removed.length, kept: kept.length });
});

// DELETE /api/schedules/:id  (dentist or admin) -> only if the slot is still Open
router.delete('/:id', auth, role('dentist', 'admin'), async (req, res) => {
  const id = toId(req.params.id, 'Slot');
  const [slot] = await db.select().from(schedules).where(eq(schedules.schedule_id, id));
  if (!slot) throw httpError(404, 'Slot not found');
  if (me(req).role === 'dentist' && slot.dentist_id !== me(req).dentist_id) {
    throw httpError(403, 'This is not your slot');
  }
  if (slot.status !== 'Open') {
    throw httpError(409, 'This slot is booked. Cancel the appointment first.');
  }
  await db.delete(schedules).where(eq(schedules.schedule_id, id));
  res.json({ message: 'Slot removed' });
});

export default router;
