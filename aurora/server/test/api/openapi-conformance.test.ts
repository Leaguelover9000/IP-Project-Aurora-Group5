// S7 (OpenAPI conformance) — the seam that keeps the authored document true.
//
// What is checked, and why each direction exists:
//
//   1. the document is an OpenAPI 3.1 description of the /api surface,
//   2. a mounted route that is not documented (unless its module is on the not-yet-documented list),
//   3. that the not-yet-documented list still earns its place, so it can only shrink,
//   4. a documented route that is no longer mounted,
//   5. the status codes the document promises against the codes the handlers can produce,
//   6. the rules this API holds every documented response to (no 500, no 405, no framework 400),
//   7. every operation's authentication scheme and required roles,
//   8. the two artifacts are served, public, and are the committed document,
//   9. the two behaviours the document's prose claims: no 405, and a framework-level 400.
//
// How the mounted routes are enumerated — this is the mechanism everything above rests on.
//
// Express 5 removed `app._router`; the application's root router is now the public `app.router`
// getter, and the router package it uses (the same one Express depends on) exposes
// `router.listRoutes()`, which is documented as "the routes and mounted routers registered on this
// router". It returns one entry per registered path, `{ path, methods, router }`, where `methods`
// holds the registered verbs (plus the implicit HEAD that Express adds to every GET) and `router`
// is the mounted child router — recursively walkable. Plain middleware (cors, express.json, the
// static handler, the error handler) is not listed, which is exactly the distinction the test needs.
//
// So the walk is: `app.router.listRoutes()`, and for each entry either record its full path and
// methods, or recurse into the mounted router with the mount prefix prepended. Three normalisations
// keep the comparison about the API rather than about spelling:
//
//   * a trailing slash is dropped, because a router's own `/` mounts as `/api/health/` while the
//     document writes `/api/health`;
//   * every parameter becomes `:param` on both sides: Express names them with a colon in the mounted
//     router (`/api/appointments/:id/providers`) while an OpenAPI path template names them with braces
//     (`/api/appointments/{id}/providers`), and `/api/appointments/{appointmentId}/providers` is the
//     same route too. Comparing the two spellings literally would report every parameterised route as
//     missing from the document and every parameterised operation as fiction — the opposite of true;
//   * HEAD is dropped, because Express adds it to every GET route implicitly. Documenting it would
//     be noise; a client that GETs can HEAD.
//
// The document is hand-authored (openapi/openapi.json) and read from disk exactly as it is served:
// route handlers parse bodies by hand, so generating the document would first need a validation
// refactor that is explicitly out of scope. This file therefore holds the *independent* expectation
// (the status-code table below, read off the route modules) and compares it with what the document
// says. When a handler changes, one of the two is wrong and the test says which line to look at.
//
// The test needs no database: it asserts wiring, not data. Settings are put in place before the app
// is imported, the same way harness.ts does it, so a developer's server/.env cannot leak into the
// run — and nothing here sends a request that would reach a handler touching the database.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supertest from 'supertest';
import type { Express } from 'express';
import { UNDOCUMENTED_MODULES } from '../../src/openapi/undocumented.ts';

// ---- the two committed artifacts ---------------------------------------------------------------

const serverRoot = path.resolve(import.meta.dirname, '../..');
const documentFile = path.join(serverRoot, 'openapi/openapi.json');

// ---- the document, as a shape this file can read ------------------------------------------------

interface ResponseObject {
  description?: string;
  content?: Record<string, { schema?: { $ref?: string }; example?: unknown }>;
}

interface OperationObject {
  summary?: string;
  description?: string;
  security?: Array<Record<string, string[]>>;
  'x-required-roles'?: string[];
  parameters?: Array<{ name: string; in: string }>;
  requestBody?: { required?: boolean; content?: Record<string, unknown> };
  responses: Record<string, ResponseObject>;
}

interface ApiDocument {
  openapi: string;
  info: { title: string; version: string; description?: string };
  tags?: Array<{ name: string; description?: string }>;
  paths: Record<string, Record<string, OperationObject | undefined>>;
  components?: {
    securitySchemes?: Record<string, { type?: string; scheme?: string; bearerFormat?: string }>;
    schemas?: Record<string, { required?: string[]; properties?: Record<string, unknown> }>;
  };
}

