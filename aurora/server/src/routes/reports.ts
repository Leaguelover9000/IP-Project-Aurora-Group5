// Reports for the admin: appointments, patients, treatment plans, dental findings and inventory.
// (Money from billing is not part of this system; plan values are estimates from service prices.)
import { Router } from 'express';
import { and, asc, count, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../db/index.ts';
import { appointments, dentists, inventoryItems, schedules, services, treatmentPlanItems, treatmentPlans, users } from '../db/schema.ts';
import { auth, role } from '../middleware/auth.ts';
import { httpError, isDate } from '../utils.ts';

const router = Router();
const doctor = alias(users, 'du');

// GET /api/reports?from=YYYY-MM-DD&to=YYYY-MM-DD  (default: the last 30 days up to today)
router.get('/', auth, role('admin'), async (req, res) => {
  const today = new Date().toLocaleDateString('en-CA');
  const monthAgo = new Date(Date.now() - 29 * 86400000).toLocaleDateString('en-CA');
  const from = req.query.from ? String(req.query.from) : monthAgo;
  const to = req.query.to ? String(req.query.to) : today;
  if (!isDate(from) || !isDate(to)) throw httpError(400, 'Dates must look like 2026-11-20');
  if (from > to) throw httpError(400, 'The start date must be before the end date');

  // appointments whose slot falls in the range
  const inRange = and(gte(schedules.schedule_date, from), lte(schedules.schedule_date, to));
  const byStatus = await db
    .select({ status: appointments.status, n: count() })
    .from(appointments)
    .innerJoin(schedules, eq(schedules.schedule_id, appointments.schedule_id))
    .where(inRange)
    .groupBy(appointments.status);
  const byDentist = await db
    .select({
      name: doctor.name,
      total: count(),
      done: sql<number>`count(*) filter (where ${appointments.status} = 'Done')`.mapWith(Number),
      cancelled: sql<number>`count(*) filter (where ${appointments.status} = 'Cancelled')`.mapWith(Number),
    })
    .from(appointments)
    .innerJoin(schedules, eq(schedules.schedule_id, appointments.schedule_id))
    .innerJoin(dentists, eq(dentists.dentist_id, schedules.dentist_id))
    .innerJoin(doctor, eq(doctor.user_id, dentists.user_id))
    .where(inRange)
    .groupBy(doctor.name)
    .orderBy(desc(count()));
  const byService = await db
    .select({ name: services.name, n: count() })
    .from(appointments)
    .innerJoin(schedules, eq(schedules.schedule_id, appointments.schedule_id))
    .innerJoin(services, eq(services.service_id, appointments.service_id))
    .where(and(inRange, sql`${appointments.status} <> 'Cancelled'`))
    .groupBy(services.name)
    .orderBy(desc(count()));
  // weeks start on Monday
  const byWeek = await db
    .select({
      week: sql<string>`to_char(date_trunc('week', ${schedules.schedule_date}), 'YYYY-MM-DD')`,
      n: count(),
    })
    .from(appointments)
    .innerJoin(schedules, eq(schedules.schedule_id, appointments.schedule_id))
    .where(and(inRange, sql`${appointments.status} <> 'Cancelled'`))
    .groupBy(sql`1`)
    .orderBy(asc(sql`1`));
  // past appointments nobody closed: the patient did not come
  const [{ noShows }] = await db
    .select({ noShows: count() })
    .from(appointments)
    .innerJoin(schedules, eq(schedules.schedule_id, appointments.schedule_id))
    .where(and(inRange, inArray(appointments.status, ['Pending', 'Confirmed']), sql`${schedules.schedule_date} < current_date`));

  const [{ patients }] = await db.select({ patients: count() }).from(users).where(eq(users.role, 'patient'));
  const [{ newPatients }] = await db
    .select({ newPatients: count() })
    .from(users)
    .where(and(eq(users.role, 'patient'), sql`${users.created_at}::date between ${from} and ${to}`));

  const plansByStatus = await db
    .select({
      status: treatmentPlans.status,
      n: sql<number>`count(distinct ${treatmentPlans.plan_id})`.mapWith(Number),
      value: sql<number>`coalesce(sum(${treatmentPlanItems.price}), 0)`.mapWith(Number),
    })
    .from(treatmentPlans)
    .leftJoin(treatmentPlanItems, eq(treatmentPlanItems.plan_id, treatmentPlans.plan_id))
    .where(sql`${treatmentPlans.created_at}::date between ${from} and ${to}`)
    .groupBy(treatmentPlans.status);

  // the current state of every tooth (newest finding per tooth), counted by condition
  const conditions = await db.execute<{ condition: string; n: number }>(sql`
    select condition, count(*)::int as n from (
      select distinct on (patient_id, tooth) condition
      from tooth_findings order by patient_id, tooth, created_at desc, finding_id desc
    ) latest
    where condition <> 'Healthy'
    group by condition order by n desc`);

  const lowStock = await db
    .select({ name: inventoryItems.name, quantity: inventoryItems.quantity, reorder_level: inventoryItems.reorder_level, unit: inventoryItems.unit })
    .from(inventoryItems)
    .where(lte(inventoryItems.quantity, inventoryItems.reorder_level))
    .orderBy(asc(inventoryItems.quantity));
  const expiring = await db
    .select({ name: inventoryItems.name, expiry_date: inventoryItems.expiry_date, quantity: inventoryItems.quantity, unit: inventoryItems.unit })
    .from(inventoryItems)
    .where(and(sql`${inventoryItems.expiry_date} is not null`, sql`${inventoryItems.expiry_date} <= current_date + 30`))
    .orderBy(asc(inventoryItems.expiry_date));

  res.json({
    from,
    to,
    appointments: { byStatus, byDentist, byService, byWeek, noShows },
    patients: { total: patients, new: newPatients },
    plans: plansByStatus,
    conditions: conditions.rows,
    inventory: { lowStock, expiring },
  });
});

export default router;
