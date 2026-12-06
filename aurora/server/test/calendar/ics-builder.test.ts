// S2 (ICS builder): a pure appointment -> iCalendar text function.
//
// Every expected string here is written out by hand — the UTC instants are worked out from the
// clinic's wall clock and its zone, the folds are counted in octets — so a change in the builder
// cannot quietly become the new expectation. Nothing here touches the network or the database.
//
// The host zone is deliberately somewhere the clinic is not: the payload must be derived from the
// configured clinic zone alone, never from the machine the process happens to run on.
process.env.TZ = 'Pacific/Kiritimati';

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEvent, eventUid } from '../../src/integrations/calendar/ics.ts';
import type { AppointmentFacts } from '../../src/integrations/calendar/provider.ts';

const CRLF = '\r\n';

// The appointment the expectations below were written for: 09:00-09:30 on 1 June 2099, clinic time.
const APPOINTMENT: AppointmentFacts = {
  appointmentId: 42,
  date: '2099-06-01',
  startTime: '09:00:00',
  endTime: '09:30:00',
  patientName: 'Pia Patient',
  patientPhone: '+63 917 000 0000',
  doctorName: 'Dr. Dela Cruz',
  serviceName: 'Teeth Cleaning',
};

// The instant the object was stamped. Injected, so the text is a function of its arguments only.
const NOW = new Date('2026-12-07T01:00:00Z');

function build(overrides: Partial<AppointmentFacts> = {}, clinicTimezone = 'Asia/Manila'): string {
  return buildEvent({ ...APPOINTMENT, ...overrides }, { clinicTimezone, now: NOW });
}

/** The physical lines, without the trailing CRLF. Throws if the text does not end in CRLF. */
function physicalLines(text: string): string[] {
  assert.ok(
    text.endsWith(CRLF),
    `a calendar object ends with a CRLF, but this text ends with ${JSON.stringify(text.slice(-4))}`,
  );
  return text.slice(0, -CRLF.length).split(CRLF);
}

/** RFC 5545 unfolding: a CRLF followed by one space is not a line break. */
function unfold(text: string): string {
  return text.replace(/\r\n[ \t]/g, '');
}

/** The value of a property, ignoring anything after a parameter list ("NAME;X=Y:value"). */
function property(text: string, name: string): string {
  const line = unfold(text)
    .split(CRLF)
    .find((candidate) => candidate.startsWith(`${name}:`) || candidate.startsWith(`${name};`));
  assert.ok(line, `the object has no ${name} line:\n${text}`);
  return line.slice(line.indexOf(':') + 1);
}

function octets(text: string): number {
  return new TextEncoder().encode(text).length;
}

// The whole document, hand-written for the appointment above in Asia/Manila (UTC+8), so 09:00 local
// is 01:00Z. The DESCRIPTION is 117 octets, so it folds after "Denti": 75 octets on the first line,
// then a space plus the remaining 41. No METHOD: a stored calendar object must not carry one.
const EXPECTED = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Aurora//Aurora clinic calendar//EN',
  'CALSCALE:GREGORIAN',
  'BEGIN:VEVENT',
  'UID:aurora-appointment-42@aurora.local',
  'DTSTAMP:20261207T010000Z',
  'DTSTART:20990601T010000Z',
  'DTEND:20990601T013000Z',
  'SUMMARY:Teeth Cleaning - Pia Patient',
  'DESCRIPTION:Appointment #42\\nPatient: Pia Patient (+63 917 000 0000)\\nDenti',
  ' st: Dr. Dela Cruz\\nService: Teeth Cleaning',
  'END:VEVENT',
  'END:VCALENDAR',
].join(CRLF) + CRLF;

test('an appointment becomes the complete calendar object, CRLF and all', () => {
  assert.equal(build(), EXPECTED);
});

test('every line ends with CRLF and no bare CR or LF appears anywhere', () => {
  const text = build();
  const withoutCrLf = text.replace(/\r\n/g, '');

  assert.ok(!/[\r\n]/.test(withoutCrLf), 'a CR or LF that is not part of a CRLF would break the object');
});

test('the times are UTC with an explicit Z, worked out from the clinic zone and nothing else', () => {
  assert.equal(property(build(), 'DTSTART'), '20990601T010000Z');
  assert.equal(property(build(), 'DTEND'), '20990601T013000Z');

  // Tokyo is UTC+9 all year, so the same wall clock is one hour earlier than in Manila.
  const tokyo = build({}, 'Asia/Tokyo');
  assert.equal(property(tokyo, 'DTSTART'), '20990601T000000Z');
  assert.equal(property(tokyo, 'DTEND'), '20990601T003000Z');

  // Lisbon is on summer time in June (UTC+1): 09:00 local is 08:00Z.
  const lisbon = build({}, 'Europe/Lisbon');
  assert.equal(property(lisbon, 'DTSTART'), '20990601T080000Z');

  // Kiritimati is UTC+14, so 09:00 on the 1st is 19:00Z on the previous day.
  const kiritimati = build({}, 'Pacific/Kiritimati');
  assert.equal(property(kiritimati, 'DTSTART'), '20990531T190000Z');

  // A payload never carries a TZID: it is UTC or it is wrong about the clinic's morning.
  assert.ok(!/TZID/.test(build()), 'a UTC payload must not name a time zone');
});