const document: ApiDocument = JSON.parse(fs.readFileSync(documentFile, 'utf8'));
const documentOperations = new Map<string, OperationObject>();

// OpenAPI keys a path item's operations by lowercase verb. Anything else in a path item (`parameters`,
// `summary`, a vendor extension) is not an operation and is skipped rather than mistaken for one.
const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'];

for (const [documentedPath, item] of Object.entries(document.paths)) {
  for (const [method, operation] of Object.entries(item)) {
    if (!HTTP_METHODS.includes(method)) continue;
    // An operation without responses cannot be described; the rules test reports it rather than
    // hiding it behind a crash here.
    if (!operation) continue;
    documentOperations.set(routeKey(method.toUpperCase(), documentedPath), operation);
  }
}

// ---- the environment the app is imported into ---------------------------------------------------
//
// Blank Integrations and no database URL: config accepts that (only a *partly* configured block is a
// hard error, and the production no-calendar rule does not apply to NODE_ENV=test), the pool is
// created but never asked anything, and no secret from a developer's .env is read.
process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'aurora-openapi-conformance-secret';
for (const variable of [
  'GOOGLE_CALENDAR_ID',
  'GOOGLE_CREDENTIALS_FILE',
  'BAIKAL_URL',
  'BAIKAL_USERNAME',
  'BAIKAL_PASSWORD',
  'BAIKAL_CALENDAR_PATH',
  'RESEND_API_KEY',
  'EMAIL_FROM',
]) {
  process.env[variable] = '';
}

const { app } = await import('../../src/app.ts');
const { pool } = await import('../../src/db/index.ts');
after(async () => {
  await pool.end();
});
const request = supertest(app);

// ---- enumerating what is actually mounted -------------------------------------------------------

interface MountedRouter {
  listRoutes(): ListEntry[];
}

interface ListEntry {
  path: string | RegExp;
  methods?: string[];
  router?: MountedRouter;
}

interface MountedRoute {
  method: string;
  path: string;
}

/** Express 5's supported view of the router tree: `app.router` plus `router.listRoutes()`. */
function mountedRoutes(application: Express): MountedRoute[] {
  const root = (application as unknown as { router: MountedRouter }).router;
  const routes: MountedRoute[] = [];

  const walk = (router: MountedRouter, prefix: string): void => {
    for (const entry of router.listRoutes()) {
      if (typeof entry.path !== 'string') {
        // Every mount in this app is a literal path. A RegExp mount would need its own expansion
        // rule, and silently skipping it would hide routes — so the walk refuses instead.
        throw new Error(`The route walker cannot expand a RegExp mount: ${String(entry.path)}`);
      }
      const mounted = joinPath(prefix, entry.path);
      if (entry.router) {
        walk(entry.router, mounted);
        continue;
      }
      for (const method of entry.methods ?? []) {
        if (method === '*') {
          // `.all()` registers every verb; no module uses it today. Expand when one does.
          throw new Error(`The route walker cannot expand an .all() handler on ${mounted}`);
        }
        const verb = method.toUpperCase();
        if (verb === 'HEAD') continue; // implicit on every GET route; not part of the contract
        routes.push({ method: verb, path: mounted });
      }
    }
  };

  walk(root, '');
  return routes;
}

/** Joins a mount prefix and a child path, dropping the double slash a child `/` would produce. */
function joinPath(prefix: string, child: string): string {
  const joined = `${prefix}${child.startsWith('/') ? '' : '/'}${child}`;
  return canonical(joined);
}

/**
 * `/api/health/` → `/api/health`; `{patientId}`, `:appointmentId` and `:id` → `:param`. A path's literal
 * segments are untouched, so two routes stay distinct unless their shape really is the same.
 */
function canonical(routePath: string): string {
  const withoutTrailingSlash = routePath.length > 1 ? routePath.replace(/\/+$/, '') : routePath;
  return withoutTrailingSlash
    .replace(/\{[A-Za-z0-9_]+\}/g, ':param') // the document's brace template
    .replace(/:([A-Za-z0-9_]+)/g, ':param'); // the mounted router's named parameter
}

