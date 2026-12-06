// Settings for the app: one validated loader over an environment map, plus the process-wide
// "config" object the rest of the server imports.
//
// The rules, in one place:
//
//   * the variables are grouped into labelled blocks (core, calendar, email, reminder) and the
//     same blocks are what server/.env.example documents,
//   * a whole block empty means that Integration is disabled; a whole block filled in means it is
//     enabled; anything in between is a startup error that names the variable that is missing,
//     because a half-wired Integration that believes it is on is the failure this refuses,
//   * in production a calendar with no provider configured is a startup error, because a clinic
//     that runs blind is worse than one that refuses to start,
//   * a calendar credential must not travel unencrypted: a plaintext http:// URL is refused unless
//     it points at the same machine (localhost, 127.0.0.1, ::1), where there is no network to expose
//     it to — that exception is what lets a local end-to-end stack run a CalDAV server,
//   * the email adapter's endpoint (RESEND_BASE_URL) defaults to Resend and is not part of the email
//     block, because a default is routine rather than half configuration; an override carries the API
//     key, so it follows the same plaintext rule as the calendar URL,
//   * the clinic timezone is configuration, validated, and is the one source the database session
//     (db/index.ts), the reminder window (notify.ts) and the calendar payloads (calendar.ts) read,
//   * a malformed value is refused rather than quietly resolved to something else — Node resolves
//     an unknown timezone to the host zone without complaint, and that is exactly the silent shift
//     this guards against.
//
// loadConfig() is a pure function over a plain map, so all of the above is testable without a
// database or a port. "config" is that function applied to process.env, once, at import time.
import dotenv from 'dotenv';

dotenv.config({ quiet: true });

export const DEFAULT_SECRET = 'change-this-secret-for-the-class-project';
export const DEFAULT_CLINIC_TIMEZONE = 'Asia/Manila';
export const DEFAULT_EMAIL_FROM = 'no-reply@ranio.xyz';
export const DEFAULT_RESEND_BASE_URL = 'https://api.resend.com';
export const DEFAULT_PORT = 3000;
export const DEFAULT_REMINDER_INTERVAL_MINUTES = 15;
export const DEFAULT_REMINDER_LOOKAHEAD_HOURS = 24;

/**
 * The shortest reminder cadence accepted, in minutes: three seconds.
 *
 * The interval is a number of minutes, not a whole one, because the specification asks that an
 * end-to-end stack be able to exercise the reminder path in seconds through configuration rather than
 * through a test-only trigger. This is the floor for that: below it the job is not a cadence any more,
 * it is a loop, and a deployment that set one by accident would hammer the database and the provider.
 */
export const MIN_REMINDER_INTERVAL_MINUTES = 0.05;

/** An environment map: process.env, or any object shaped like it. */
export type Env = Record<string, string | undefined>;

/** A binding from Aurora to a system outside it. Each one is enabled or disabled as a whole. */
export const INTEGRATION_NAMES = ['googleCalendar', 'baikal', 'email'] as const;
export type IntegrationName = (typeof INTEGRATION_NAMES)[number];
export type IntegrationState = 'enabled' | 'disabled';

// Every variable the process reads, grouped by the block that documents it. .env.example is
// checked against this list, so the template can neither lose a variable nor keep a stale one.
export const CONFIG_GROUPS = {
  core: ['PORT', 'NODE_ENV', 'DATABASE_URL', 'JWT_SECRET', 'CLINIC_TIMEZONE', 'PUBLIC_ORIGIN'],
  googleCalendar: ['GOOGLE_CALENDAR_ID', 'GOOGLE_CREDENTIALS_FILE'],
  baikal: ['BAIKAL_URL', 'BAIKAL_USERNAME', 'BAIKAL_PASSWORD', 'BAIKAL_CALENDAR_PATH'],
  email: ['RESEND_API_KEY', 'EMAIL_FROM'],
  // Where the email adapter posts, for a local stack that stands a stub in for Resend. It is not in
  // the email block above on purpose: it has a default, so leaving it empty must not read as "email is
  // half configured". A block that is enabled or disabled as a whole cannot hold a variable that is
  // routinely absent.
  emailEndpoint: ['RESEND_BASE_URL'],
  reminder: ['REMINDER_INTERVAL_MINUTES', 'REMINDER_LOOKAHEAD_HOURS'],
} as const;

