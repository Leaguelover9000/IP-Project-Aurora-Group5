// S6 (config load): loadConfig() is a pure function over an environment map, so every rule the
// spec puts on configuration can be checked here without a database, a port, or a process.
//
// The expected values below are written from the ticket and the spec, never copied out of the
// loader: the clinic's default zone, the documented defaults, the four blocks' variables.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, formatIntegrationSummary, CONFIG_GROUPS, INTEGRATION_NAMES } from '../../src/config.ts';

type Env = Record<string, string | undefined>;

const DEVELOPMENT: Env = { NODE_ENV: 'development', DATABASE_URL: 'postgres://aurora@localhost:5432/aurora' };
const PRODUCTION: Env = { ...DEVELOPMENT, NODE_ENV: 'production', JWT_SECRET: 'a-long-random-production-secret' };

const GOOGLE: Env = {
  GOOGLE_CALENDAR_ID: 'clinic-calendar@example.com',
  GOOGLE_CREDENTIALS_FILE: 'google-service-account.json',
};
const BAIKAL: Env = {
  BAIKAL_URL: 'https://calendar.clinic.example',
  BAIKAL_USERNAME: 'aurora-writer',
  BAIKAL_PASSWORD: 'baikal-super-secret-password',
  BAIKAL_CALENDAR_PATH: 'calendars/aurora/clinic',
};
const EMAIL: Env = {
  RESEND_API_KEY: 're_test_key_do_not_log',
  EMAIL_FROM: 'reception@clinic.example',
};

// Every variable of the block contract, in the four blocks. A later ticket that adds a variable
// extends this list deliberately, together with CONFIG_GROUPS and .env.example.
const VARIABLES = {
  core: ['PORT', 'NODE_ENV', 'DATABASE_URL', 'JWT_SECRET', 'CLINIC_TIMEZONE', 'PUBLIC_ORIGIN'],
  calendar: [
    'GOOGLE_CALENDAR_ID',
    'GOOGLE_CREDENTIALS_FILE',
    'BAIKAL_URL',
    'BAIKAL_USERNAME',
    'BAIKAL_PASSWORD',
    'BAIKAL_CALENDAR_PATH',
  ],
  email: ['RESEND_API_KEY', 'EMAIL_FROM'],
  emailEndpoint: ['RESEND_BASE_URL'],
  reminder: ['REMINDER_INTERVAL_MINUTES', 'REMINDER_LOOKAHEAD_HOURS'],
};

/** Runs the loader and returns the error it refused the environment with. */
function refusal(env: Env): Error {
  try {
    loadConfig(env);
  } catch (error) {
    return error as Error;
  }
  assert.fail(`loadConfig accepted an environment it should have refused: ${JSON.stringify(env)}`);
}

/** The summary line that names one Integration. */
function summaryLine(summary: string, name: string) {
  const line = summary.split('\n').find((text) => text.includes(name));
  assert.ok(line, `the boot summary should name ${name}, but it reads:\n${summary}`);
  return line;
}

test('a minimal development environment starts on the documented defaults', () => {
  const config = loadConfig(DEVELOPMENT);

  assert.equal(config.port, 3000);
  assert.equal(config.production, false);
  assert.equal(config.databaseUrl, 'postgres://aurora@localhost:5432/aurora');
  assert.equal(config.clinicTimezone, 'Asia/Manila');
  assert.equal(config.emailFrom, 'no-reply@ranio.xyz');
  assert.equal(config.resendBaseUrl, 'https://api.resend.com');
  assert.equal(config.reminderIntervalMinutes, 15);
  assert.equal(config.reminderLookaheadHours, 24);
  assert.equal(config.publicOrigin, '');
  assert.deepEqual(config.integrations, { googleCalendar: 'disabled', baikal: 'disabled', email: 'disabled' });
});

