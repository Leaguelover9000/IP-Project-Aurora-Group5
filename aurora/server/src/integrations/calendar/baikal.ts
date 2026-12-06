// The Baikal (CalDAV) adapter: an appointment command translated into calendar objects on a
// self-hosted SabreDAV/Baikal server.
//
// The protocol, and why each part of it is here:
//
//   * create-once. A booking is a `PUT` with `If-None-Match: *`, so the server refuses to make a
//     second object for the same appointment. A 412 means "it is already there", which is success —
//     the object keeps the identity it already had, and this run updates its content under the ETag
//     rather than creating anything.
//   * identity-guarded writes. Updates and deletes carry the ETag recorded in Provider State as
//     `If-Match`, so they cannot overwrite or remove a version the adapter never read. A 412 there is
//     a stale ETag, and the recovery is: re-read the ETag, retry exactly once. A second refusal is a
//     normal provider failure — thrown, so the seam records `failed` with the reason and the command
//     stays due.
//   * a deterministic identity. The UID and the resource name both derive from the appointment id, so
//     a retry addresses the object it wrote, and the recorded identity is the resource path plus the
//     ETag (`{"path":"/calendars/aurora/default/aurora-appointment-42.ics","etag":"\"…\""}`) — both
//     of which fit in provider_states.external_identity with no schema change.
//   * no reminders and no invitations. The object carries one VEVENT and nothing else; the operator-
//     facing statement of that limitation is in server/.env.example.
//   * refusals that name the fix. A raw Sabre body is evidence, not advice: 401 means the value that
//     reached the process is not the value that works, so the message names the user and the
//     password's character count (never the password); 403 names the collection the account cannot
//     write; 404 names the configured BAIKAL_CALENDAR_PATH and the shape it has to have.
//
// Every call is time-boxed by the transport (caldav.ts), and nothing here swallows an error: the
// reason is what makes a broken provider distinguishable from a disabled one.
import { config } from '../../config.ts';
import { CALDAV_TIMEOUT_MS, fetchTransport, type CalDavRequest, type CalDavResponse, type CalDavTransport } from './caldav.ts';
import { buildEvent } from './ics.ts';
import type { AppointmentFacts, CalendarProvider } from './provider.ts';

/** The name this Calendar Binding is recorded under in Provider State. */
export const BAIKAL_PROVIDER = 'baikal';

const CALENDAR_CONTENT_TYPE = 'text/calendar; charset=utf-8';
const ETAG_PROPERTY_BODY =
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>';

/** What the adapter needs to update or delete an object later: where it is, and the ETag it has. */
export interface BaikalIdentity {
  /** The resource path on the server, including any prefix the server is mounted under. */
  readonly path: string;
  /** The ETag the server last reported, quoted as sent, or null when it is not known. */
  readonly etag: string | null;
}

/**
 * The identity as it is stored in provider_states.external_identity. JSON, because both halves have
 * to survive together and either may contain almost anything; it reads plainly in the admin view.
 */
export function encodeIdentity(identity: BaikalIdentity): string {
  return JSON.stringify({ path: identity.path, etag: identity.etag });
}

/**
 * Reads an identity back. A stored string that is not the encoded form is taken as a bare resource
 * path with no ETag — enough to delete the object, which is the case that matters.
 */
export function decodeIdentity(raw: string): BaikalIdentity {
  const text = raw.trim();
  if (!text) throw new Error('The Provider State for Baikal holds an empty identity.');

  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null) {
      const { path, etag } = parsed as { path?: unknown; etag?: unknown };
      if (typeof path === 'string' && path !== '') {
        return { path, etag: typeof etag === 'string' && etag !== '' ? etag : null };
      }
    }
  } catch {
    // Not the encoded form: fall through to the bare-path reading below.
  }
  return { path: text, etag: null };
}

/** Joins path segments into one absolute path, without doubling or dropping the slashes. */
function joinPath(...segments: readonly string[]): string {
  const joined = segments
    .map((segment) => segment.trim().replace(/^\/+|\/+$/g, ''))
    .filter((segment) => segment !== '')
    .join('/');
  return `/${joined}`;
}