/** How each Integration is called in a log line or a status report. */
const INTEGRATION_LABELS: Record<IntegrationName, string> = {
  googleCalendar: 'Google Calendar',
  baikal: 'Baikal',
  email: 'Email',
};

/** The variables of one Integration: the block that is enabled or disabled as a whole. */
const INTEGRATION_GROUPS: Record<IntegrationName, readonly string[]> = {
  googleCalendar: CONFIG_GROUPS.googleCalendar,
  baikal: CONFIG_GROUPS.baikal,
  email: CONFIG_GROUPS.email,
};

/** A startup refusal. The message always names the variable or block that is wrong. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface Config {
  port: number;
  nodeEnv: string;
  production: boolean;
  databaseUrl: string;
  jwtSecret: string;
  usingDefaultSecret: boolean;
  jwtExpiresIn: '8h';
  clinicTimezone: string;
  publicOrigin: string;
  googleCalendarId: string;
  googleCredentialsFile: string;
  baikalUrl: string;
  baikalUsername: string;
  baikalPassword: string;
  baikalCalendarPath: string;
  resendApiKey: string;
  emailFrom: string;
  /** Where the Resend adapter posts; Resend's own address unless a local stack overrides it. */
  resendBaseUrl: string;
  reminderIntervalMinutes: number;
  reminderLookaheadHours: number;
  integrations: Readonly<Record<IntegrationName, IntegrationState>>;
}

// A value is "set" when it has something other than spaces in it. This is what makes the blank
// rule work: a variable an operator left empty in the template counts as absent, never as a
// misconfigured value.
function value(env: Env, variable: string): string {
  return (env[variable] ?? '').trim();
}

function isBlank(env: Env, variable: string): boolean {
  return value(env, variable) === '';
}

// The one rule every Integration follows. Generic on purpose: adding a provider is adding its
// variables to CONFIG_GROUPS, not another hand-written check here.
function integrationState(env: Env, name: IntegrationName): IntegrationState {
  const variables = INTEGRATION_GROUPS[name];
  const filled = variables.filter((variable) => !isBlank(env, variable));
  if (filled.length === 0) return 'disabled';
  if (filled.length === variables.length) return 'enabled';

  const missing = variables.filter((variable) => isBlank(env, variable));
  throw new ConfigError(
    `The ${INTEGRATION_LABELS[name]} Integration is partly configured: ${missing.join(', ')} ` +
      `${missing.length === 1 ? 'is' : 'are'} blank. Set every variable of the block to enable it, ` +
      `or leave all of them blank to disable it.`,
  );
}

/** Hosts where a plaintext URL exposes the credential to nobody: the same machine, and only it. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * What a URL setting says about itself, for the two places the rule has to word its refusal: the two
 * values differ in where a good address comes from and in what the credential is, nothing else.
 */
interface CredentialUrlLabels {
  /** The advice after "is not a URL": where a valid value comes from and what one looks like. */
  readonly advice: string;
  /** What the request carries, e.g. "the calendar credential", in the plaintext refusal. */
  readonly secret: string;
}

const CALENDAR_URL: CredentialUrlLabels = {
  advice: 'Give the address of the CalDAV server, for example https://dav.example/dav.php.',
  secret: 'the calendar credential',
};

const EMAIL_ENDPOINT_URL: CredentialUrlLabels = {
  advice: `Give the address the email adapter posts to, for example ${DEFAULT_RESEND_BASE_URL}, or leave it empty for that default.`,
  secret: 'the API key',
};