test('the UID is derived from the appointment, so the same appointment always has the same object', () => {
  assert.equal(eventUid(42), 'aurora-appointment-42@aurora.local');
  assert.notEqual(eventUid(42), eventUid(43));

  // Two builds of the same appointment — a retry, a second command — agree completely.
  assert.equal(build(), build());
  assert.equal(property(build(), 'UID'), 'aurora-appointment-42@aurora.local');

  // And a different appointment is a different object.
  const other = EXPECTED.replace('aurora-appointment-42', 'aurora-appointment-43').replace('#42', '#43');
  assert.equal(build({ appointmentId: 43 }), other);
});

test('hostile patient, dentist and service text is escaped, not carried through', () => {
  const text = build({
    patientName: 'Ana; Belle, "Jr" \\ Smith',
    doctorName: 'Dr. O;Neil',
    serviceName: 'Cleaning, scaling',
  });

  // SUMMARY is service - patient: comma, semicolon and backslash escaped; quotes are literal.
  assert.equal(property(text, 'SUMMARY'), 'Cleaning\\, scaling - Ana\\; Belle\\, "Jr" \\\\ Smith');

  // The description repeats the same escaping on every line that carries that text.
  const description = property(text, 'DESCRIPTION');
  assert.match(description, /Patient: Ana\\; Belle\\, "Jr" \\\\ Smith/);
  assert.match(description, /Dentist: Dr\. O\\;Neil/);
  assert.match(description, /Service: Cleaning\\, scaling/);
});

test('a newline in a patient name becomes an escaped line break, never a real one', () => {
  const text = build({ patientName: 'Ana\nBelle', patientPhone: null });
  const summaryLines = physicalLines(text).filter((line) => line.startsWith('SUMMARY'));

  assert.equal(property(text, 'SUMMARY'), 'Teeth Cleaning - Ana\\nBelle');
  // One physical line: the line break did not split the object.
  assert.equal(summaryLines.length, 1);
  assert.equal(
    property(text, 'DESCRIPTION'),
    'Appointment #42\\nPatient: Ana\\nBelle\\nDentist: Dr. Dela Cruz\\nService: Teeth Cleaning',
  );
});

test('non-ASCII text is written as UTF-8, not escaped into nothing', () => {
  const text = build({ patientName: 'Zoë Müller', doctorName: 'Dra. Ñuñez', serviceName: 'Limpieza dental' });

  assert.equal(property(text, 'SUMMARY'), 'Limpieza dental - Zoë Müller');
  assert.match(property(text, 'DESCRIPTION'), /Dentist: Dra\. Ñuñez/);
});

test('no reminders and no invitations: the object has no VALARM and no ATTENDEE', () => {
  const text = build();

  assert.ok(!/BEGIN:VALARM/.test(text), 'this provider offers no reminders, so no VALARM is written');
  assert.ok(!/ATTENDEE/.test(text), 'this provider offers no invitations, so no ATTENDEE is written');
  assert.ok(!/ORGANIZER/.test(text), 'no invitations means no organizer either');
});

test('a long value folds at 75 octets and unfolds back to exactly what it was', () => {
  const patientName = 'P'.repeat(80);
  const text = build({ patientName });
  const lines = physicalLines(text);

  for (const line of lines) {
    assert.ok(octets(line) <= 75, `a line is ${octets(line)} octets, over the 75 limit: ${JSON.stringify(line)}`);
    // A continuation line carries exactly one leading space; a content line never starts with one.
    assert.ok(!line.startsWith('  '), `a fold inserts exactly one space: ${JSON.stringify(line)}`);
  }

  // Unfolding gives back the logical line, character for character.
  assert.equal(property(text, 'SUMMARY'), `Teeth Cleaning - ${patientName}`);
  assert.ok(lines.length > EXPECTED.split(CRLF).length, 'the long name made the object taller');
});

test('folding never splits a multi-byte character in half', () => {
  // Four-byte characters running across a fold boundary: a folder counting UTF-16 units instead of
  // octets would leave half a character at the end of a line.
  const patientName = '🦷'.repeat(40);
  const text = build({ patientName });
  const lines = physicalLines(text);

  for (const line of lines) {
    assert.ok(octets(line) <= 75, `a line is ${octets(line)} octets: ${JSON.stringify(line)}`);
    // A fold that cut a character in half would leave a lone surrogate at the end of a line.
    assert.ok(!/[\uD800-\uDBFF]$/.test(line), `a fold cut a surrogate pair in half: ${JSON.stringify(line)}`);
  }

  // Unfolding restores every character.
  assert.equal(property(text, 'SUMMARY'), `Teeth Cleaning - ${patientName}`);
});

test('folding never splits an escaped sequence in half', () => {
  // 68 octets of summary, then " - Ana" brings it to 74, so the escaped ";" of "Ana; Belle" is the
  // first thing that would not fit: the fold has to land before the backslash, not inside the pair.
  const text = build({ serviceName: 'X'.repeat(60), patientName: 'Ana; Belle' });
  const summaryLines = physicalLines(text).filter((line) => line.startsWith('SUMMARY') || line.startsWith(' '));
  const firstSummaryLine = summaryLines[0];

  assert.equal(firstSummaryLine, `SUMMARY:${'X'.repeat(60)} - Ana`);
  assert.equal(octets(firstSummaryLine), 74);
  assert.equal(summaryLines[1], ' \\; Belle');
  assert.equal(property(text, 'SUMMARY'), `${'X'.repeat(60)} - Ana\\; Belle`);
});
