// Google Calendar integration. Optional: if the env vars are not set, every function here quietly does nothing.
import path from 'node:path';
import { google } from 'googleapis';
import { config } from './config.ts';

export const calendarEnabled = config.integrations.googleCalendar === 'enabled';

export type CalendarAppointment = {
  appointmentId: number;
  date: string; // "2026-12-20"
  startTime: string; // "09:00:00"
  endTime: string; // "09:30:00"
  patientName: string;
  patientPhone: string | null;
  doctorName: string;
  serviceName: string;
};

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

// Returns the Google event ID, or null if Calendar is off or the call failed.
// It never throws: a Calendar problem must not break a booking.
export async function createCalendarEvent(appt: CalendarAppointment): Promise<string | null> {
  if (!calendarEnabled) return null;
  try {
    const res = await getCalendar().events.insert({
      calendarId: config.googleCalendarId,
      requestBody: {
        summary: `${appt.serviceName} - ${appt.patientName}`,
        description: [
          `Appointment #${appt.appointmentId}`,
          `Patient: ${appt.patientName}${appt.patientPhone ? ` (${appt.patientPhone})` : ''}`,
          `Dentist: ${appt.doctorName}`,
          `Service: ${appt.serviceName}`,
        ].join('\n'),
        start: { dateTime: `${appt.date}T${appt.startTime}`, timeZone: config.clinicTimezone },
        end: { dateTime: `${appt.date}T${appt.endTime}`, timeZone: config.clinicTimezone },
      },
    });
    return res.data.id ?? null;
  } catch (err) {
    console.error('Google Calendar: could not create event:', err);
    return null;
  }
}

// Removes the event. Also never throws.
export async function deleteCalendarEvent(eventId: string): Promise<void> {
  if (!calendarEnabled) return;
  try {
    await getCalendar().events.delete({ calendarId: config.googleCalendarId, eventId });
  } catch (err) {
    console.error('Google Calendar: could not delete event:', err);
  }
}