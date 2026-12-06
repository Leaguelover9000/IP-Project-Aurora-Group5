// The end-to-end seam (S8): three flows in a real browser against the real stack — PostgreSQL, the
// real server process, a real CalDAV server in a container, and an on-machine stand-in for Resend.
//
//   npm run test:e2e        (from aurora/)
//
// The three flows are the only ones this file has, because they are the three the specification opts
// in to:
//
//   1. a patient books a slot in the browser, and the booking is in the database, on the CalDAV
//      calendar with the right times, with a Delivery row for the confirmation email;
//   2. with the reminder window and cadence narrowed through configuration, the reminder job writes
//      exactly one Delivery and one Notification for that appointment, and a second run of the job —
//      the next tick of the interval the process configured — writes nothing more;
//   3. signed in as the receptionist, the odontogram and the visit history are neither rendered on
//      the patient's page nor returned by the API, while the patient's details and plans are both.
//
// Two rules this file keeps, both from the specification:
//
//   * the expected values are written here, independently of the code under test: the appointment
//     time is computed from the clinic's calendar and its fixed +08:00 offset, the reminder wording is
//     written out by hand from the facts, and every count is a hand-counted row;
//   * nothing asserts on a mailbox. The stub only answers; the Delivery rows are the evidence.
//
// Artifacts (report, screenshots, server log) are staged in /tmp/aurora-e2e, never in the repository.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import {
  CLINIC_TIMEZONE,
  RADICALE_IMAGE,
  REMINDER_INTERVAL_MINUTES,
  REMINDER_LOOKAHEAD_HOURS,
  STAGING_DIR,
  STUB_MESSAGE_ID_PREFIX,
  startStack,
  type Stack,
} from './stack.ts';

// ---- the clinic's clock, computed here ---------------------------------------------------------
//
// Asia/Manila has no daylight saving, so a clinic wall clock is the UTC instant plus eight hours, and
// arithmetic on it is arithmetic on a fixed offset. Nothing below imports from ../../src: an
// end-to-end expectation that is read out of the code it checks proves only that the code agrees with
// itself.
const CLINIC_OFFSET_MS = 8 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const SLOT_MINUTES = 30;
const pad = (n: number) => String(n).padStart(2, '0');

/** The clinic's wall clock right now, as an epoch whose UTC parts are the wall clock's parts. */
const clinicWallClock = () => new Date(Date.now() + CLINIC_OFFSET_MS);