function routeKey(method: string, routePath: string): string {
  return `${method.toUpperCase()} ${canonical(routePath)}`;
}

const mounted = mountedRoutes(app);
const mountedKeys = new Set(mounted.map((route) => routeKey(route.method, route.path)));

/**
 * The not-yet-documented module a mounted route belongs to, by longest matching prefix: a route is
 * exempt only because of the module it is in, never because it happens to look like one.
 */
function gapFor(routePath: string): (typeof UNDOCUMENTED_MODULES)[number] | undefined {
  return [...UNDOCUMENTED_MODULES]
    .filter((entry) => routePath === entry.prefix || routePath.startsWith(`${entry.prefix}/`))
    .sort((a, b) => b.prefix.length - a.prefix.length)[0];
}

// ---- the independent expectation: the status codes each documented handler can produce -------------
//
// Written from the route modules (and the shared middleware), not copied from the document. Only
// documented operations appear here: for a module on the gap list there is nothing to compare yet,
// which is exactly the honest limitation the list records.
//
// What is deliberately absent from every list below, because it is framework-level and not part of
// any endpoint's contract:
//   * 500 — the error handler's fallback, reachable from every handler. Documenting it per operation
//     would read as a promise that the operation fails.
//   * 400 `Invalid JSON` — the body parser, before any handler. A 400 in a list below therefore always
//     means the handler validated its input, and the rules test requires such an operation to declare
//     the input it validated (a request body, or the query parameters of a filtering GET).
//   * 405 — the app never emits it; an unimplemented method is the catch-all 404 (asserted below).
//
// A signature here is written the way the document writes a path, `{id}`, because that is the natural
// way to read it. The comparison normalises both sides through routeKey(), exactly as the drift tests
// do, so `:id` and `{id}` are one route here too.
const PRODUCIBLE_STATUS_CODES: Record<string, readonly number[]> = {
  // Public artifacts: a file read at import, sent as-is. Nothing to validate, nothing to miss.
  'GET /api/openapi.json': [200],
  'GET /api/docs': [200],
  // 200 when a SELECT 1 answers, 503 when it does not; a failing Integration never changes the code.
  'GET /api/health': [200, 503],
  // The handler validates name/email/password (400); a duplicate email is the error handler's 23505
  // mapping (409).
  'POST /api/auth/register': [201, 400, 409],
  // Missing credentials (400), wrong credentials (401), a switched-off account (403).
  'POST /api/auth/login': [200, 400, 401, 403],
  // The token checks produce 401; the user row can be gone (404).
  'GET /api/auth/me': [200, 401, 404],
  // Name and phone validation (400), then the token check (401).
  'PUT /api/auth/me': [200, 400, 401],

  // ---- clinical modules (ticket 14) ----------------------------------------------------------
  //
  // Read off the five route modules and the shared middleware, operation by operation. The pattern
  // throughout: 401 from `auth`; 403 from `role()` or from a handler's own ownership/record check;
  // 404 from `toId()` (a malformed id is a missing record, never a 400) or from a look-up miss; 400
  // only where the handler validates a value it was given; 409 where the state refuses the change.

  // patients
  // One SELECT over the active patient accounts; nothing to reject.
  'GET /api/patients': [200, 401, 403],
  // Name/email/password validation (400); the unique email is the error handler's 23505 mapping (409).
  'POST /api/patients': [201, 400, 401, 403, 409],

  // dentists
  // The join and the list; nothing to validate.
  'GET /api/dentists': [200, 401],
  // A date that does not exist (400); `toId` or an unknown dentist (404). Any signed-in role passes.
  'GET /api/dentists/{id}/schedule': [200, 400, 401, 404],
  // Name/email/password validation (400), the admin guard (403), the unique email (409).
  'POST /api/dentists': [201, 400, 401, 403, 409],
  // The same validation, `toId`/look-up (404), and moving the email onto another account (409).
  'PUT /api/dentists/{id}': [200, 400, 401, 403, 404, 409],
  // The handler's own refusal while active appointments exist (409); `toId`/look-up (404).
  'DELETE /api/dentists/{id}': [200, 401, 403, 404, 409],

  // schedules
  // The dentist's own slots; the role guard is the only refusal.
  'GET /api/schedules/me': [200, 401, 403],
  // Seven handler validations (400), `toId`/unknown dentist (404), an overlapping slot (409).
  'POST /api/schedules': [201, 400, 401, 403, 404, 409],
  // `toId`/look-up (404), not your slot (403), the slot is booked (409).
  'DELETE /api/schedules/{id}': [200, 401, 403, 404, 409],

  // appointments
  // Staff listing: a bad `status` or `date` filter is the handler's own 400; the dentist scoping is
  // data visibility, not a refusal.
  'GET /api/appointments': [200, 400, 401, 403],
  // Book: missing ids or a past slot (400), slot/service/patient missing (404), slot taken (409).
  'POST /api/appointments': [201, 400, 401, 403, 404, 409],
  // The patient's own list.
  'GET /api/appointments/me': [200, 401, 403],
  // Someone else's appointment is a 404 on purpose, so an id cannot be probed; the status can refuse (409).
  'PATCH /api/appointments/{id}/attend': [200, 401, 403, 404, 409],
  // Not your appointment (403), missing (404), a status that cannot be cancelled (409).
  'PATCH /api/appointments/{id}/cancel': [200, 401, 403, 404, 409],
  // The provider rows; a dentist may only read their own appointment (403), a missing one is 404.
  'GET /api/appointments/{id}/providers': [200, 401, 403, 404],
  // An unknown target status (400), the per-status role rule and the dentist's own-appointment rule
  // (both 403), a missing appointment (404), an illegal transition or an off-day check-in (409).
  'PATCH /api/appointments/{id}/status': [200, 400, 401, 403, 404, 409],

  // records
  // The records index; the role guard is the only refusal.
  'GET /api/records': [200, 401, 403],
  // The follow-up list; the role guard is the only refusal.
  'GET /api/records/follow-ups': [200, 401, 403],
  // Any signed-in role, narrowed inside `openRecord`: a patient's other record and a dentist's unseen
  // patient are 403; `toId` or a non-patient account is 404.
  'GET /api/records/{patientId}': [200, 401, 403, 404],
  // Five field validations (400), the record-access rules (403), `toId`/non-patient (404).
  'PUT /api/records/{patientId}': [200, 400, 401, 403, 404],
  // A tooth, a condition and a surface letter (400); record access (403); the patient (404).
  'POST /api/records/{patientId}/teeth/{tooth}': [201, 400, 401, 403, 404],
  // Diagnosis, item count and tooth (400), an unknown service (404), record access (403).
  'POST /api/records/{patientId}/plans': [201, 400, 401, 403, 404],
  // The decision and its note (400), record access for the plan's patient (403), the plan or its
  // patient missing (404), a plan already decided (409).
  'PATCH /api/records/plans/{planId}/decision': [200, 400, 401, 403, 404, 409],
  // `toId`/look-up (404), a plan another dentist proposed (403), an approved or completed plan (409).
  'DELETE /api/records/plans/{planId}': [200, 401, 403, 404, 409],
  // The visit fields and the material quantities (400); record access, another dentist's appointment
  // and a non-patient id (403/404); a cancelled appointment, a plan item not from an approved plan or
  // already done, and stock that runs out (409).
  'POST /api/records/{patientId}/treatments': [201, 400, 401, 403, 404, 409],
  // The same field validation (400), another dentist's visit (403), `toId`/look-up (404).
  'PUT /api/records/treatments/{id}': [200, 400, 401, 403, 404],
  // The same ownership rule as correcting it; a deleted visit needs no other state.
  'DELETE /api/records/treatments/{id}': [200, 401, 403, 404],
};

