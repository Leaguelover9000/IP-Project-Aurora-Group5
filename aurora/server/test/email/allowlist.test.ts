// Seam S4 (email delivery and allowlist), policy half: which event kinds are allowed to email, and what
// an email body is allowed to say. Nothing here sends anything — no transport exists in this file.
//
// The allowlist is asserted as a closed set on purpose: widening it has to be a deliberate edit to one
// table *and* to this test, which is what "a single reviewable act" means.
import test from 'node:test';
import assert from 'node:assert/strict';
import { useTestApi } from '../harness.ts';
import type { NotificationKind } from '../../src/notify.ts';

// The harness, for its environment (a fixed public origin, no email credentials) — not for its database.
await useTestApi();

const { EMAILABLE_KINDS, isEmailable } = await import('../../src/integrations/email/allowlist.ts');
const { buildEmail, CLINIC_NAME } = await import('../../src/integrations/email/bodies.ts');
const { NOTIFICATION_KINDS } = await import('../../src/notify.ts');

// One appointment's facts, as every caller states them: dentist, service, date, time. Nothing else.
const FACTS = {
  appointmentId: 1,
  doctorName: 'Dr. Maria Santos',
  serviceName: 'Teeth Cleaning',
  date: '2099-06-01',
  startTime: '13:30:00',
};

// What both parts of every body must say, because the facts are shared between them.
const EXPECTED_FACTS = ['Dr. Maria Santos', 'Teeth Cleaning', '1 June 2099', '1:30 PM', CLINIC_NAME, '/my-appointments'];

test('the allowlist is exactly the three patient-facing moments', () => {
  assert.deepEqual([...EMAILABLE_KINDS].sort(), ['booking-confirmation', 'cancellation', 'reminder']);
});

test('every event kind the chokepoint can raise is emailable or not, and only those three are', () => {
  // Both directions: nothing outside the allowlist emails, nothing inside it is forgotten.
  for (const kind of NOTIFICATION_KINDS) {
    assert.equal(isEmailable(kind), (EMAILABLE_KINDS as readonly string[]).includes(kind), `isEmailable(${kind})`);
  }

  // The staff, clinical and inventory events the spec says must stay in the app.
  const staffOnly: NotificationKind[] = [
    'booking-notice',
    'check-in',
    'treatment-plan-proposed',
    'treatment-plan-decided',
    'follow-up',
    'low-stock',
  ];
  for (const kind of staffOnly) {
    assert.equal(isEmailable(kind), false, `${kind} must never email`);
  }
});

test('each emailable kind names its moment in the subject, and the facts in the body', () => {
  const subjects = new Set<string>();
  for (const kind of EMAILABLE_KINDS) {
    const body = buildEmail(kind, FACTS);
    assert.ok(body.subject.includes('1 June 2099'), `${kind} subject names the date`);
    assert.ok(body.subject.includes('1:30 PM'), `${kind} subject names the time`);
    subjects.add(body.subject);
    assert.equal(body.subject, body.subject.trim());
    assert.ok(body.subject.length <= 120, `${kind} subject is short enough to read in an inbox list`);
  }
  assert.equal(subjects.size, EMAILABLE_KINDS.length, 'no two moments share a subject');
});

test('the plain-text and HTML parts are built from the same facts, for every emailable kind', () => {
  for (const kind of EMAILABLE_KINDS) {
    const body = buildEmail(kind, FACTS);
    for (const fact of EXPECTED_FACTS) {
      assert.ok(body.text.includes(fact), `${kind}: text part is missing ${fact}`);
      assert.ok(body.html.includes(fact), `${kind}: HTML part is missing ${fact}`);
    }
    // The link into the app is built from PUBLIC_ORIGIN, which the harness pins.
    assert.ok(body.text.includes('https://aurora.test/my-appointments'), `${kind}: text link is absolute`);
    assert.ok(body.html.includes('https://aurora.test/my-appointments'), `${kind}: HTML link is absolute`);
  }
});

test('a body is rendered from a fixed fact list, so no extra field on the facts can reach it', () => {
  // The type has nowhere to put clinical text; a caller that sneaks some in is still not rendered,
  // because the builder renders the facts it knows about rather than the object it was handed.
  const leaky = { ...FACTS, diagnosis: 'CONFIDENTIAL_DIAGNOSIS', notes: 'CONFIDENTIAL_NOTE' };
  for (const kind of EMAILABLE_KINDS) {
    const body = buildEmail(kind, leaky);
    assert.ok(!body.subject.includes('CONFIDENTIAL'), `${kind}: subject leaked`);
    assert.ok(!body.text.includes('CONFIDENTIAL'), `${kind}: text part leaked`);
    assert.ok(!body.html.includes('CONFIDENTIAL'), `${kind}: HTML part leaked`);
    assert.ok(body.text.includes('Dr. Maria Santos'), `${kind}: the real facts are still there`);
  }
});