test('a blank value means the Integration is off, for every block', () => {
  const config = loadConfig({
    ...DEVELOPMENT,
    GOOGLE_CALENDAR_ID: '',
    GOOGLE_CREDENTIALS_FILE: '',
    BAIKAL_URL: '',
    BAIKAL_USERNAME: '',
    BAIKAL_PASSWORD: '',
    BAIKAL_CALENDAR_PATH: '',
    RESEND_API_KEY: '',
    EMAIL_FROM: '   ',
  });

  assert.deepEqual(config.integrations, { googleCalendar: 'disabled', baikal: 'disabled', email: 'disabled' });
});

test('a complete block reports its Integration as enabled', () => {
  const google = loadConfig({ ...DEVELOPMENT, ...GOOGLE });
  assert.deepEqual(google.integrations, { googleCalendar: 'enabled', baikal: 'disabled', email: 'disabled' });
  assert.equal(google.googleCalendarId, 'clinic-calendar@example.com');
  assert.equal(google.googleCredentialsFile, 'google-service-account.json');

  // Baikal alone is enough: neither provider is required when the other one is configured.
  const baikal = loadConfig({ ...DEVELOPMENT, ...BAIKAL });
  assert.deepEqual(baikal.integrations, { googleCalendar: 'disabled', baikal: 'enabled', email: 'disabled' });
  assert.equal(baikal.baikalUrl, 'https://calendar.clinic.example');
  assert.equal(baikal.baikalCalendarPath, 'calendars/aurora/clinic');

  const email = loadConfig({ ...DEVELOPMENT, ...EMAIL });
  assert.deepEqual(email.integrations, { googleCalendar: 'disabled', baikal: 'disabled', email: 'enabled' });
  assert.equal(email.resendApiKey, 're_test_key_do_not_log');
  assert.equal(email.emailFrom, 'reception@clinic.example');
});

test('the email endpoint defaults to Resend, and an override is accepted only where the key is safe', () => {
  // Not set: Resend's own address. This is the normal deployment, so it must not count as a partial
  // email block, and it must not turn a complete one into a refusal.
  assert.equal(loadConfig({ ...DEVELOPMENT, ...EMAIL }).resendBaseUrl, 'https://api.resend.com');
  assert.equal(loadConfig({ ...DEVELOPMENT, ...EMAIL }).integrations.email, 'enabled');

  // A local stack's stub: plaintext to the same machine, where the key is not on a network.
  const local = loadConfig({ ...DEVELOPMENT, ...EMAIL, RESEND_BASE_URL: 'http://127.0.0.1:4010/' });
  assert.equal(local.resendBaseUrl, 'http://127.0.0.1:4010');
  assert.deepEqual(local.integrations.email, 'enabled');
  assert.equal(loadConfig({ ...DEVELOPMENT, ...EMAIL, RESEND_BASE_URL: 'https://mail.example' }).resendBaseUrl, 'https://mail.example');
  assert.equal(loadConfig({ ...DEVELOPMENT, ...EMAIL, RESEND_BASE_URL: 'http://localhost:4010' }).resendBaseUrl, 'http://localhost:4010');

  // The key travels in the header, so anywhere but loopback must be https.
  assert.match(refusal({ ...DEVELOPMENT, ...EMAIL, RESEND_BASE_URL: 'http://mail.example' }).message, /RESEND_BASE_URL/);
  assert.match(refusal({ ...DEVELOPMENT, ...EMAIL, RESEND_BASE_URL: 'mail.example' }).message, /RESEND_BASE_URL/);
});

test('a half-configured email Integration is refused, naming the field that is missing', () => {
  const missingSender = refusal({ ...DEVELOPMENT, RESEND_API_KEY: 're_test_key_do_not_log' });
  assert.match(missingSender.message, /EMAIL_FROM/);
  assert.match(missingSender.message, /email/i);

  const missingKey = refusal({ ...DEVELOPMENT, EMAIL_FROM: 'reception@clinic.example' });
  assert.match(missingKey.message, /RESEND_API_KEY/);
});