/** `GET /api/records/{id}` → `GET /api/records/:param`, the same key the document is read into. */
function expectationKey(signature: string): string {
  const [method, ...route] = signature.split(' ');
  return routeKey(method, route.join(' '));
}

const expectations = new Map(
  Object.entries(PRODUCIBLE_STATUS_CODES).map(([signature, codes]) => [expectationKey(signature), codes]),
);

const ROLES = ['patient', 'dentist', 'admin', 'receptionist', 'assistant'];

// ---- 0. the document is what it claims to be ----------------------------------------------------

test('the document is an OpenAPI 3.1 description of the /api surface', () => {
  assert.match(document.openapi, /^3\.1\./, 'openapi must be a 3.1 version; the schemas use 3.1 nullability');
  assert.ok(document.info?.title, 'info.title must be set');
  assert.ok(document.info?.version, 'info.version must be set');
  assert.ok(document.paths && Object.keys(document.paths).length > 0, 'the document must describe at least one path');
  for (const documentedPath of Object.keys(document.paths)) {
    assert.ok(documentedPath.startsWith('/api/'), `${documentedPath} is outside the /api surface this document covers`);
  }
});

// ---- 2, 3 and 4. route/document drift, in both directions, and the gap that must shrink ----------

test('a mounted route is documented, or its module is on the not-yet-documented list', () => {
  const missing: MountedRoute[] = [];

  for (const route of mounted) {
    const key = routeKey(route.method, route.path);
    if (documentOperations.has(key)) continue;
    if (!gapFor(route.path)) missing.push(route);
  }

  const detail = missing
    .map((route) => `${route.method} ${route.path}`)
    .sort()
    .join('\n  ');
  assert.equal(
    missing.length,
    0,
    `The app mounts these routes but openapi/openapi.json does not document them:\n  ${detail}\n` +
      'Document them, or — if the whole module belongs to ticket 14/15 — add it to src/openapi/undocumented.ts.',
  );
});

