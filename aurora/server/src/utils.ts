// Small helper functions used by the route files.
import { config } from './config.ts';

// An error that carries an HTTP status code. The error handler in index.ts sends it to the browser.
export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const httpError = (status: number, message: string) => new HttpError(status, message);

export const isEmail = (s: unknown): s is string => typeof s === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

// "12" -> 12. Anything that is not a positive whole number -> 404 (no such record).
export function toId(value: unknown, what = 'Record') {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 2147483647) throw httpError(404, `${what} not found`);
  return n;
}

// "2026-11-20" -> true (and the date must really exist)
export function isDate(s: unknown): s is string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof s === 'string' ? s : '');
  if (!m) return false;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  const dt = new Date(y, mo - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d;
}

// "9:00", "09:00" or "09:00:00" -> "09:00:00" (or null if invalid)
export function normTime(s: unknown) {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(typeof s === 'string' ? s : '');
  if (!m) return null;
  const h = +m[1];
  const mi = +m[2];
  if (h > 23 || mi > 59) return null;
  return `${String(h).padStart(2, '0')}:${m[2]}:00`;
}

export const toMinutes = (t: string) => {
  const [h, m] = t.split(':');
  return +h * 60 + +m;
};

export const toTime = (min: number) =>
  `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}:00`;

// "09:00:00" -> "9:00 AM", "13:30:00" -> "1:30 PM": the way the clinic says a time out loud. Used by the
// in-app messages and by the email bodies, so the two channels cannot word the same appointment
// differently.
export function toClock(t: string) {
  const [h, m] = t.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// "2099-06-01" -> "Monday, 1 June 2099". A stored date is already a clinic calendar date, so this is
// pure arithmetic on its parts: no zone conversion, and no dependence on the host's locale.
export function longDate(date: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return date;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (month < 1 || month > 12 || day < 1 || day > 31) return date;
  const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
  return `${weekday}, ${day} ${MONTHS[month - 1]} ${year}`;
}

// The clinic's wall clock, not the host machine's. The database session is set to the clinic time
// zone (db/index.ts), so "today" and "is this slot in the past" have to be worked out in that same
// zone here, or a UTC server would shift every appointment by the difference.

// The wall clock in a time zone at an instant, as "YYYY-MM-DDTHH:mm:ss". Two of these compare
// correctly with plain string comparison.
export function wallClock(zone: string, at: Date = new Date()): string {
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
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)!.value;
  return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}:${part('second')}`;
}

// The calendar date in a time zone at an instant, as "YYYY-MM-DD".
export const todayIn = (zone: string, at: Date = new Date()) => wallClock(zone, at).slice(0, 10);

// "Now" in the clinic's zone, and the clinic's date today. The zone is always configuration.
export const clinicNow = (at: Date = new Date()) => wallClock(config.clinicTimezone, at);
export const clinicToday = (at: Date = new Date()) => todayIn(config.clinicTimezone, at);

// Is this date + time still in the future? Both sides are clinic-local wall clock, so the answer
// does not depend on the zone the host machine runs in. "at" is the instant to compare against.
export const isFuture = (date: string, time: string, at: Date = new Date()) =>
  `${date}T${time}` > clinicNow(at);