test('a half-configured Google Calendar Integration is refused, naming the field that is missing', () => {
  const error = refusal({ ...DEVELOPMENT, GOOGLE_CALENDAR_ID: 'clinic-calendar@example.com' });

  assert.match(error.message, /GOOGLE_CREDENTIALS_FILE/);
});

test('a half-configured Baikal Integration is refused, naming the field that is missing', () => {
  const error = refusal({
    ...DEVELOPMENT,
    BAIKAL_URL: 'https://calendar.clinic.example',
    BAIKAL_USERNAME: 'aurora-writer',
    BAIKAL_PASSWORD: 'baikal-super-secret-password',
    BAIKAL_CALENDAR_PATH: '',
  });

  assert.match(error.message, /BAIKAL_CALENDAR_PATH/);
  assert.match(error.message, /blank/i);
});

test('a half-configured Integration is refused in production too', () => {
  const error = refusal({ ...PRODUCTION, ...GOOGLE, GOOGLE_CREDENTIALS_FILE: '' });

  assert.match(error.message, /GOOGLE_CREDENTIALS_FILE/);
});

test('development starts with no calendar provider configured, and reports no Integrations', () => {
  const config = loadConfig(DEVELOPMENT);

  assert.equal(config.production, false);
  for (const name of INTEGRATION_NAMES) assert.equal(config.integrations[name], 'disabled');
});

test('production refuses to start with no calendar provider configured', () => {
  const error = refusal(PRODUCTION);

  assert.match(error.message, /calendar/i);
  assert.match(error.message, /GOOGLE_CALENDAR_ID/);
  assert.match(error.message, /BAIKAL_URL/);
});

test('production starts with either calendar provider on its own', () => {
  const google = loadConfig({ ...PRODUCTION, ...GOOGLE });
  assert.equal(google.integrations.googleCalendar, 'enabled');

  const baikal = loadConfig({ ...PRODUCTION, ...BAIKAL });
  assert.equal(baikal.integrations.baikal, 'enabled');
});

test('a plaintext calendar URL is refused, because the credential would travel unencrypted', () => {
  const error = refusal({ ...DEVELOPMENT, ...BAIKAL, BAIKAL_URL: 'http://calendar.clinic.example' });

  assert.match(error.message, /BAIKAL_URL/);
  assert.match(error.message, /https/i);
  assert.match(error.message, /plaintext|unencrypted/i);

  // A URL that is not a URL at all is refused too, naming the variable.
  const notAUrl = refusal({ ...DEVELOPMENT, ...BAIKAL, BAIKAL_URL: 'calendar.clinic.example' });
  assert.match(notAUrl.message, /BAIKAL_URL/);
});

test('plaintext is accepted for a loopback host, and https is accepted for any host', () => {
  // The end-to-end stack runs a CalDAV server on the same machine, where plaintext is not network
  // exposure: localhost, 127.0.0.1 and ::1 are the three the rule allows.
  for (const url of ['http://localhost:5232', 'http://127.0.0.1:5232/dav.php', 'http://[::1]:5232']) {
    const config = loadConfig({ ...DEVELOPMENT, ...BAIKAL, BAIKAL_URL: url });
    assert.equal(config.integrations.baikal, 'enabled', `${url} should be accepted`);
    assert.equal(config.baikalUrl, url);
  }

  const https = loadConfig({ ...DEVELOPMENT, ...BAIKAL, BAIKAL_URL: 'https://dav.ranio.xyz/dav.php' });
  assert.equal(https.integrations.baikal, 'enabled');
  assert.equal(https.baikalUrl, 'https://dav.ranio.xyz/dav.php');
});

test('a plaintext URL is refused in production too, and only when the block is enabled', () => {
  const error = refusal({ ...PRODUCTION, ...BAIKAL, BAIKAL_URL: 'http://calendar.clinic.example' });
  assert.match(error.message, /BAIKAL_URL/);

  // A disabled block is not validated: there is no URL to be wrong about.
  const disabled = loadConfig({ ...DEVELOPMENT, BAIKAL_URL: '' });
  assert.equal(disabled.integrations.baikal, 'disabled');
});

