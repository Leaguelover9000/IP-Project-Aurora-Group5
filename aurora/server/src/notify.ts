// In-app notifications (the bell in the menu) and the appointment reminder job.
import { and, eq, gt, inArray, isNull, lte, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { config } from './config.ts';
import { db } from './db/index.ts';
import { appointments, dentists, notifications, schedules, users, type Role } from './db/schema.ts';

// notify(5, 'Hello', '/record')  or  notify([5, 6], ...)
export async function notify(userIds: number | number[], message: string, link: string | null = null) {
  const ids = [...new Set(Array.isArray(userIds) ? userIds : [userIds])].filter(Boolean);
  if (ids.length === 0) return;
  await db.insert(notifications).values(ids.map((user_id) => ({ user_id, message: message.slice(0, 255), link })));
}

// Sends to every active account with one of these roles (e.g. all receptionists).
export async function notifyRole(roles: Role[], message: string, link: string | null = null) {
  const rows = await db
    .select({ user_id: users.user_id })
    .from(users)
    .where(and(inArray(users.role, roles), eq(users.active, true)));
  await notify(
    rows.map((r) => r.user_id),
    message,
    link,
  );
}

// The login account of a dentist (to notify them).
export async function dentistUserId(dentistId: number) {
  const [d] = await db.select({ user_id: dentists.user_id }).from(dentists).where(eq(dentists.dentist_id, dentistId));
  return d?.user_id ?? 0;
}

const doctor = alias(users, 'du');

// Reminds patients of appointments starting inside the configured lookahead window (once per
// appointment). localtimestamp is the clinic time zone, because the session is set from it.
export async function sendReminders() {
  const due = await db
    .select({
      appointment_id: appointments.appointment_id,
      patient_id: appointments.patient_id,
      schedule_date: schedules.schedule_date,
      start_time: schedules.start_time,
      doctor_name: doctor.name,
    })
    .from(appointments)
    .innerJoin(schedules, eq(schedules.schedule_id, appointments.schedule_id))
    .innerJoin(dentists, eq(dentists.dentist_id, schedules.dentist_id))
    .innerJoin(doctor, eq(doctor.user_id, dentists.user_id))
    .where(
      and(
        inArray(appointments.status, ['Pending', 'Confirmed']),
        isNull(appointments.reminder_sent_at),
        gt(sql`${schedules.schedule_date} + ${schedules.start_time}`, sql`localtimestamp`),
        lte(sql`${schedules.schedule_date} + ${schedules.start_time}`, sql`localtimestamp + make_interval(hours => ${config.reminderLookaheadHours})`),
      ),
    );
  for (const a of due) {
    const [h, m] = a.start_time.split(':').map(Number);
    const time = `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
    await notify(
      a.patient_id,
      `Reminder: your appointment with ${a.doctor_name} is on ${a.schedule_date} at ${time}. Please confirm you will come.`,
      '/my-appointments',
    );
    await db.update(appointments).set({ reminder_sent_at: sql`now()` }).where(eq(appointments.appointment_id, a.appointment_id));
  }
}

// Runs sendReminders now and then every REMINDER_INTERVAL_MINUTES while the server is up.
//
// The interval is held in a live handle on purpose. Shutdown clears it (stopReminderJob), and because
// a live timer keeps the event loop busy, a process that leaves on its own — rather than being told
// to exit — is the evidence that nothing was left running behind it.
let reminderTimer: NodeJS.Timeout | null = null;

export function startReminderJob() {
  const run = () => sendReminders().catch((err) => console.error('Reminder job failed:', err));
  run();
  reminderTimer = setInterval(run, config.reminderIntervalMinutes * 60 * 1000);
}

/** Stops the reminder job. Called once, when the process is shutting down. */
export function stopReminderJob() {
  if (reminderTimer) clearInterval(reminderTimer);
  reminderTimer = null;
}
