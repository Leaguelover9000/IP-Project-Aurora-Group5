import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { and, asc, count, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { appointments, dentists, schedules, users } from '../db/schema.ts';
import { calendar } from '../integrations/calendar/seam.ts';
import { auth, role } from '../middleware/auth.ts';
import { httpError, isDate, isEmail, toId } from '../utils.ts';

const router = Router();

// GET /api/dentists  -> list all dentists
router.get('/', auth, async (req, res) => {
  const rows = await db
    .select({
      dentist_id: dentists.dentist_id,
      user_id: users.user_id,
      name: users.name,
      email: users.email,
      phone: users.phone,
      specialization: dentists.specialization,
    })
    .from(dentists)
    .innerJoin(users, eq(users.user_id, dentists.user_id))
    .orderBy(asc(users.name));
  res.json(rows);
});

// GET /api/dentists/:id/schedule?date=YYYY-MM-DD  -> the dentist's OPEN slots
// (this is the scheduling integration: only future slots with status = Open)
router.get('/:id/schedule', auth, async (req, res) => {
  const date = req.query.date ? String(req.query.date) : '';
  const includeBooked = req.query.include_booked === '1';
  if (date && !isDate(date)) throw httpError(400, 'Date must look like 2026-11-20');
  const id = toId(req.params.id, 'Dentist');

  const [dentist] = await db
    .select({ name: users.name, specialization: dentists.specialization })
    .from(dentists)
    .innerJoin(users, eq(users.user_id, dentists.user_id))
    .where(eq(dentists.dentist_id, id));
  if (!dentist) throw httpError(404, 'Dentist not found');

  const slots = await db
    .select({
      schedule_id: schedules.schedule_id,
      dentist_id: schedules.dentist_id,
      schedule_date: schedules.schedule_date,
      start_time: schedules.start_time,
      end_time: schedules.end_time,
      status: schedules.status,
    })
    .from(schedules)
    .where(
      and(
        eq(schedules.dentist_id, id),
        includeBooked ? undefined : eq(schedules.status, 'Open'),
        sql`${schedules.schedule_date} + ${schedules.start_time} > localtimestamp`,
        date ? eq(schedules.schedule_date, date) : undefined,
      ),
    )
    .orderBy(asc(schedules.schedule_date), asc(schedules.start_time));
  res.json(slots.map((s) => ({ ...s, doctor_name: dentist.name, specialization: dentist.specialization })));
});

// POST /api/dentists  (admin) -> creates the login account and the dentist profile
router.post('/', auth, role('admin'), async (req, res) => {
  const { name, email, password, phone, specialization } = req.body;
  if (!name || !String(name).trim()) throw httpError(400, 'Name is required');
  if (!isEmail(email)) throw httpError(400, 'Please enter a valid email');
  if (!password || String(password).length < 6) throw httpError(400, 'Password must be at least 6 characters');

  const hash = await bcrypt.hash(String(password), 10);
  const dentistId = await db.transaction(async (tx) => {
    const [u] = await tx
      .insert(users)
      .values({ name: String(name).trim(), email: email.trim().toLowerCase(), password_hash: hash, phone: phone || null, role: 'dentist' })
      .returning({ user_id: users.user_id });
    const [d] = await tx
      .insert(dentists)
      .values({ user_id: u.user_id, specialization: String(specialization || 'General Dentistry').trim() })
      .returning({ dentist_id: dentists.dentist_id });
    return d.dentist_id;
  });
  res.status(201).json({ dentist_id: dentistId, message: 'Dentist added' });
});

// PUT /api/dentists/:id  (admin)
router.put('/:id', auth, role('admin'), async (req, res) => {
  const { name, email, password, phone, specialization } = req.body;
  if (!name || !String(name).trim()) throw httpError(400, 'Name is required');
  if (!isEmail(email)) throw httpError(400, 'Please enter a valid email');
  if (password && String(password).length < 6) throw httpError(400, 'Password must be at least 6 characters');
  const id = toId(req.params.id, 'Dentist');

  const [dentist] = await db.select({ user_id: dentists.user_id }).from(dentists).where(eq(dentists.dentist_id, id));
  if (!dentist) throw httpError(404, 'Dentist not found');

  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({
        name: String(name).trim(),
        email: email.trim().toLowerCase(),
        phone: phone || null,
        ...(password ? { password_hash: await bcrypt.hash(String(password), 10) } : {}),
      })
      .where(eq(users.user_id, dentist.user_id));
    await tx
      .update(dentists)
      .set({ specialization: String(specialization || 'General Dentistry').trim() })
      .where(eq(dentists.dentist_id, id));
  });
  res.json({ message: 'Dentist updated' });
});

// DELETE /api/dentists/:id  (admin)
router.delete('/:id', auth, role('admin'), async (req, res) => {
  const id = toId(req.params.id, 'Dentist');
  const [dentist] = await db.select({ user_id: dentists.user_id }).from(dentists).where(eq(dentists.dentist_id, id));
  if (!dentist) throw httpError(404, 'Dentist not found');

  const [{ n }] = await db
    .select({ n: count() })
    .from(appointments)
    .innerJoin(schedules, eq(schedules.schedule_id, appointments.schedule_id))
    .where(and(eq(schedules.dentist_id, id), inArray(appointments.status, ['Pending', 'Confirmed'])));
  if (n > 0) {
    throw httpError(409, 'This dentist still has active appointments. Cancel them first.');
  }

  // Every appointment this dentist owns is about to be destroyed by the cascade below, together with
  // the external identity that makes its calendar event removable. So the calendars are told first,
  // while those rows — and their Provider State — still exist. Order matters: after the delete there
  // is nothing left to look the events up by, and they would be stranded forever.
  const owned = await db
    .select({ appointment_id: appointments.appointment_id })
    .from(appointments)
    .innerJoin(schedules, eq(schedules.schedule_id, appointments.schedule_id))
    .where(eq(schedules.dentist_id, id))
    .orderBy(asc(appointments.appointment_id));
  await calendar.dentistDeleted(owned.map((a) => a.appointment_id));

  // deleting the user also removes the dentist profile and slots (ON DELETE CASCADE)
  await db.delete(users).where(eq(users.user_id, dentist.user_id));
  res.json({ message: 'Dentist deleted' });
});

export default router;