/**
 * The credential rule, shared by the two URLs that carry one: https, or plaintext only to the same
 * machine. Anything else would put a password or an API key on the wire in the clear, which the spec
 * makes a startup error rather than a warning at request time. The caller has already trimmed the
 * value and decided it is not blank; each caller keeps the spelling it wants to store, so nothing here
 * returns a normalised URL for one of them to accidentally save.
 */
function checkCredentialUrl(variable: string, raw: string, labels: CredentialUrlLabels): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${variable} is not a URL: "${raw}". ${labels.advice}`);
  }

  if (url.protocol === 'https:') return;
  if (url.protocol !== 'http:') {
    throw new ConfigError(`${variable} must be an http or https URL, but its scheme is "${url.protocol}".`);
  }

  // URL.hostname keeps IPv6 addresses in brackets, e.g. "[::1]".
  const host = url.hostname.replace(/^\[(.+)\]$/, '$1').toLowerCase();
  if (LOOPBACK_HOSTS.has(host)) return;

  throw new ConfigError(
    `${variable} is plaintext http://${url.host}: ${labels.secret} must not travel unencrypted. ` +
      'Use an https:// URL, or a plaintext http:// only to a loopback host (localhost, 127.0.0.1, ::1), ' +
      'where there is no network between the process and the server.',
  );
}

/**
 * The email adapter's endpoint: Resend's own address unless it is overridden. The override is not part
 * of the email Integration — it has a default — but it still carries the API key, so the same plaintext
 * rule applies: https, or http only to the same machine, where a local stack's stub listens.
 */
function resolveResendBaseUrl(env: Env): string {
  const raw = value(env, 'RESEND_BASE_URL').replace(/\/+$/, '');
  if (raw === '') return DEFAULT_RESEND_BASE_URL;
  checkCredentialUrl('RESEND_BASE_URL', raw, EMAIL_ENDPOINT_URL);
  // The override is stored as it was written (minus trailing slashes), never as a normalised URL, so
  // the endpoint a stub is pointed at is the one the operator typed.
  return raw;
}

// Node happily accepts a typo'd timezone and silently uses the host zone, so the only way to know
// whether a zone is real is to ask the formatter to use it.
export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

function wholeNumber(env: Env, variable: string, fallback: number): number {
  if (isBlank(env, variable)) return fallback;
  const raw = value(env, variable);
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new ConfigError(`${variable} must be a whole number of 1 or more, but it is "${raw}".`);
  }
  return parsed;
}

/**
 * A cadence in minutes, which may be a fraction: 0.1 is six seconds. Whole minutes keep behaving exactly
 * as they did (15 is fifteen minutes), and the floor is the one documented bound — a value below it, or
 * one that is not a number at all, is refused rather than quietly rounded to something else.
 */
function cadenceInMinutes(env: Env, variable: string, fallback: number): number {
  if (isBlank(env, variable)) return fallback;
  const raw = value(env, variable);
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < MIN_REMINDER_INTERVAL_MINUTES) {
    throw new ConfigError(
      `${variable} must be a number of minutes of at least ${MIN_REMINDER_INTERVAL_MINUTES} ` +
        `(three seconds), but it is "${raw}". Use a whole number of minutes for a deployment, and a ` +
        'fraction such as 0.1 (six seconds) for a local stack.',
    );
  }
  return parsed;
}

/**
 * Validates an environment map and returns the configuration it describes, or throws a
 * ConfigError naming what is wrong. Nothing here reads process.env or touches the outside world.
 */