test('the not-yet-documented list still earns its place, and cannot widen silently', () => {
  const prefixes = new Set<string>();

  for (const entry of UNDOCUMENTED_MODULES) {
    assert.match(entry.prefix, /^\/api\/[a-z]+$/, `${entry.module}: a prefix is a mount under /api, not a pattern`);
    assert.ok(!prefixes.has(entry.prefix), `${entry.module}: ${entry.prefix} is listed twice`);
    prefixes.add(entry.prefix);

    assert.ok(
      fs.existsSync(path.join(serverRoot, entry.source)),
      `${entry.module}: ${entry.source} does not exist, so the entry points at nothing`,
    );

    const routesInModule = mounted.filter(
      (route) => route.path === entry.prefix || route.path.startsWith(`${entry.prefix}/`),
    );
    assert.ok(
      routesInModule.length > 0,
      `${entry.module}: nothing is mounted under ${entry.prefix}. Delete the entry from src/openapi/undocumented.ts.`,
    );

    // The count is the tripwire that makes a new route in an undocumented module a decision rather
    // than a silent widening: document the route, then either lower the count or delete the entry.
    assert.equal(
      routesInModule.length,
      entry.routes,
      `${entry.module}: ${entry.prefix} mounts ${routesInModule.length} routes now, but the not-yet-documented ` +
        `list says ${entry.routes}. Document the new or removed route, then update the count (or delete the entry).`,
    );

    const stillUndocumented = routesInModule.filter(
      (route) => !documentOperations.has(routeKey(route.method, route.path)),
    );
    assert.ok(
      stillUndocumented.length > 0,
      `${entry.module}: every route under ${entry.prefix} is documented now, so the entry is stale. ` +
        'Delete it from src/openapi/undocumented.ts — a module cannot stay exempt once it has been documented.',
    );
  }
});

test('a documented operation is still mounted', () => {
  const fiction = [...documentOperations.keys()].filter((key) => !mountedKeys.has(key)).sort();
  assert.deepEqual(
    fiction,
    [],
    'openapi/openapi.json documents operations the app no longer mounts:\n  ' +
      `${fiction.join('\n  ')}\n` +
      'Remove them from the document, or fix the route — a documented route that does not exist is fiction.',
  );
});