test('a malformed clinic timezone is refused rather than resolved to the host zone', () => {
  const error = refusal({ ...DEVELOPMENT, CLINIC_TIMEZONE: 'Mars/Olympus_Mons' });

  assert.match(error.message, /CLINIC_TIMEZONE/);
  assert.match(error.message, /Mars\/Olympus_Mons/);
});

test('a blank clinic timezone falls back to the clinic default, not to the host zone', () => {
  const blank = loadConfig({ ...DEVELOPMENT, CLINIC_TIMEZONE: '' });
  assert.equal(blank.clinicTimezone, 'Asia/Manila');

  const unset = loadConfig(DEVELOPMENT);
  assert.equal(unset.clinicTimezone, 'Asia/Manila');
});

test('a valid clinic timezone is kept exactly as configured', () => {
  const config = loadConfig({ ...DEVELOPMENT, CLINIC_TIMEZONE: 'Europe/Lisbon' });

  assert.equal(config.clinicTimezone, 'Europe/Lisbon');
});

test('production refuses the example JWT secret, and accepts a real one', () => {
  const error = refusal({ ...DEVELOPMENT, NODE_ENV: 'production', ...GOOGLE });
  assert.match(error.message, /JWT_SECRET/);

  const alsoRefused = refusal({
    ...DEVELOPMENT,
    NODE_ENV: 'production',
    JWT_SECRET: 'change-this-secret-for-the-class-project',
    ...GOOGLE,
  });
  assert.match(alsoRefused.message, /JWT_SECRET/);
});

test('the port and the reminder window are configuration, with today\'s values as defaults', () => {
  const overridden = loadConfig({
    ...DEVELOPMENT,
    PORT: '8080',
    REMINDER_INTERVAL_MINUTES: '1',
    REMINDER_LOOKAHEAD_HOURS: '48',
  });

  assert.equal(overridden.port, 8080);
  assert.equal(overridden.reminderIntervalMinutes, 1);
  assert.equal(overridden.reminderLookaheadHours, 48);
});

test('a value that is not a whole number is refused, naming the variable', () => {
  const port = refusal({ ...DEVELOPMENT, PORT: 'three thousand' });
  assert.match(port.message, /PORT/);

  const interval = refusal({ ...DEVELOPMENT, REMINDER_INTERVAL_MINUTES: '0' });
  assert.match(interval.message, /REMINDER_INTERVAL_MINUTES/);
});

test('the reminder cadence may be a fraction, down to the documented floor', () => {
  // Six seconds: what lets an end-to-end stack exercise the reminder path in seconds, through
  // configuration, with no test-only trigger in the process.
  assert.equal(loadConfig({ ...DEVELOPMENT, REMINDER_INTERVAL_MINUTES: '0.1' }).reminderIntervalMinutes, 0.1);
  assert.equal(loadConfig({ ...DEVELOPMENT, REMINDER_INTERVAL_MINUTES: '0.05' }).reminderIntervalMinutes, 0.05);

  // Whole minutes are unchanged, and so is the default.
  assert.equal(loadConfig({ ...DEVELOPMENT, REMINDER_INTERVAL_MINUTES: '15' }).reminderIntervalMinutes, 15);
  assert.equal(loadConfig(DEVELOPMENT).reminderIntervalMinutes, 15);

  // Below the floor, or not a number at all: refused, never quietly rounded to something else.
  for (const raw of ['0', '0.04', '-1', 'soon']) {
    const error = refusal({ ...DEVELOPMENT, REMINDER_INTERVAL_MINUTES: raw });
    assert.match(error.message, /REMINDER_INTERVAL_MINUTES/);
    assert.match(error.message, /0\.05/);
  }

  // The lookahead window stays a whole number of hours: it is a window, not a cadence.
  const hours = refusal({ ...DEVELOPMENT, REMINDER_LOOKAHEAD_HOURS: '0.5' });
  assert.match(hours.message, /REMINDER_LOOKAHEAD_HOURS/);
  assert.match(hours.message, /whole number/);
});

