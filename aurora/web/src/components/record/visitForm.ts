// The visit form's values and the server's rules for them, shared by the two forms that write a visit:
// the wizard that records a new one (VisitWizard.tsx) and the correction form for an old one (Visits.tsx).
// Everything here mirrors server/src/routes/records.ts: the same field limits and the same sentences, so a
// user never sees two wordings for the same rule.
import type { TreatmentRecord } from '../../lib/types';
import { dateStr } from '../../lib/api';

// the text parts of a visit, in the order they happen
export const VISIT_TEXTS = [
  ['chief_complaint', 'Chief complaint'],
  ['findings', 'Examination findings'],
  ['diagnosis', 'Diagnosis'],
  ['treatment', 'Procedure performed'],
  ['materials_used', 'Materials used'],
  ['post_op_notes', 'Post-treatment observations'],
  ['aftercare', 'Aftercare instructions'],
  ['notes', 'Clinical notes'],
] as const;
export type VisitTextKey = (typeof VISIT_TEXTS)[number][0];

export type VisitValues = Record<VisitTextKey, string> & {
  appointment_id: string;
  visit_date: string;
  teeth: string;
  consent_given: boolean;
  follow_up_date: string;
};

// An empty visit, dated today: what the wizard opens with and what it resets to after a save.
export const blankVisit = (): VisitValues => ({
  appointment_id: '',
  visit_date: dateStr(),
  teeth: '',
  consent_given: false,
  follow_up_date: '',
  ...(Object.fromEntries(VISIT_TEXTS.map(([k]) => [k, ''])) as Record<VisitTextKey, string>),
});

// The stored visit, as the correction form edits it.
export const visitValuesFrom = (t?: TreatmentRecord): VisitValues => ({
  ...blankVisit(),
  appointment_id: t?.appointment_id ? String(t.appointment_id) : '',
  visit_date: t?.visit_date ?? dateStr(),
  teeth: t?.teeth ?? '',
  consent_given: t?.consent_given ?? false,
  follow_up_date: t?.follow_up_date ?? '',
  ...(Object.fromEntries(VISIT_TEXTS.map(([k]) => [k, t?.[k] ?? ''])) as Record<VisitTextKey, string>),
});

// The server's own field names and lengths (clean() in server/src/routes/records.ts). The names are the
// server's, not the labels on screen, because its message quotes them.
export const VISIT_LIMITS = {
  teeth: { label: 'Teeth', max: 100 },
  chief_complaint: { label: 'Chief complaint', max: 2000 },
  findings: { label: 'Findings', max: 5000 },
  diagnosis: { label: 'Diagnosis', max: 2000 },
  treatment: { label: 'Procedure', max: 2000 },
  materials_used: { label: 'Materials used', max: 2000 },
  post_op_notes: { label: 'Post-treatment observations', max: 2000 },
  aftercare: { label: 'Aftercare instructions', max: 2000 },
  notes: { label: 'Notes', max: 5000 },
} as const satisfies Record<string, { label: string; max: number }>;

// The server's sentences, written once. The browser refuses before the request, in the same words the
// API would answer with.
export const VISIT_ERROR = {
  dateFormat: 'Visit date must look like 2026-11-20',
  future: 'Visit date cannot be in the future',
  diagnosis: 'Diagnosis is required',
  consent: 'Confirm that the patient gave consent before recording a procedure',
  followUp: 'The follow-up date must be a real date after the visit',
  quantity: 'Material quantities must be whole numbers above 0',
};

// "2026-11-20" -> true, and the date must really exist (the same check the server runs).
export function isRealDate(s: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  const at = new Date(y, mo - 1, d);
  return at.getFullYear() === y && at.getMonth() === mo - 1 && at.getDate() === d;
}

// The first field, of those given, that is longer than the server accepts.
export function lengthError(values: VisitValues, keys: (keyof typeof VISIT_LIMITS)[]): string | null {
  for (const key of keys) {
    const { label, max } = VISIT_LIMITS[key];
    if (values[key].trim().length > max) return `${label} must be at most ${max} characters`;
  }
  return null;
}

// The day after a date, as "YYYY-MM-DD": the earliest follow-up the server accepts.
export function dayAfter(date: string) {
  if (!isRealDate(date)) return undefined;
  const [y, m, d] = date.split('-').map(Number);
  const at = new Date(y, m - 1, d + 1);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}`;
}
