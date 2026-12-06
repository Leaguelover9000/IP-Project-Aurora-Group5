// In-app notifications (the bell in the menu), the email channel that hangs off them, and the
// appointment reminder job.
//
// notify() is the chokepoint for a user-facing event: the caller states which kind of event it is
// raising, the in-app row is written for every kind exactly as it always was, and email is attempted
// only for the kinds on the allowlist (integrations/email/allowlist.ts). That is what keeps the in-app
// view and the emailed view of an event from drifting apart, and it is why there is no second
// notification system for email.
import { and, eq, gt, inArray, isNull, lte, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { config } from './config.ts';
import { db } from './db/index.ts';
import { appointments, dentists, notifications, schedules, users, type Role } from './db/schema.ts';
import { isEmailable } from './integrations/email/allowlist.ts';
import type { EmailFacts } from './integrations/email/bodies.ts';
import { email } from './integrations/email/seam.ts';
import { toClock } from './utils.ts';

// Every event that can reach a user. The allowlist says which of them may also reach an inbox; a new
// kind added here has to be decided on there, because that table is exhaustive by construction.
export const NOTIFICATION_KINDS = [
  'booking-confirmation', // a patient's own booking, emailed
  'booking-notice', // staff-facing "new booking" for the dentist, in the app only
  'reminder', // the 24-hour reminder, emailed
  'cancellation', // a patient's own cancellation, emailed
  'check-in', // a patient arrived, in the app only
  'treatment-plan-proposed', // clinical, in the app only
  'treatment-plan-decided', // clinical, in the app only
  'follow-up', // clinical, in the app only
  'low-stock', // inventory, in the app only
] as const;

export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export interface NotifyOptions {
  /** Which event this is. Required: a caller cannot raise an event of no kind. */
  kind: NotificationKind;
  /**
   * The appointment facts an email may state, for a kind on the allowlist. Narrow on purpose — there
   * is nowhere here to put clinical text.
   */
  email?: EmailFacts;
}

// notify(5, 'Hello', '/record', { kind: 'follow-up' })  or  notify([5, 6], ...)
export async function notify(
  userIds: number | number[],
  message: string,
  link: string | null = null,
  event: NotifyOptions,
) {
  const ids = [...new Set(Array.isArray(userIds) ? userIds : [userIds])].filter(Boolean);
  if (ids.length === 0) return;
  await db.insert(notifications).values(ids.map((user_id) => ({ user_id, message: message.slice(0, 255), link })));

  // A second channel on this same event, never a separate one. The seam never throws, so a booking
  // that has already committed cannot be undone by an email provider.
  if (event.email && isEmailable(event.kind)) {
    await email.deliver({ kind: event.kind, facts: event.email, recipientIds: ids });
  }
}

// Sends to every active account with one of these roles (e.g. all receptionists).
export async function notifyRole(
  roles: Role[],
  message: string,
  link: string | null = null,
  event: NotifyOptions,
) {
  const rows = await db
    .select({ user_id: users.user_id })
    .from(users)
    .where(and(inArray(users.role, roles), eq(users.active, true)));
  await notify(
    rows.map((r) => r.user_id),
    message,
    link,
    event,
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
    const time = toClock(a.start_time);
    await notify(
      a.patient_id,
      `Reminder: your appointment with ${a.doctor_name} is on ${a.schedule_date} at ${time}. Please confirm you will come.`,
      '/my-appointments',
      // No email facts yet: the reminder is emailed once the due row is claimed atomically, so a
      // duplicate cannot become something the patient sees. 'reminder' is already on the allowlist,
      // so attaching them is the only change that path needs.
      { kind: 'reminder' },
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
