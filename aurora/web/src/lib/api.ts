// Shared helpers used by every page.
import type { Auth, Role } from './types';

const API = '/api';

// ---------- login info (saved in the browser) ----------
export function getAuth(): Auth | null {
  try {
    return JSON.parse(localStorage.getItem('dental_auth') ?? 'null');
  } catch {
    return null;
  }
}
export function setAuth(auth: Auth) {
  localStorage.setItem('dental_auth', JSON.stringify(auth));
}
export function logout() {
  try {
    localStorage.removeItem('dental_auth');
  } catch {}
  location.href = '/';
}

// ---------- talking to the API ----------
// An error from the API, with the HTTP status (TanStack Query uses it to decide on retries).
export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// api<Dentist[]>('GET', '/dentists')   api('POST', '/appointments', { ... })
export async function api<T = unknown>(method: string, url: string, body?: unknown): Promise<T> {
  const auth = getAuth();
  const res = await fetch(API + url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: 'Bearer ' + auth.token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}

  if (res.status === 401 && auth && !url.startsWith('/auth/login')) {
    logout(); // token expired
    throw new ApiError(401, 'Your session expired. Please log in again.');
  }
  if (!res.ok) throw new ApiError(res.status, (data && data.error) || 'Request failed');
  return data as T;
}

// ---------- menu for each role ----------
export const HOME: Record<Role, string> = {
  patient: '/book',
  dentist: '/queue',
  admin: '/admin-appointments',
  receptionist: '/queue',
  assistant: '/queue',
};
export const MENUS: Record<Role, [string, string][]> = {
  patient: [
    ['/book', 'Book Appointment'],
    ['/my-appointments', 'My Appointments'],
    ['/record', 'My Records'],
    ['/dentists', 'Dentists & Services'],
  ],
  dentist: [
    ['/queue', "Today's Queue"],
    ['/dentist-schedule', 'My Schedule'],
    ['/dentist-appointments', 'My Appointments'],
    ['/inventory', 'Inventory'],
  ],
  receptionist: [
    ['/queue', "Today's Queue"],
    ['/admin-appointments', 'Appointments'],
    ['/book', 'Book for Patient'],
    ['/records', 'Patients'],
  ],
  assistant: [
    ['/queue', "Today's Queue"],
    ['/records', 'Patient Records'],
    ['/inventory', 'Inventory'],
  ],
  admin: [
    ['/admin-appointments', 'Appointments'],
    ['/queue', "Today's Queue"],
    ['/book', 'Book for Patient'],
    ['/records', 'Patient Records'],
    ['/admin-dentists', 'Dentists'],
    ['/admin-services', 'Services'],
    ['/users', 'Users'],
    ['/inventory', 'Inventory'],
    ['/reports', 'Reports'],
    ['/admin-testing', 'Test console'],
  ],
};

// "Checked In" -> "CheckedIn", for CSS class names
export const cls = (s: string) => s.replace(/\s+/g, '');

// ---------- small helpers ----------
// "2026-11-20" -> "Fri, Nov 20, 2026"
export function fmtDate(ymd: string) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

// "14:00:00" -> "2:00 PM"
export function fmtTime(t: string) {
  const [h, m] = t.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

// a timestamp from the API ("2026-12-06T01:12:00Z") -> "Dec 6, 2026" in local time
export const fmtStamp = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

export const fmtRange = (start: string, end: string) => `${fmtTime(start)} - ${fmtTime(end)}`;
export const peso = (n: number | string) => '₱' + Number(n).toLocaleString('en-PH', { minimumFractionDigits: 2 });

// today (or today + n days) as "YYYY-MM-DD" in the user's local time
export function dateStr(plusDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + plusDays);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
