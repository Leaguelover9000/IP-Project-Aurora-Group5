// The email body builder: appointment facts in, one subject plus a plain-text part and an HTML part
// out. Both parts are rendered from the same plan, so they cannot disagree.
//
// The facts are deliberately narrow. There is nowhere in this shape to put a diagnosis, a finding, a
// treatment, a plan, a note or aftercare text, and the builder renders the fact list it knows about
// rather than whatever object it was handed — which is what keeps clinical content out of an inbox
// other people may read.
import { config } from '../../config.ts';
import { longDate, toClock } from '../../utils.ts';
import type { EmailableKind } from './allowlist.ts';

/** The clinic, as a patient reads it in an email. */
export const CLINIC_NAME = 'Aurora Dental Clinic';

/** One appointment, as an email may describe it. Nothing clinical, by construction. */
export interface EmailFacts {
  appointmentId: number;
  doctorName: string;
  serviceName: string;
  /** Clinic wall-clock date, "2099-06-01". */
  date: string;
  /** Clinic wall-clock time, "09:00:00". */
  startTime: string;
}

export interface EmailBody {
  subject: string;
  text: string;
  html: string;
}

interface Fact {
  label: string;
  value: string;
}

/** Everything an email says, before it is turned into two parts. */
interface EmailPlan {
  subject: string;
  opening: string[];
  facts: Fact[];
  link: { label: string; href: string };
}

/** Where a patient goes to see this appointment: the app itself, at the configured public origin. */
export function appointmentLink(): string {
  const path = '/my-appointments';
  return config.publicOrigin ? `${config.publicOrigin.replace(/\/+$/, '')}${path}` : path;
}

// The facts every kind of email carries: dentist, service, date, time, and who is writing.
function appointmentFacts(facts: EmailFacts): Fact[] {
  return [
    { label: 'Clinic', value: CLINIC_NAME },
    { label: 'Dentist', value: facts.doctorName },
    { label: 'Service', value: facts.serviceName },
    { label: 'Date', value: longDate(facts.date) },
    { label: 'Time', value: toClock(facts.startTime) },
  ];
}

const whenText = (facts: EmailFacts) => `${longDate(facts.date)} at ${toClock(facts.startTime)}`;

function plan(kind: EmailableKind, facts: EmailFacts): EmailPlan {
  const shared = { facts: appointmentFacts(facts), link: { label: 'View your appointments', href: appointmentLink() } };
  switch (kind) {
    case 'booking-confirmation':
      return {
        subject: `Appointment confirmed: ${whenText(facts)}`,
        opening: ['Your appointment is booked. Please arrive a few minutes early.'],
        ...shared,
      };
    case 'reminder':
      return {
        subject: `Reminder: your appointment on ${whenText(facts)}`,
        opening: ['This is a reminder of your appointment, which is coming up.'],
        ...shared,
      };
    case 'cancellation':
      return {
        subject: `Appointment cancelled: ${whenText(facts)}`,
        opening: ['Your appointment has been cancelled, so there is no need to come in.'],
        ...shared,
      };
  }
}

function asText(email: EmailPlan): string {
  return [
    ...email.opening,
    '',
    ...email.facts.map((fact) => `${fact.label}: ${fact.value}`),
    '',
    `${email.link.label}: ${email.link.href}`,
    '',
    CLINIC_NAME,
  ].join('\n');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function asHtml(email: EmailPlan): string {
  const rows = email.facts
    .map(
      (fact) =>
        `<tr><th align="left" style="padding:2px 12px 2px 0">${escapeHtml(fact.label)}</th>` +
        `<td style="padding:2px 0">${escapeHtml(fact.value)}</td></tr>`,
    )
    .join('');
  const paragraphs = email.opening.map((line) => `<p>${escapeHtml(line)}</p>`).join('');
  return [
    '<!doctype html>',
    '<html><body style="font-family:system-ui,sans-serif;color:#242424">',
    `<h2 style="color:#0f6b5c">${escapeHtml(CLINIC_NAME)}</h2>`,
    paragraphs,
    `<table>${rows}</table>`,
    `<p><a href="${escapeHtml(email.link.href)}">${escapeHtml(email.link.label)}</a></p>`,
    `<p style="color:#666">${escapeHtml(CLINIC_NAME)}</p>`,
    '</body></html>',
  ].join('\n');
}

/** Both parts of one email, from one fact set. */
export function buildEmail(kind: EmailableKind, facts: EmailFacts): EmailBody {
  const email = plan(kind, facts);
  return { subject: email.subject, text: asText(email), html: asHtml(email) };
}
