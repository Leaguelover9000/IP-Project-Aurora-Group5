// Google Calendar integration. Optional: if the env vars are not set, every function here quietly does nothing.
import path from 'node:path';
import { google } from 'googleapis';
import { config } from './config.ts';
import type { AppointmentFacts } from './integrations/calendar/provider.ts';

export const calendarEnabled = config.integrations.googleCalendar === 'enabled';

// The one appointment shape a calendar is handed. The seam's AppointmentFacts is that shape.
export type CalendarAppointment = AppointmentFacts;

// Created lazily so the server still starts if the key file is missing.
let calendarClient: ReturnType<typeof google.calendar> | null = null;
function getCalendar() {
  if (!calendarClient) {
    const auth = new google.auth.GoogleAuth({
      keyFile: path.resolve(process.cwd(), config.googleCredentialsFile),
      scopes: ['https://www.googleapis.com/auth/calendar.events'],
    });
    calendarClient = google.calendar({ version: 'v3', auth });
  }
  return calendarClient;
}

// The body sent to Google for one appointment. Pure, so the payload can be checked without a
// network: same summary, same four description lines, same clinic timezone as before this seam.
export function eventPayload(appt: CalendarAppointment) {
  return {
    summary: `${appt.serviceName} - ${appt.patientName}`,
    description: [
      `Appointment #${appt.appointmentId}`,
      `Patient: ${appt.patientName}${appt.patientPhone ? ` (${appt.patientPhone})` : ''}`,
      `Dentist: ${appt.doctorName}`,
      `Service: ${appt.serviceName}`,
    ].join('\n'),
    start: { dateTime: `${appt.date}T${appt.startTime}`, timeZone: config.clinicTimezone },
    end: { dateTime: `${appt.date}T${appt.endTime}`, timeZone: config.clinicTimezone },
  };
}

// The two provider calls, without the swallowing. The calendar seam uses these, because a failed
// attempt has to be recorded with its reason; the wrappers below keep the old never-throws contract
// for anything that still calls them.
export async function insertCalendarEvent(appt: CalendarAppointment): Promise<string> {
  const res = await getCalendar().events.insert({
    calendarId: config.googleCalendarId,
    requestBody: eventPayload(appt),
  });
  const eventId = res.data.id;
  if (!eventId) throw new Error('Google Calendar created an event without returning an id');
  return eventId;
}

export async function removeCalendarEvent(eventId: string): Promise<void> {
  await getCalendar().events.delete({ calendarId: config.googleCalendarId, eventId });
}

// Returns the Google event ID, or null if Calendar is off or the call failed.
// It never throws: a Calendar problem must not break a booking.
export async function createCalendarEvent(appt: CalendarAppointment): Promise<string | null> {
  if (!calendarEnabled) return null;
  try {
    return await insertCalendarEvent(appt);
  } catch (err) {
    console.error('Google Calendar: could not create event:', err);
    return null;
  }
}

// Removes the event. Also never throws.
export async function deleteCalendarEvent(eventId: string): Promise<void> {
  if (!calendarEnabled) return;
  try {
    await removeCalendarEvent(eventId);
  } catch (err) {
    console.error('Google Calendar: could not delete event:', err);
  }
}