/**
 * The resource path of one appointment's calendar object: derived from the appointment id, so the
 * same appointment always names the same object and a retry cannot create a second one.
 */
export function objectPath(calendarPath: string, appointmentId: number): string {
  return joinPath(calendarPath, `aurora-appointment-${appointmentId}.ics`);
}

export interface BaikalSettings {
  /** Address of the CalDAV server, e.g. https://dav.example/dav.php. */
  readonly url: string;
  readonly username: string;
  readonly password: string;
  /** The calendar collection, as a path on that server, e.g. calendars/aurora/default. */
  readonly calendarPath: string;
  /** The zone the appointment's stored date and times are wall-clock values in. */
  readonly clinicTimezone: string;
}

export interface BaikalProviderOptions extends Partial<BaikalSettings> {
  /** Where requests go. Tests inject the in-memory fake; the app leaves this out. */
  readonly transport?: CalDavTransport;
  /** How long one call may take. Default: CALDAV_TIMEOUT_MS. */
  readonly timeoutMs?: number;
  /** The clock DTSTAMP comes from. Injected in tests so the payload is predictable. */
  readonly now?: () => Date;
}

// The process-wide transport override. The app never sets this: it exists so a test can drive the
// adapter the registry actually built (configuredProviders) without a socket.
let injectedTransport: CalDavTransport | null = null;