export function loadConfig(env: Env): Config {
  const nodeEnv = value(env, 'NODE_ENV');
  const production = nodeEnv === 'production';

  const jwtSecret = value(env, 'JWT_SECRET');
  const usingDefaultSecret = jwtSecret === '' || jwtSecret === DEFAULT_SECRET;
  if (production && usingDefaultSecret) {
    throw new ConfigError(
      'JWT_SECRET must be set to a long random value in production (it is empty or still the example value).',
    );
  }

  const integrations = Object.fromEntries(
    INTEGRATION_NAMES.map((name) => [name, integrationState(env, name)]),
  ) as Record<IntegrationName, IntegrationState>;

  if (production && integrations.googleCalendar === 'disabled' && integrations.baikal === 'disabled') {
    throw new ConfigError(
      'No calendar provider is configured: set a complete Google Calendar block ' +
        `(${CONFIG_GROUPS.googleCalendar.join(', ')}) or a complete Baikal block ` +
        `(${CONFIG_GROUPS.baikal.join(', ')}). A production clinic cannot start without a calendar.`,
    );
  }

  // A calendar credential over plaintext is a configuration error, not a warning at request time.
  if (integrations.baikal === 'enabled') checkCredentialUrl('BAIKAL_URL', value(env, 'BAIKAL_URL'), CALENDAR_URL);

  const clinicTimezone = isBlank(env, 'CLINIC_TIMEZONE') ? DEFAULT_CLINIC_TIMEZONE : value(env, 'CLINIC_TIMEZONE');
  if (!isValidTimeZone(clinicTimezone)) {
    throw new ConfigError(
      `CLINIC_TIMEZONE is not a time zone: "${clinicTimezone}". Use an IANA name such as ${DEFAULT_CLINIC_TIMEZONE}, ` +
        'or leave it empty for the default.',
    );
  }

  return {
    port: wholeNumber(env, 'PORT', DEFAULT_PORT),
    nodeEnv,
    production,
    databaseUrl: value(env, 'DATABASE_URL'),
    jwtSecret: usingDefaultSecret ? DEFAULT_SECRET : jwtSecret,
    usingDefaultSecret,
    jwtExpiresIn: '8h',
    clinicTimezone,
    publicOrigin: value(env, 'PUBLIC_ORIGIN'),
    googleCalendarId: value(env, 'GOOGLE_CALENDAR_ID'),
    googleCredentialsFile: value(env, 'GOOGLE_CREDENTIALS_FILE'),
    baikalUrl: value(env, 'BAIKAL_URL'),
    baikalUsername: value(env, 'BAIKAL_USERNAME'),
    baikalPassword: value(env, 'BAIKAL_PASSWORD'),
    baikalCalendarPath: value(env, 'BAIKAL_CALENDAR_PATH'),
    resendApiKey: value(env, 'RESEND_API_KEY'),
    // Only reached when the email Integration is disabled: an enabled one must set the sender.
    emailFrom: isBlank(env, 'EMAIL_FROM') ? DEFAULT_EMAIL_FROM : value(env, 'EMAIL_FROM'),
    resendBaseUrl: resolveResendBaseUrl(env),
    reminderIntervalMinutes: cadenceInMinutes(env, 'REMINDER_INTERVAL_MINUTES', DEFAULT_REMINDER_INTERVAL_MINUTES),
    reminderLookaheadHours: wholeNumber(env, 'REMINDER_LOOKAHEAD_HOURS', DEFAULT_REMINDER_LOOKAHEAD_HOURS),
    integrations,
  };
}

/**
 * The one block the operator reads at boot: which Integrations are enabled and which are not.
 * It reports state, never values — no key, no password, no connection string, no credential path.
 */
export function formatIntegrationSummary(settings: Pick<Config, 'integrations'>): string {
  const width = Math.max(...INTEGRATION_NAMES.map((name) => name.length));
  const lines = INTEGRATION_NAMES.map((name) => `  ${name.padEnd(width)}  ${settings.integrations[name]}`);
  return ['Integrations:', ...lines].join('\n');
}

// The process-wide settings. Loaded once, so every module sees the same validated object; a
// refused environment stops the process here, with the reason, instead of starting half-wired.
function loadProcessConfig(): Config {
  try {
    return loadConfig(process.env);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`\nConfiguration error: ${reason}\n`);
    process.exit(1);
  }
}

export const config: Config = loadProcessConfig();
