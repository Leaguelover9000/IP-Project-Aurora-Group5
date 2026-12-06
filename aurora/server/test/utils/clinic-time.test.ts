// The host-side half of the clinic timezone: "what time is it now" and "what is today's date" have
// to be worked out in the clinic's zone, the same zone the Postgres session is set to (db/index.ts),
// so a server running in another zone cannot shift an appointment by the difference.
//
// The zone is chosen to be far from this machine's zone and is set before anything from ../src is
// imported, because settings are read once, when the modules load. Zone wiring is checked against
// the configured value, never against Intl.DateTimeFormat().resolvedOptions().timeZone.
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.CLINIC_TIMEZONE = 'America/Santiago';

const { clinicNow, clinicToday, isFuture, todayIn, wallClock } = await import('../../src/utils.ts');
const { config } = await import('../../src/config.ts');

// The machine's own zone, used as the "wrong" answer: what a host-zone implementation returns.
const HOST_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

// One fixed instant, two different clinic-local answers:
//   2026-12-07T01:00Z is 09:00 on the 7th in Asia/Manila (UTC+8, this machine's zone)
//                    and 22:00 on the 6th in America/Santiago (UTC-3).
const INSTANT = new Date('2026-12-07T01:00:00Z');

test('the wall clock is read in the zone it is given, not in the host zone', () => {
  assert.equal(wallClock('America/Santiago', INSTANT), '2026-12-06T22:00:00');
  assert.equal(wallClock('Asia/Manila', INSTANT), '2026-12-07T09:00:00');
});

test('"today" is the calendar date in the zone it is given', () => {
  assert.equal(todayIn('America/Santiago', INSTANT), '2026-12-06');
  assert.equal(todayIn('Asia/Manila', INSTANT), '2026-12-07');
});

test('the clinic date differs from the host date for this instant', () => {
  // The rest of this file is only evidence if this machine is not itself in the clinic zone; say so
  // loudly rather than pass for the wrong reason.
  assert.notEqual(HOST_ZONE, config.clinicTimezone);
  assert.notEqual(todayIn(config.clinicTimezone, INSTANT), todayIn(HOST_ZONE, INSTANT));
});

test('now and today come from configuration, not from the host zone', () => {
  assert.equal(config.clinicTimezone, 'America/Santiago');

  assert.equal(clinicNow(INSTANT), wallClock(config.clinicTimezone, INSTANT));
  assert.equal(clinicToday(INSTANT), todayIn(config.clinicTimezone, INSTANT));

  assert.notEqual(clinicNow(INSTANT), wallClock(HOST_ZONE, INSTANT));
  assert.notEqual(clinicToday(INSTANT), todayIn(HOST_ZONE, INSTANT));
});

test('a slot is in the future when it is later than the clinic wall clock', () => {
  // 22:30 clinic-local is 30 minutes after this instant's clinic wall clock, so it is still ahead —
  // even though the same wall clock read in this machine's zone puts it nine hours in the past.
  assert.equal(isFuture('2026-12-06', '22:30:00', INSTANT), true);
  assert.equal(isFuture('2026-12-06', '21:30:00', INSTANT), false);

  // Date-only callers (a birth date, a visit date) compare against the start of that clinic day.
  assert.equal(isFuture('2026-12-07', '00:00:00', INSTANT), true);
  assert.equal(isFuture('2026-12-06', '00:00:00', INSTANT), false);
});