/** Replaces the transport every Baikal adapter uses. Tests only; pass null to restore fetch. */
export function useCalDavTransport(transport: CalDavTransport | null): void {
  injectedTransport = transport;
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

/** A status that means "the object is not there", which for a delete is the outcome asked for. */
function isGone(status: number): boolean {
  return status === 200 || status === 202 || status === 204 || status === 404 || status === 410;
}

function decodeXmlText(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** An ETag as a header value: quoted, unless the server already quoted it (or marked it weak). */
function quoteEtag(raw: string): string {
  return raw.startsWith('"') || raw.startsWith('W/') ? raw : `"${raw}"`;
}

/**
 * The ETag a write's own response reported, as an If-Match value — or null when it reported none that
 * can be used. A header can be absent, blank, or unquoted (a server, or a proxy in front of one, is free
 * to send any of the three), and all three mean the same thing here: this response did not say what
 * identity the object now has.
 */
function usableEtag(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  return trimmed === '' ? null : quoteEtag(trimmed);
}

/**
 * The facts about the configuration a refusal may state — never the password, only how long it is.
 * These are the settings the adapter was built from, so a message names what that process actually
 * holds rather than what the operator believes they deployed.
 */
interface RefusalContext {
  readonly username: string;
  /** The password's length in characters: the one fact about it a message may carry. */
  readonly passwordLength: number;
  /** The collection as BAIKAL_CALENDAR_PATH holds it, before the URL's prefix is joined on. */
  readonly calendarPath: string;
}

/**
 * The second half of a refusal: what to do about it, per status — the part that names the variable.
 *
 * Three raw Sabre bodies in a row (404, then 401) is what a misconfigured deployment actually looks
 * like: correct, verbatim, and useless, because a body says what happened and not what to fix. A 401
 * in particular means the value that reached the process is not the value that works, and the only
 * thing that tells an operator which of the usual manglings happened is comparing lengths. So the
 * length is stated and the secret is not: nothing here may print the password, any part of it, or the
 * Authorization header that carries both.
 */
function adviceFor(status: number, context: RefusalContext): string | null {
  switch (status) {
    case 401:
      return (
        `Baikal refused the credentials (401) for user "${context.username}" with a ` +
        `${context.passwordLength}-character password, so the value the app holds is not the one that ` +
        'works. Check BAIKAL_USERNAME and BAIKAL_PASSWORD in the environment it actually runs with: ' +
        'an unexpanded $, a value truncated at #, surrounding quotes and a trailing space are the ' +
        'usual causes.'
      );
    case 403:
      return (
        `The credentials were accepted, so this is a permission problem rather than a wrong password: ` +
        `the account "${context.username}" is not allowed to write in the collection ` +
        `"${context.calendarPath}". Give that account write access to that calendar — in Baikal, the ` +
        'calendar\'s sharing settings — and check BAIKAL_CALENDAR_PATH names a calendar it was given ' +
        'write access to.'
      );
    case 404:
      return (
        `No collection exists at BAIKAL_CALENDAR_PATH "${context.calendarPath}", so there is nowhere ` +
        'to write. That path must name the calendar collection itself, shaped ' +
        'calendars/<username>/<calendar> (for example calendars/aurora/default), below the address ' +
        'BAIKAL_URL points at — Baikal\'s own prefix is /dav.php. A 404 on a write means the ' +
        'collection is missing, not the object: the object is created inside it.'
      );
    default:
      // 412 keeps its own handling (the stale-ETag recovery above), and anything else is a status
      // nothing here can advise on: the evidence speaks for itself.
      return null;
  }
}

/**
 * What went wrong, in a form an operator can act on — and never the credential. A pure function of
 * what it is told: the session hands it the settings, so the advice names the same values the failed
 * call was made with.
 */
function refusal(method: string, path: string, response: CalDavResponse, context: RefusalContext): Error {
  const detail = response.body.replace(/\s+/g, ' ').trim().slice(0, 200);
  const said = `Baikal answered ${response.status} to ${method} ${path}${detail ? `: ${detail}` : ''}`;
  const advice = adviceFor(response.status, context);
  return new Error(advice === null ? said : `${said}. ${advice}`);
}

/**
 * One adapter's connection: the settings it resolved, the headers every call carries, and the protocol
 * steps the appointment commands and the test console's probes both need. Each step is written once,
 * here, so a probe cannot drift from an appointment and the file stays the only place that knows
 * CalDAV.
 */
interface BaikalSession {
  /** The calendar collection's absolute path on the server, the URL's prefix included. */
  readonly calendarPath: string;
  /** The zone the appointment's stored date and times are wall-clock values in. */
  readonly clinicTimezone: string;
  readonly authHeaders: Readonly<Record<string, string>>;
  /**
   * What a refusal says about this session's own configuration: it is built here, from the settings the
   * session was built from, so the advice names the values the failed call actually carried. Every
   * refusal goes through here, which is what keeps the password out of them — only its length is said.
   */
  refuse(method: string, path: string, response: CalDavResponse): Error;
  send(request: CalDavRequest): Promise<CalDavResponse>;
  urlOf(path: string): string;
  /** The ETag the server currently reports for a resource, or null when the resource is not there. */
  readEtag(path: string): Promise<string | null>;
  /** The identity a write just produced, as the encoded form stored outside. */
  writtenIdentity(path: string, response: CalDavResponse): Promise<string>;
  /** A `PUT` guarded by an ETag, with one re-read-and-retry when the server calls that ETag stale. */
  putGuarded(url: string, path: string, etag: string, body: string): Promise<CalDavResponse>;
  /** The `DELETE` every removal uses, with the same one-retry recovery. */
  remove(identity: string): Promise<void>;
}

function baikalSession(options: BaikalProviderOptions = {}): BaikalSession {
  const settings: BaikalSettings = {
    url: options.url ?? config.baikalUrl,
    username: options.username ?? config.baikalUsername,
    password: options.password ?? config.baikalPassword,
    calendarPath: options.calendarPath ?? config.baikalCalendarPath,
    clinicTimezone: options.clinicTimezone ?? config.clinicTimezone,
  };

  const base = new URL(settings.url);
  // A server mounted under a prefix (Baikal's own is /dav.php) keeps that prefix in every resource
  // path, so a recorded identity stays correct however the URL is written in configuration.
  const prefix = base.pathname.replace(/\/+$/, '');
  const authorization = `Basic ${Buffer.from(`${settings.username}:${settings.password}`).toString('base64')}`;
  const authHeaders = { Authorization: authorization };

  // The password is measured, never shown: its character count is the number an operator compares
  // against the password they think they set, and it is not a disclosure.
  const refusalContext: RefusalContext = {
    username: settings.username,
    passwordLength: [...settings.password].length,
    calendarPath: settings.calendarPath,
  };
  const refuse = (method: string, path: string, response: CalDavResponse): Error =>
    refusal(method, path, response, refusalContext);

  function send(request: CalDavRequest): Promise<CalDavResponse> {
    const transport =
      options.transport ?? injectedTransport ?? fetchTransport({ timeoutMs: options.timeoutMs ?? CALDAV_TIMEOUT_MS });
    return transport(request);
  }

  const urlOf = (path: string) => `${base.origin}${path}`;

  async function readEtag(path: string): Promise<string | null> {
    const response = await send({
      method: 'PROPFIND',
      url: urlOf(path),
      headers: { ...authHeaders, Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
      body: ETAG_PROPERTY_BODY,
    });
    if (response.status === 404) return null;
    if (response.status !== 207 && response.status !== 200) throw refuse('PROPFIND', path, response);

    const match = /<[^>]*getetag[^>]*>([^<]*)<\/[^>]*getetag>/i.exec(response.body);
    const etag = decodeXmlText(match?.[1]?.trim() ?? '');
    if (!etag) throw new Error(`Baikal did not report an ETag for ${path} (PROPFIND ${response.status}).`);
    return quoteEtag(etag);
  }

  /**
   * The identity a write just produced: the resource path, and the ETag the server reports for it.
   *
   * The write's own response is preferred, but it is not always usable — a server, or a proxy in front
   * of one, may answer with no ETag header, a blank one, or an unquoted one — so an unusable ETag is not
   * a failure: the object exists, and one PROPFIND asks it what its identity is. Only when that re-read
   * produces no ETag either does the write fail, because recording `failed` for an object that does
   * exist is how an event gets stranded: the next removal settles the row to `deleted` without ever
   * asking the provider to delete anything.
   */
  async function writtenIdentity(path: string, response: CalDavResponse): Promise<string> {
    const etag = usableEtag(response.etag) ?? (await readEtag(path));
    if (!etag) {
      throw new Error(`Baikal accepted ${path} (PUT ${response.status}) but reported no ETag for it.`);
    }
    return encodeIdentity({ path, etag });
  }

  async function putGuarded(url: string, path: string, etag: string, body: string): Promise<CalDavResponse> {
    const first = await send({
      method: 'PUT',
      url,
      headers: { ...authHeaders, 'Content-Type': CALENDAR_CONTENT_TYPE, 'If-Match': etag },
      body,
    });
    if (first.status !== 412) {
      if (!isSuccess(first.status)) throw refuse('PUT', path, first);
      return first;
    }

    const reread = await readEtag(path);
    if (reread === null) throw new Error(`Baikal reported ${path} missing while it was being updated.`);

    const retried = await send({
      method: 'PUT',
      url,
      headers: { ...authHeaders, 'Content-Type': CALENDAR_CONTENT_TYPE, 'If-Match': reread },
      body,
    });
    if (retried.status === 412) {
      throw new Error(`Baikal refused the update of ${path} twice as stale (If-Match ${reread}).`);
    }
    if (!isSuccess(retried.status)) throw refuse('PUT', path, retried);
    return retried;
  }

  async function remove(identity: string): Promise<void> {
    const { path, etag } = decodeIdentity(identity);
    const url = urlOf(path);

    const first = await send({
      method: 'DELETE',
      url,
      headers: { ...authHeaders, ...(etag ? { 'If-Match': etag } : {}) },
      body: null,
    });
    if (isGone(first.status)) return;
    if (first.status !== 412) throw refuse('DELETE', path, first);

    // The ETag went stale: read the current one and retry exactly once. If the object is gone, the
    // delete has achieved what it was asked to do.
    const reread = await readEtag(path);
    if (reread === null) return;

    const retried = await send({
      method: 'DELETE',
      url,
      headers: { ...authHeaders, 'If-Match': reread },
      body: null,
    });
    if (isGone(retried.status)) return;
    if (retried.status === 412) {
      throw new Error(`Baikal refused the delete of ${path} twice as stale (If-Match ${reread}).`);
    }
    throw refuse('DELETE', path, retried);
  }

  return {
    calendarPath: joinPath(prefix, settings.calendarPath),
    clinicTimezone: settings.clinicTimezone,
    authHeaders,
    refuse,
    send,
    urlOf,
    readEtag,
    writtenIdentity,
    putGuarded,
    remove,
  };
}

export function baikalCalendarProvider(options: BaikalProviderOptions = {}): CalendarProvider {
  const session = baikalSession(options);
  const now = options.now ?? (() => new Date());

  return {
    name: BAIKAL_PROVIDER,

    async create(appointment: AppointmentFacts): Promise<string> {
      const path = objectPath(session.calendarPath, appointment.appointmentId);
      const url = session.urlOf(path);
      const body = buildEvent(appointment, { clinicTimezone: session.clinicTimezone, now: now() });

      const created = await session.send({
        method: 'PUT',
        url,
        headers: { ...session.authHeaders, 'Content-Type': CALENDAR_CONTENT_TYPE, 'If-None-Match': '*' },
        body,
      });

      if (isSuccess(created.status)) return await session.writtenIdentity(path, created);
      if (created.status !== 412) throw session.refuse('PUT', path, created);

      // 412 on "must not already exist": this appointment already has its object, so this run is a
      // retry. Keep the one object and bring it up to date under the ETag it already has.
      const existing = await session.readEtag(path);
      if (existing === null) {
        throw new Error(`Baikal refused ${path} as already existing, then reported it missing.`);
      }
      return await session.writtenIdentity(path, await session.putGuarded(url, path, existing, body));
    },

    remove: (identity) => session.remove(identity),
  };
}

/**
 * The resource name of one probe's calendar object: derived from the probe id, so a retried write of
 * the same probe addresses the object it already made.
 */
export function probeResourceName(probeId: number): string {
  return `aurora-probe-${probeId}.ics`;
}

/** What the test console needs of the adapter: write one object under its own name, then remove it. */
export interface BaikalProbeWriter {
  /** Writes the probe's object and returns the stored identity (path + ETag, encoded). */
  write(probeId: number, ics: string): Promise<string>;
  /** Removes an object by its encoded identity, recovering a stale ETag exactly as an appointment does. */
  remove(identity: string): Promise<void>;
}

/**
 * The adapter's protocol applied to an object that is not an appointment. It is the same `PUT` /
 * `If-None-Match: *` / ETag-guarded `DELETE` the appointment path uses, because the probe exists to
 * prove that path's credentials and permissions work — a second, simpler write would prove less.
 */
export function baikalProbeWriter(options: BaikalProviderOptions = {}): BaikalProbeWriter {
  const session = baikalSession(options);

  return {
    async write(probeId: number, ics: string): Promise<string> {
      const path = joinPath(session.calendarPath, probeResourceName(probeId));
      const url = session.urlOf(path);

      const created = await session.send({
        method: 'PUT',
        url,
        headers: { ...session.authHeaders, 'Content-Type': CALENDAR_CONTENT_TYPE, 'If-None-Match': '*' },
        body: ics,
      });
      if (isSuccess(created.status)) return await session.writtenIdentity(path, created);
      if (created.status !== 412) throw session.refuse('PUT', path, created);

      // The id is fresh, so an existing object can only be an earlier attempt of this same probe: its
      // object is the one to keep, brought up to date under the ETag it already has.
      const existing = await session.readEtag(path);
      if (existing === null) {
        throw new Error(`Baikal refused ${path} as already existing, then reported it missing.`);
      }
      return await session.writtenIdentity(path, await session.putGuarded(url, path, existing, ics));
    },

    remove: (identity) => session.remove(identity),
  };
}