test('a parameterised path is compared by its shape, not by its spelling', () => {
  // Express names a parameter with a colon in the mounted router; an OpenAPI path template names it
  // with braces. Both spellings are the same route, and the many parameterised clinical operations
  // depend on the comparison saying so. If it did not, documenting a route correctly would make the
  // drift tests report that correct spelling as missing *and* as fiction.
  assert.equal(
    routeKey('GET', '/api/appointments/{id}/providers'),
    routeKey('GET', '/api/appointments/:id/providers'),
    'the document writes {id}, the router writes :id — routeKey must treat them as one route',
  );
  assert.ok(
    mountedKeys.has(routeKey('GET', '/api/appointments/{id}/providers')),
    'the brace spelling must match the mounted GET /api/appointments/:id/providers',
  );
  assert.ok(
    documentOperations.has(routeKey('GET', '/api/appointments/{id}/providers')),
    'GET /api/appointments/{id}/providers must be documented: it is the route that proves the match',
  );

  // Normalising the parameter must not normalise away a literal segment: a genuinely different path
  // is still a different path, and is still reported as fiction / as missing.
  assert.equal(mountedKeys.has(routeKey('GET', '/api/appointments/{id}/reminders')), false);
  assert.equal(mountedKeys.has(routeKey('GET', '/api/appointment/{id}/providers')), false);
});

// ---- 5 and 6. status codes: the document against the handlers, and the rules it holds -------------

test('documented status codes are the codes each handler can produce', () => {
  for (const [key, operation] of documentOperations) {
    const expected = expectations.get(key);
    assert.ok(
      expected,
      `${key} is documented but has no independent expectation in PRODUCIBLE_STATUS_CODES. ` +
        'Read the handler and add one, so the document is checked rather than trusted.',
    );
    const declared = Object.keys(operation.responses)
      .map(Number)
      .sort((a, b) => a - b);
    assert.deepEqual(
      declared,
      [...expected].sort((a, b) => a - b),
      `${key}: the document and the handler disagree. A code in the document that the handler cannot ` +
        'produce is a false promise; a code the handler produces and the document hides is an uninformed client.',
    );
  }

  // The other direction of this table too: an expectation for a route that is no longer documented
  // would quietly stop being checked the day the route was removed from the document.
  for (const signature of Object.keys(PRODUCIBLE_STATUS_CODES)) {
    assert.ok(
      documentOperations.has(expectationKey(signature)),
      `${signature} has an expectation in PRODUCIBLE_STATUS_CODES but is not documented. Remove the entry with the operation.`,
    );
  }
});

test('the document obeys its own status-code rules', () => {
  for (const [key, operation] of documentOperations) {
    const codes = Object.keys(operation.responses);
    assert.ok(codes.length > 0, `${key} has no responses`);

    assert.ok(
      codes.some((code) => code.startsWith('2')),
      `${key} documents no success response; every operation here answers with a payload`,
    );

    for (const code of codes) {
      assert.match(code, /^\d{3}$/, `${key}: "${code}" is not a status code. This document lists concrete codes only.`);
      assert.notEqual(
        code,
        '500',
        `${key}: 500 is reachable from every handler and must not be documented as an ordinary response. ` +
          'The error handler\'s fallback is described once, in info.description.',
      );
      assert.notEqual(code, '405', `${key}: this API never answers 405 — an unimplemented method is the catch-all 404.`);
    }

    // A documented 400 means "the handler validated your input", never "your JSON was malformed".
    // That is only true if the operation declares the input it validates: a request body, or query
    // parameters (the filtering GETs validate those and have no body at all). An operation with
    // neither has nothing to reject, so its 400 could only be the framework's parse failure.
    if (codes.includes('400')) {
      assert.ok(
        operation.requestBody || (operation.parameters ?? []).length > 0,
        `${key} documents a 400 but declares no request body and no parameters. A malformed JSON body ` +
          'is a framework-level 400 (info.description) and is documented nowhere; a handler-level 400 ' +
          'needs an input it validates.',
      );
    }

    for (const code of codes.filter((value) => value.startsWith('4'))) {
      const media = operation.responses[code].content?.['application/json'];
      assert.ok(media, `${key}: the ${code} response must be application/json — every failure body is { error }`);
      assert.equal(
        media.schema?.$ref,
        '#/components/schemas/Error',
        `${key}: the ${code} response must reference the shared Error schema, so the failure shape is stated once`,
      );
    }

    // A 5xx is only allowed as the health report's 503: it is a report, not a failure envelope, and the
    // status code itself is the signal a healthcheck reads. 500 and 405 are already rejected above.
    for (const code of codes.filter((value) => value.startsWith('5'))) {
      assert.equal(
        code,
        '503',
        `${key}: ${code} is not a documented response. This API documents no 5xx except the health report's 503.`,
      );
    }
  }

  // The Error schema is the one promise every failure response makes; it must exist.
  const errorSchema = document.components?.schemas?.Error;
  assert.ok(errorSchema, 'components.schemas.Error must exist');
  assert.deepEqual(errorSchema.required, ['error'], 'Error must require its one field');
});