const ymd = (at: Date) => `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;

/** "09:00:00", the way the schedules table stores a time. */
function storeTime(at: Date): string {
  return `${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}:00`;
}

/** "9:00 AM": the way the clinic says a time out loud. */
function clockLabel(at: Date): string {
  const h = at.getUTCHours();
  return `${h % 12 || 12}:${pad(at.getUTCMinutes())} ${h >= 12 ? 'PM' : 'AM'}`;
}

const rangeLabel = (start: Date, end: Date) => `${clockLabel(start)} - ${clockLabel(end)}`;

/** "Mon, Dec 7, 2026": the way a day is written on the booking calendar. */
function dayLabel(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d, 12).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

/** The iCalendar UTC stamp for a clinic date and time: "20261207T010000Z". */
function utcStamp(date: string, at: Date): string {
  const [y, m, d] = date.split('-').map(Number);
  const instant = Date.UTC(y, m - 1, d, at.getUTCHours(), at.getUTCMinutes()) - CLINIC_OFFSET_MS;
  const utc = new Date(instant);
  return (
    `${utc.getUTCFullYear()}${pad(utc.getUTCMonth() + 1)}${pad(utc.getUTCDate())}` +
    `T${pad(utc.getUTCHours())}${pad(utc.getUTCMinutes())}${pad(utc.getUTCSeconds())}Z`
  );
}

/** The first Monday-to-Friday day after this one: the seed's first day with open slots. */
function nextWeekdayAfter(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const at = new Date(Date.UTC(y, m - 1, d));
  for (let step = 1; step <= 8; step += 1) {
    const candidate = new Date(at.getTime() + step * 24 * 60 * MINUTE_MS);
    const weekday = candidate.getUTCDay();
    if (weekday !== 0 && weekday !== 6) return ymd(candidate);
  }
  throw new Error('there is no weekday in the next eight days');
}

/**
 * A slot that starts soon enough to be inside the configured reminder window: the next quarter hour
 * at least half an hour ahead, so the in-app time reads as a whole quarter hour and the reminder job
 * has room to tick before the appointment begins.
 *
 * Near the end of a clinic day a half-hour appointment would run past midnight, so that case takes the
 * first slot of the next day instead — still inside the two-hour window, and still a whole slot.
 */
function nearSlot(): { date: string; start: Date; end: Date } {
  const wallClock = clinicWallClock().getTime();
  const quarter = 15 * MINUTE_MS;
  let start = Math.ceil((wallClock + 30 * MINUTE_MS) / quarter) * quarter;

  const startAt = new Date(start);
  const minutesIntoDay = startAt.getUTCHours() * 60 + startAt.getUTCMinutes();
  if (minutesIntoDay + SLOT_MINUTES >= 24 * 60) {
    start = Date.UTC(startAt.getUTCFullYear(), startAt.getUTCMonth(), startAt.getUTCDate()) + 24 * 60 * MINUTE_MS + 30 * MINUTE_MS;
  }

  const from = new Date(start);
  return { date: ymd(from), start: from, end: new Date(start + SLOT_MINUTES * MINUTE_MS) };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- the report the flows leave behind ---------------------------------------------------------
interface FlowReport {
  flow: string;
  assertions: string[];
  evidence: Record<string, unknown>;
  screenshot: string;
}

const flows: FlowReport[] = [];
let stack: Stack | undefined;
let browser: Browser | undefined;
let startedAt = new Date();

function record(report: FlowReport) {
  flows.push(report);
  console.log(`[flow] ${report.flow}: ${report.assertions.length} assertions`);
}

// ---- browser helpers ---------------------------------------------------------------------------

/**
 * A browser session of its own, so no flow inherits another flow's login.
 */
async function newPage(): Promise<Page> {
  if (!browser) throw new Error('the browser has not been started');
  return browser.newPage({ viewport: { width: 1280, height: 900 } });
}

/**
 * Signs in through the login page and waits for the redirect to that role's home page.
 *
 * The login form's labels carry no `for` (and the input is not inside the label), so the two fields
 * are addressed the way a person meets them: the only email field and the only password field of the
 * one form the "Log in" tab renders.
 */
async function login(page: Page, email: string, password: string, home: string): Promise<void> {
  if (!stack) throw new Error('the stack has not been started');
  await page.goto(`${stack.origin}/`);
  const form = page.locator('.login-wrap form');
  await form.locator('input[type="email"]').fill(email);
  await form.locator('input[type="password"]').fill(password);
  await form.getByRole('button', { name: 'Log in' }).click();
  await page.waitForURL((url) => url.pathname === home);
  await page.locator('main').waitFor();
}

async function screenshot(page: Page, name: string): Promise<string> {
  const file = path.join(STAGING_DIR, 'screenshots', `${name}.png`);
  await page.screenshot({ path: file, fullPage: true });
  return file;
}

// ---- the stack ---------------------------------------------------------------------------------
before(async () => {
  startedAt = new Date();
  stack = await startStack();
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await stack?.stop();

  // The report is written whether the flows passed or not: a failed run is exactly the one whose
  // evidence is worth keeping.
  const report = {
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    clinicTimezone: CLINIC_TIMEZONE,
    reminderIntervalMinutes: REMINDER_INTERVAL_MINUTES,
    reminderLookaheadHours: REMINDER_LOOKAHEAD_HOURS,
    caldavImage: RADICALE_IMAGE,
    stack: {
      origin: stack?.origin,
      database: stack?.database,
      calendarPath: stack?.calendarPath,
      radicale: stack?.radicaleUrl,
      emailStub: stack?.emailStub.url,
    },
    emailStubMessages: stack?.emailStub.messages ?? [],
    flows,
    stackLog: stack?.log ?? [],
    serverOutput: stack?.serverOutput() ?? '',
  };
  fs.writeFileSync(path.join(STAGING_DIR, 'report.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(STAGING_DIR, 'server.log'), report.serverOutput);
  console.log(`[report] ${path.join(STAGING_DIR, 'report.json')}`);
});

// ---- flow 1: book and confirm ------------------------------------------------------------------

test('a patient books a slot: stored, on the CalDAV calendar, with a confirmation Delivery', async () => {
  if (!stack) throw new Error('the stack has not been started');
  const page = await newPage();
  const assertions: string[] = [];
  const evidence: Record<string, unknown> = {};
  let screenshotPath = '';

  // The seed opens the next fourteen weekdays for every dentist, half-hour slots from 09:00, so the
  // first day the booking calendar offers is the first weekday after today and its first slot starts
  // at 09:00.
  const bookedDate = nextWeekdayAfter(ymd(clinicWallClock()));
  const [bookedYear, bookedMonth, bookedDay] = bookedDate.split('-').map(Number);
  const slotStart = new Date(Date.UTC(bookedYear, bookedMonth - 1, bookedDay, 9, 0));
  const slotEnd = new Date(slotStart.getTime() + SLOT_MINUTES * MINUTE_MS);

  try {
    await login(page, 'patient@example.com', 'patient123', '/book');
    await page.getByRole('heading', { name: '1. Choose dentist and service' }).waitFor();

    // Doctor Santos is the first dentist the seed creates; picking them by name keeps the booking
    // independent of the order the API happens to return. The service is picked by name for the same
    // reason: the calendar object below has to say which service it was.
    await page.locator('select').first().selectOption({ label: 'Dr. Maria Santos - General Dentistry' });
    await page.locator('select').nth(1).selectOption({ label: 'Consultation (₱500.00)' });

    await page.locator('.slots button.slot').first().waitFor();
    const offeredDay = (await page.locator('.cal-day-title').innerText()).trim();
    assert.equal(offeredDay, dayLabel(bookedDate), 'the booking calendar should open on the next weekday');
    assertions.push(`the calendar opened on ${dayLabel(bookedDate)}, the first seeded weekday`);

    await page.getByRole('button', { name: rangeLabel(slotStart, slotEnd), exact: true }).click();
    await page.getByRole('button', { name: 'Book appointment', exact: true }).click();
    await page.locator('#msg .msg.ok').waitFor();
    const flash = (await page.locator('#msg .msg.ok').innerText()).trim();
    assert.match(flash, /Appointment booked/);
    assertions.push(`the page confirmed the booking: "${flash}"`);

    // ---- the database: one appointment, for this patient, on that slot --------------------
    const dentists = await stack.query<{ dentist_id: number }>(
      `SELECT d.dentist_id FROM dentists d JOIN users u ON u.user_id = d.user_id WHERE u.email = 'santos@clinic.com'`,
    );
    const booked = await stack.query<{ appointment_id: number; status: string; patient_email: string }>(
      `SELECT a.appointment_id, a.status, u.email AS patient_email
         FROM appointments a
         JOIN schedules s ON s.schedule_id = a.schedule_id
         JOIN users u ON u.user_id = a.patient_id
        WHERE s.dentist_id = $1 AND s.schedule_date = $2 AND s.start_time = $3`,
      [dentists[0].dentist_id, bookedDate, storeTime(slotStart)],
    );
    assert.equal(booked.length, 1, 'exactly one appointment should exist on the booked slot');
    assert.equal(booked[0].status, 'Pending');
    assert.equal(booked[0].patient_email, 'patient@example.com');
    const appointmentId = booked[0].appointment_id;
    evidence.appointment = { appointment_id: appointmentId, status: booked[0].status, date: bookedDate, start: storeTime(slotStart) };
    assertions.push(`the database holds appointment ${appointmentId} for patient@example.com, Pending, ${bookedDate} ${storeTime(slotStart)}`);

    // ---- the calendar: one object, with hand-computed UTC times ---------------------------
    const listing = await fetch(`${stack.radicaleUrl}/${stack.calendarPath}/`, { method: 'PROPFIND', headers: { Depth: '1' } });
    assert.equal(listing.status, 207, `PROPFIND on the collection answered ${listing.status}`);
    const hrefs = [...(await listing.text()).matchAll(/<href>([^<]+)<\/href>/g)]
      .map((match) => match[1])
      .filter((href) => href.endsWith('.ics'));
    assert.equal(hrefs.length, 1, `the calendar should hold exactly one object, it holds ${hrefs.length}`);

    const object = await fetch(`${stack.radicaleUrl}${hrefs[0]}`);
    assert.equal(object.status, 200);
    const ics = await object.text();
    const lines = ics.split('\r\n');
    const expectedStart = `DTSTART:${utcStamp(bookedDate, slotStart)}`;
    const expectedEnd = `DTEND:${utcStamp(bookedDate, slotEnd)}`;
    assert.ok(lines.includes(expectedStart), `the object should carry ${expectedStart}:\n${ics}`);
    assert.ok(lines.includes(expectedEnd), `the object should carry ${expectedEnd}:\n${ics}`);
    assert.ok(lines.includes('SUMMARY:Consultation - Pedro Dela Cruz'), `the object should name the service and patient:\n${ics}`);
    assert.equal(lines.filter((line) => line === 'BEGIN:VEVENT').length, 1, 'one object should hold one VEVENT');
    evidence.calendarObject = { href: hrefs[0], dtstart: expectedStart, dtend: expectedEnd };
    assertions.push(`the CalDAV calendar holds ${hrefs[0]} with ${expectedStart} / ${expectedEnd} (Asia/Manila 09:00-09:30)`);

    // ---- the Delivery row: the confirmation went to the provider -------------------------
    const deliveries = await stack.query<{ kind: string; recipient: string; outcome: string; provider_message_id: string | null }>(
      `SELECT kind, recipient, outcome, provider_message_id FROM deliveries WHERE appointment_id = $1 ORDER BY delivery_id`,
      [appointmentId],
    );
    assert.equal(deliveries.length, 1, `one confirmation should have been attempted, ${deliveries.length} were`);
    assert.equal(deliveries[0].kind, 'booking-confirmation');
    assert.equal(deliveries[0].recipient, 'patient@example.com');
    assert.equal(deliveries[0].outcome, 'sent');
    assert.match(String(deliveries[0].provider_message_id), new RegExp(`^${STUB_MESSAGE_ID_PREFIX}\\d+$`));
    evidence.delivery = deliveries[0];
    assertions.push(`one booking-confirmation Delivery for patient@example.com, sent as ${deliveries[0].provider_message_id}`);

    screenshotPath = await screenshot(page, 'flow-1-book-and-confirm');
  } catch (error) {
    screenshotPath = await screenshot(page, 'flow-1-book-and-confirm-failed').catch(() => '');
    throw error;
  } finally {
    record({ flow: '1. Book and confirm', assertions, evidence, screenshot: screenshotPath });
    await page.close();
  }
});

// ---- flow 2: the reminder is delivered exactly once --------------------------------------------

test('the reminder job delivers once and a second run adds nothing', async () => {
  if (!stack) throw new Error('the stack has not been started');
  const page = await newPage();
  const assertions: string[] = [];
  const evidence: Record<string, unknown> = {};
  let screenshotPath = '';

  const near = nearSlot();
  const reminderText =
    `Reminder: your appointment with Dr. Juan Reyes is on ${near.date} at ${clockLabel(near.start)}. ` +
    'Please confirm you will come.';

  try {
    const dentists = await stack.query<{ dentist_id: number }>(
      `SELECT d.dentist_id FROM dentists d JOIN users u ON u.user_id = d.user_id WHERE u.email = 'reyes@clinic.com'`,
    );
    // One open slot, placed inside the configured window, so the job has something of this run's own
    // to find. Reyes is not the dentist flow 1 booked, so the two flows cannot book the same time.
    await stack.query(
      `INSERT INTO schedules (dentist_id, schedule_date, start_time, end_time, status) VALUES ($1, $2, $3, $4, 'Open')`,
      [dentists[0].dentist_id, near.date, storeTime(near.start), storeTime(near.end)],
    );

    await login(page, 'patient@example.com', 'patient123', '/book');
    await page.getByRole('heading', { name: '1. Choose dentist and service' }).waitFor();
    await page.locator('select').first().selectOption({ label: 'Dr. Juan Reyes - Orthodontics' });
    await page.locator('.slots button.slot').first().waitFor();
    const offeredDay = (await page.locator('.cal-day-title').innerText()).trim();
    assert.equal(offeredDay, dayLabel(near.date), 'the calendar should open on the day holding the near slot');
    await page.getByRole('button', { name: rangeLabel(near.start, near.end), exact: true }).click();
    await page.getByRole('button', { name: 'Book appointment', exact: true }).click();
    await page.locator('#msg .msg.ok').waitFor();
    assertions.push(`the patient booked a slot at ${near.date} ${clockLabel(near.start)}, inside the ${REMINDER_LOOKAHEAD_HOURS}-hour window`);

    const appointments = await stack.query<{ appointment_id: number }>(
      `SELECT a.appointment_id
         FROM appointments a
         JOIN schedules s ON s.schedule_id = a.schedule_id
         JOIN users u ON u.user_id = a.patient_id
        WHERE u.email = 'patient@example.com' AND s.dentist_id = $1 AND s.schedule_date = $2 AND s.start_time = $3`,
      [dentists[0].dentist_id, near.date, storeTime(near.start)],
    );
    assert.equal(appointments.length, 1, 'the near appointment should be in the database');
    const appointmentId = appointments[0].appointment_id;
    evidence.appointment = { appointment_id: appointmentId, date: near.date, start: storeTime(near.start) };

    // ---- the job runs on its own interval: wait for the tick that finds this appointment --
    const deadline = Date.now() + 180_000;
    let reminders: { kind: string; recipient: string; outcome: string; provider_message_id: string | null }[] = [];
    for (;;) {
      reminders = await stack.query(
        `SELECT kind, recipient, outcome, provider_message_id FROM deliveries
          WHERE appointment_id = $1 AND kind = 'reminder' ORDER BY delivery_id`,
        [appointmentId],
      );
      if (reminders.length > 0) break;
      if (Date.now() > deadline) throw new Error(`no reminder Delivery appeared for appointment ${appointmentId} within 180s`);
      await delay(1000);
    }

    assert.equal(reminders.length, 1, `the reminder should have been attempted exactly once, it was ${reminders.length} times`);
    assert.equal(reminders[0].recipient, 'patient@example.com');
    assert.equal(reminders[0].outcome, 'sent');
    assert.match(String(reminders[0].provider_message_id), new RegExp(`^${STUB_MESSAGE_ID_PREFIX}\\d+$`));
    assertions.push(`exactly one reminder Delivery, sent as ${reminders[0].provider_message_id}`);

    const patients = await stack.query<{ user_id: number }>(`SELECT user_id FROM users WHERE email = 'patient@example.com'`);
    const patientId = patients[0].user_id;
    const query = stack.query;
    const notificationsFor = async () =>
      query<{ message: string }>(`SELECT message FROM notifications WHERE user_id = $1 AND message = $2`, [patientId, reminderText]);

    const notifications = await notificationsFor();
    assert.equal(notifications.length, 1, 'one in-app Notification should carry this reminder');
    assertions.push('exactly one in-app Notification, worded from the same facts as the email');

    const sent = await stack.query<{ reminder_sent_at: string | null }>(
      `SELECT reminder_sent_at::text AS reminder_sent_at FROM appointments WHERE appointment_id = $1`,
      [appointmentId],
    );
    assert.ok(sent[0].reminder_sent_at, 'the appointment should be stamped as reminded');
    const stamp = sent[0].reminder_sent_at;

    // ---- the patient sees the reminder in the app ----------------------------------------
    await page.goto(`${stack.origin}/my-appointments`);
    await page.getByRole('button', { name: /^Notifications, \d+ unread$/ }).click();
    await page.getByText(reminderText, { exact: true }).waitFor();
    assertions.push('the reminder is rendered in the app, under the notification bell');

    // ---- a second run of the job adds nothing ---------------------------------------------
    // The server's interval is six seconds (0.1 minutes), so waiting two of them means the job has run
    // again since the reminder was delivered — twice, in fact. Nothing else triggers it: this is the
    // process's own schedule.
    await delay(2 * REMINDER_INTERVAL_MINUTES * 60 * 1000);
    const afterSecondRun = await stack.query(
      `SELECT kind, recipient, outcome, provider_message_id FROM deliveries
        WHERE appointment_id = $1 AND kind = 'reminder' ORDER BY delivery_id`,
      [appointmentId],
    );
    const notificationsAfter = await notificationsFor();
    const stampAfter = await stack.query<{ reminder_sent_at: string | null }>(
      `SELECT reminder_sent_at::text AS reminder_sent_at FROM appointments WHERE appointment_id = $1`,
      [appointmentId],
    );
    assert.deepEqual(afterSecondRun, reminders, 'a second job run must not attempt the reminder again');
    assert.equal(notificationsAfter.length, 1, 'a second job run must not add a notification');
    assert.equal(stampAfter[0].reminder_sent_at, stamp, 'a second job run must not re-stamp the appointment');
    assertions.push(`a second run of the ${REMINDER_INTERVAL_MINUTES}-minute job left one Delivery, one Notification and one stamp`);

    evidence.reminder = { delivery: reminders[0], notification: reminderText, stamp };
    screenshotPath = await screenshot(page, 'flow-2-reminder-once');
  } catch (error) {
    screenshotPath = await screenshot(page, 'flow-2-reminder-once-failed').catch(() => '');
    throw error;
  } finally {
    record({ flow: '2. Reminder delivered once', assertions, evidence, screenshot: screenshotPath });
    await page.close();
  }
});

// ---- flow 3: the receptionist sees the patient, not the clinical record ------------------------

interface RecordResponse {
  patient: { user_id: number; name: string; email: string; phone: string | null };
  profile: { address: string | null; allergies: string | null; notes: string | null } | null;
  findings: unknown[];
  plans: { plan_id: number; diagnosis: string }[];
  treatments: unknown[];
  appointments: unknown[];
}

test('a receptionist sees the patient and the plans, but neither the odontogram nor the visits', async () => {
  if (!stack) throw new Error('the stack has not been started');
  const page = await newPage();
  const assertions: string[] = [];
  const evidence: Record<string, unknown> = {};
  let screenshotPath = '';

  try {
    const patients = await stack.query<{ user_id: number }>(`SELECT user_id FROM users WHERE email = 'patient@example.com'`);
    const patientId = patients[0].user_id;

    await login(page, 'reception@clinic.com', 'staff123', '/queue');
    await page.goto(`${stack.origin}/record?id=${patientId}`);
    await page.getByRole('heading', { name: 'Personal details and medical history' }).waitFor();

    // Rendered: the patient's own details and the treatment plans.
    await page.getByRole('heading', { name: 'Pedro Dela Cruz', exact: true }).waitFor();
    await page.getByText('12 Osmeña Blvd, Cebu City', { exact: true }).waitFor();
    await page.getByText('Penicillin', { exact: true }).waitFor();
    await page.getByRole('heading', { name: 'Treatment plans', exact: true }).waitFor();
    await page.getByText('Impacted wisdom tooth 38', { exact: true }).waitFor();
    assertions.push('the page shows the patient details, the medical history and the treatment plans');

    // Not rendered: the odontogram, the visit history, and the clinical text they would have carried.
    for (const heading of ['Dental chart (odontogram)', 'Visit history']) {
      assert.equal(
        await page.getByRole('heading', { name: heading, exact: true }).count(),
        0,
        `the receptionist must not see a "${heading}" section`,
      );
    }
    const rendered = await page.locator('body').innerText();
    for (const clinical of ['Mild gingivitis', 'Bleeding gums when brushing', 'First seen']) {
      assert.ok(!rendered.includes(clinical), `the page must not render the clinical text "${clinical}"`);
    }
    assertions.push('no odontogram section, no visit history section, and none of the clinical text they carry');

    // Not returned: the same two collections, straight from the API the page calls.
    const response = await page.evaluate(async (id: number) => {
      const auth = JSON.parse(localStorage.getItem('dental_auth') ?? 'null') as { token: string };
      const res = await fetch(`/api/records/${id}`, { headers: { Authorization: `Bearer ${auth.token}` } });
      return { status: res.status, body: (await res.json()) as RecordResponse };
    }, patientId);

    assert.equal(response.status, 200);
    assert.deepEqual(response.body.findings, [], 'the API must return no odontogram findings to a receptionist');
    assert.deepEqual(response.body.treatments, [], 'the API must return no visit records to a receptionist');
    assert.deepEqual(response.body.appointments, [], 'the API must return no visit history to a receptionist');
    assert.equal(response.body.patient.name, 'Pedro Dela Cruz');
    assert.equal(response.body.profile?.address, '12 Osmeña Blvd, Cebu City');
    assert.equal(response.body.plans.length, 2, 'both seeded treatment plans should be returned');
    const payload = JSON.stringify(response.body);
    for (const clinical of ['Mild gingivitis', 'Bleeding gums when brushing', 'First seen']) {
      assert.ok(!payload.includes(clinical), `the API response must not carry the clinical text "${clinical}"`);
    }
    assertions.push('the API response carries empty findings, treatments and appointments, and both plans');
    evidence.api = {
      status: response.status,
      findings: response.body.findings.length,
      treatments: response.body.treatments.length,
      plans: response.body.plans.length,
      patient: response.body.patient.name,
    };

    screenshotPath = await screenshot(page, 'flow-3-receptionist-record');
  } catch (error) {
    screenshotPath = await screenshot(page, 'flow-3-receptionist-record-failed').catch(() => '');
    throw error;
  } finally {
    record({ flow: '3. Receptionist cannot see clinical data', assertions, evidence, screenshot: screenshotPath });
    await page.close();
  }
});
