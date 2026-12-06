// The iCalendar builder: one appointment's facts in, the text of one calendar object out.
//
// It is a pure function of its arguments — the clinic's time zone is passed in, the instant the
// object is stamped is passed in — so the same appointment always produces the same object, and the
// text can be checked against hand-computed expectations without a server, a database or a clock.
//
// What it deliberately does not write: no VALARM (this provider sends no reminders) and no ATTENDEE
// or ORGANIZER (it sends no invitations). Those are product limitations of the CalDAV binding, not
// omissions to be "fixed" here; the operator-facing statement lives in server/.env.example.
//
// One rule comes from RFC 4791 rather than RFC 5545: a calendar object stored on a CalDAV server must
// not carry a METHOD property (METHOD belongs to scheduling messages, not to stored objects), and
// Baikal rejects an object that has one with 415.
//
// The rules it keeps, all of them RFC 5545:
//   * lines end with CRLF,
//   * a line is folded at 75 octets, never through the middle of a character or an escape pair,
//   * TEXT values escape backslash, semicolon and comma, and write a line break as "\n",
//   * times are UTC with an explicit Z, derived from the clinic's wall clock in the configured zone,
//   * the UID is derived from the appointment, so a retry cannot create a second object.
import type { AppointmentFacts } from './provider.ts';

export const ICS_PRODID = '-//Aurora//Aurora clinic calendar//EN';

const CRLF = '\r\n';
/** RFC 5545: a content line is at most 75 octets, excluding the line break. */
const MAX_LINE_OCTETS = 75;
/** The domain part of the UID. It only has to be stable and unique; nothing resolves it. */
const UID_DOMAIN = 'aurora.local';

/**
 * The calendar object's identity for an appointment. Derived from the appointment id alone, so the
 * same appointment always maps to the same object and a retry finds what it already wrote.
 */
export function eventUid(appointmentId: number): string {
  return `aurora-appointment-${appointmentId}@${UID_DOMAIN}`;
}

/** An iCalendar TEXT value: backslash, semicolon and comma escaped, line breaks written as "\n". */
export function escapeText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

/** "9:00", "09:00" or "09:00:00" as "HH:MM:SS". Anything already stored is one of those three. */
function clockTime(time: string): string {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(time.trim());
  if (!match) throw new Error(`"${time}" is not a clinic time`);
  return `${match[1].padStart(2, '0')}:${match[2]}:${match[3] ?? '00'}`;
}

/** The wall clock in a zone at an instant, as "YYYY-MM-DDTHH:mm:ss" (read in that zone, not the host's). */
function wallClockIn(zone: string, at: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}:${part('second')}`;
}

/** How far ahead of UTC a zone is at an instant, in milliseconds. */
function zoneOffsetMs(zone: string, at: Date): number {
  return Date.parse(`${wallClockIn(zone, at)}Z`) - at.getTime();
}

/**
 * The instant a clinic wall clock names. The wall clock is read as if it were UTC and then corrected
 * by the zone's offset, twice, so a value on the far side of a daylight-saving changeover still
 * resolves — and so nothing depends on the zone this process happens to run in.
 */
export function instantOfClinicTime(date: string, time: string, clinicTimezone: string): Date {
  const asUtc = Date.parse(`${date}T${clockTime(time)}Z`);
  if (Number.isNaN(asUtc)) throw new Error(`"${date}T${time}" is not a clinic date and time`);

  const corrected = asUtc - zoneOffsetMs(clinicTimezone, new Date(asUtc));
  return new Date(asUtc - zoneOffsetMs(clinicTimezone, new Date(corrected)));
}

/** A Date as an iCalendar UTC value: "20261207T010000Z". */
function utcStamp(at: Date): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  return (
    `${pad(at.getUTCFullYear(), 4)}${pad(at.getUTCMonth() + 1)}${pad(at.getUTCDate())}` +
    `T${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}${pad(at.getUTCSeconds())}Z`
  );
}

/**
 * Splits a line into the units a fold may not break: a backslash and the character it escapes are
 * one unit, and so is a character that takes more than one octet.
 */
function foldUnits(line: string): string[] {
  const units: string[] = [];
  for (const character of line) {
    const previous = units.length - 1;
    if (previous >= 0 && units[previous] === '\\') units[previous] += character;
    else units.push(character);
  }
  return units;
}

/** Folds one content line at 75 octets, continuing on a line that begins with a single space. */
export function foldLine(line: string): string {
  const encoder = new TextEncoder();
  const chunks: string[] = [];
  let chunk = '';
  let size = 0;
  // The first line may use all 75 octets; every continuation starts with a space, which counts.
  let limit = MAX_LINE_OCTETS;

  for (const unit of foldUnits(line)) {
    const unitSize = encoder.encode(unit).length;
    if (size + unitSize > limit && chunk !== '') {
      chunks.push(chunk);
      chunk = '';
      size = 0;
      limit = MAX_LINE_OCTETS - 1;
    }
    chunk += unit;
    size += unitSize;
  }
  chunks.push(chunk);
  return chunks.join(`${CRLF} `);
}

/** The four appointment facts the description carries, in the order the clinic reads them. */
function description(appointment: AppointmentFacts): string {
  return [
    `Appointment #${appointment.appointmentId}`,
    `Patient: ${appointment.patientName}${appointment.patientPhone ? ` (${appointment.patientPhone})` : ''}`,
    `Dentist: ${appointment.doctorName}`,
    `Service: ${appointment.serviceName}`,
  ].join('\n');
}

export interface BuildEventOptions {
  /** The zone the stored date and times are wall-clock values in. The payload itself is UTC. */
  readonly clinicTimezone: string;
  /** What DTSTAMP says. Injected so the text stays a pure function of its arguments. */
  readonly now?: Date;
}

/**
 * The iCalendar object for one appointment: a single VEVENT in a single VCALENDAR, in UTC, with a
 * UID derived from the appointment and no reminder and no attendee.
 */
export function buildEvent(appointment: AppointmentFacts, options: BuildEventOptions): string {
  const start = instantOfClinicTime(appointment.date, appointment.startTime, options.clinicTimezone);
  const end = instantOfClinicTime(appointment.date, appointment.endTime, options.clinicTimezone);

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${ICS_PRODID}`,
    'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT',
    `UID:${eventUid(appointment.appointmentId)}`,
    `DTSTAMP:${utcStamp(options.now ?? new Date())}`,
    `DTSTART:${utcStamp(start)}`,
    `DTEND:${utcStamp(end)}`,
    `SUMMARY:${escapeText(`${appointment.serviceName} - ${appointment.patientName}`)}`,
    `DESCRIPTION:${escapeText(description(appointment))}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ];

  return lines.map(foldLine).join(CRLF) + CRLF;
}