test('the boot summary names every Integration with its state', () => {
  const summary = formatIntegrationSummary(loadConfig({ ...DEVELOPMENT, ...GOOGLE, ...EMAIL }));

  assert.match(summaryLine(summary, 'googleCalendar'), /enabled/);
  assert.match(summaryLine(summary, 'baikal'), /disabled/);
  assert.match(summaryLine(summary, 'email'), /enabled/);
});

test('the boot summary contains no secret, no credential path and no connection string', () => {
  const summary = formatIntegrationSummary(
    loadConfig({
      ...PRODUCTION,
      ...GOOGLE,
      ...BAIKAL,
      ...EMAIL,
      DATABASE_URL: 'postgres://aurora:db-password@db.internal:5432/aurora',
    }),
  );

  const secrets = [
    'a-long-random-production-secret', // JWT_SECRET
    'db-password', // inside DATABASE_URL
    'db.internal', // the database host
    GOOGLE.GOOGLE_CALENDAR_ID as string,
    GOOGLE.GOOGLE_CREDENTIALS_FILE as string,
    BAIKAL.BAIKAL_URL as string,
    BAIKAL.BAIKAL_USERNAME as string,
    BAIKAL.BAIKAL_PASSWORD as string,
    BAIKAL.BAIKAL_CALENDAR_PATH as string,
    EMAIL.RESEND_API_KEY as string,
    EMAIL.EMAIL_FROM as string,
  ];
  for (const secret of secrets) {
    assert.ok(!summary.includes(secret), `the boot summary must not contain ${secret}:\n${summary}`);
  }
});

test('the loader declares exactly the block contract the template documents', () => {
  assert.deepEqual(CONFIG_GROUPS.core, VARIABLES.core);
  assert.deepEqual(CONFIG_GROUPS.googleCalendar, VARIABLES.calendar.slice(0, 2));
  assert.deepEqual(CONFIG_GROUPS.baikal, VARIABLES.calendar.slice(2));
  assert.deepEqual(CONFIG_GROUPS.email, VARIABLES.email);
  assert.deepEqual(CONFIG_GROUPS.emailEndpoint, VARIABLES.emailEndpoint);
  assert.deepEqual(CONFIG_GROUPS.reminder, VARIABLES.reminder);
  assert.deepEqual([...INTEGRATION_NAMES], ['googleCalendar', 'baikal', 'email']);
});

test('.env.example documents every variable once, in labelled blocks, and keeps none stale', () => {
  const template = fs.readFileSync(path.resolve(import.meta.dirname, '../../.env.example'), 'utf8');
  const lines = template.split('\n');
  const documented = lines
    .map((line) => /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1])
    .filter((name): name is string => Boolean(name));

  const expected = [...VARIABLES.core, ...VARIABLES.calendar, ...VARIABLES.email, ...VARIABLES.emailEndpoint, ...VARIABLES.reminder].sort();
  assert.deepEqual([...documented].sort(), expected, 'the template should list each variable exactly once and nothing else');

  // A one-line comment above every variable states its effect.
  lines.forEach((line, index) => {
    const name = /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1];
    if (!name) return;
    const above = lines[index - 1] ?? '';
    assert.match(above, /^#/, `${name} should have a comment line above it`);
  });

  // "Blank means disabled" is stated once, at the top.
  const blankRule = template.match(/blank/gi) ?? [];
  assert.equal(blankRule.length, 1, 'the blank-means-disabled rule should be stated exactly once');
  const firstVariable = template.search(/^[A-Z][A-Z0-9_]*=/m);
  assert.ok(template.toLowerCase().indexOf('blank') < firstVariable, 'the blank-means-disabled rule belongs at the top');
  assert.match(template.slice(0, firstVariable), /disabled/i);

  // The blocks are labelled.
  for (const label of [/core/i, /calendar/i, /baikal/i, /email/i, /reminder/i]) {
    assert.match(template, label);
  }
});