// ---- 7. authentication and roles, stated per operation ------------------------------------------

test('every operation states its authentication scheme and its required roles', () => {
  const scheme = document.components?.securitySchemes?.bearerAuth;
  assert.ok(scheme, 'components.securitySchemes.bearerAuth must describe the bearer JWT scheme');
  assert.equal(scheme.type, 'http', 'the scheme is HTTP bearer, not an API key or OAuth flow');
  assert.equal(scheme.scheme, 'bearer');

  for (const [key, operation] of documentOperations) {
    const roles = operation['x-required-roles'];
    assert.ok(Array.isArray(roles), `${key} must state x-required-roles (an empty array means public)`);
    assert.ok(operation.security !== undefined, `${key} must state security explicitly; there is no global default`);

    if (roles.length === 0) {
      assert.deepEqual(operation.security, [], `${key} lists no roles, so it must be security: [] (public)`);
      continue;
    }

    assert.deepEqual(
      operation.security,
      [{ bearerAuth: [] }],
      `${key} is role-guarded, so it must require the bearerAuth scheme and nothing else`,
    );
    for (const role of roles) {
      assert.ok(ROLES.includes(role), `${key}: "${role}" is not one of the five roles (${ROLES.join(', ')})`);
    }
    assert.equal(new Set(roles).size, roles.length, `${key}: a role is listed twice`);
  }

  // The role lists are the one thing this seam cannot read out of the code: role() returns a closure
  // that does not expose its allowed set, and naming it would be a route refactor this ticket may
  // not make. They are therefore reviewed by hand; what the test guarantees is that each operation
  // states them, in the same vocabulary the middleware uses.
});

// ---- 8. the artifacts are served, public, and are the committed document -------------------------

test('the document and the reference page are served without a token, while guarded routes answer 401', async () => {
  const servedDocument = await request.get('/api/openapi.json');
  assert.equal(servedDocument.status, 200, 'GET /api/openapi.json must answer without authentication');
  assert.match(servedDocument.headers['content-type'], /application\/json/);
  assert.deepEqual(
    servedDocument.body,
    document,
    'the served document must be the committed one: serving anything else makes the reference page and the test disagree',
  );

  const reference = await request.get('/api/docs');
  assert.equal(reference.status, 200, 'GET /api/docs must answer without authentication');
  assert.match(reference.headers['content-type'], /text\/html/);
  assert.match(reference.text, /Aurora API reference/);
  assert.match(reference.text, /\/api\/openapi\.json/, 'the page must read the document it is describing');
  assert.doesNotMatch(reference.text, /https?:\/\//, 'the reference page must not depend on an external host');

  // The publicness above is a property of the two artifacts, not of the API: a documented guarded
  // route and an undocumented (gap-listed) guarded route both refuse an anonymous request.
  const guardedDocumented = await request.get('/api/auth/me');
  assert.equal(guardedDocumented.status, 401);
  assert.equal(guardedDocumented.body.error, 'Please log in first');

  const guarded = await request.get('/api/users');
  assert.equal(guarded.status, 401, 'a guarded route must still answer 401 without a token');
  assert.equal(guarded.body.error, 'Please log in first');
});

// ---- 9. the two behaviours the document's prose claims ------------------------------------------

test('a path with an unimplemented method is the catch-all 404, never 405', async () => {
  const response = await request.delete('/api/auth/me'); // mounted path, method nobody declared
  assert.equal(response.status, 404);
  assert.deepEqual(response.body, { error: 'API route not found' });
});

test('a malformed JSON body is a framework-level 400, not an endpoint contract', async () => {
  // No token, and the route is admin-guarded: the body parser runs first, so this 400 is the
  // framework's before any authentication or handler logic — which is why no operation documents it.
  const response = await request
    .post('/api/services')
    .set('Content-Type', 'application/json')
    .send('{"not": json');
  assert.equal(response.status, 400);
  assert.deepEqual(response.body, { error: 'Invalid JSON' });
});
