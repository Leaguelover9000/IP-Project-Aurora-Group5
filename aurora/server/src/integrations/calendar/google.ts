// The Google Calendar adapter: today's two operations, presented through the command seam.
//
// It is a wrapper, not a rewrite. The calls, the payload and the credential handling all still live
// in ../calendar.ts; this file only decides what Google's identity is and where it is kept, so the
// rest of the app can speak commands instead of Google's events API.
import { eq } from 'drizzle-orm';
import { insertCalendarEvent, removeCalendarEvent } from '../../calendar.ts';
import { db } from '../../db/index.ts';
import { appointments } from '../../db/schema.ts';
import type { CalendarProvider } from './provider.ts';

/** The name this Calendar Binding is recorded under in Provider State. */
export const GOOGLE_PROVIDER = 'google';

export function googleCalendarProvider(): CalendarProvider {
  return {
    name: GOOGLE_PROVIDER,
    create: (appointment) => insertCalendarEvent(appointment),
    remove: (identity) => removeCalendarEvent(identity),
    // appointments.google_event_id is the Google adapter's source of truth: bookings made before
    // Provider State existed only have this column, and it is kept in step with the new row.
    appointmentIdentity: {
      async read(appointmentId) {
        const [row] = await db
          .select({ google_event_id: appointments.google_event_id })
          .from(appointments)
          .where(eq(appointments.appointment_id, appointmentId));
        return row?.google_event_id ?? null;
      },
      async write(appointmentId, identity) {
        await db.update(appointments).set({ google_event_id: identity }).where(eq(appointments.appointment_id, appointmentId));
      },
    },
  };
}
