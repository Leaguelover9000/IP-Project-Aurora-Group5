// The route modules the OpenAPI document does not describe yet — one data structure, read by the
// conformance test (test/api/openapi-conformance.test.ts).
//
// The document was shipped before the wide modules were described, and pretending otherwise would
// make the check lie from its first day. So the test does not silently ignore what is missing: it
// reads this list, and every mounted route whose module is here is exempt from "mounted but not
// documented" — nothing else. Two directions stay enforced for everyone:
//
//   * a documented route must still be mounted (no exemption, ever), and
//   * an exemption must still earn its place: a module that becomes fully documented, or a prefix
//     with no mounted routes, fails the test. So the list can only shrink.
//
// `routes` is the number of route declarations mounted under the prefix. The test compares it with
// what the app actually mounts, so adding a route to an undocumented module is a visible decision
// (document it, or raise the count here) rather than a silent widening of the gap.
//
// Tickets 14 and 15 document these modules and delete their entries; when the list is empty the
// concept — and this file — go away.

export interface UndocumentedModule {
  /** The module as it is named in the codebase and in the ticket that will document it. */
  readonly module: string;
  /** The mount prefix in app.ts. Every mounted route under it is exempt from being documented. */
  readonly prefix: string;
  /** The router file, so the entry points at the code it stands for. */
  readonly source: string;
  /** How many route declarations the module mounts today. */
  readonly routes: number;
  /** The ticket that documents it. 14 is the clinical API, 15 the operational API. */
  readonly ticket: 14 | 15;
  /** Why it is not documented yet, in one line. */
  readonly reason: string;
}

export const UNDOCUMENTED_MODULES: readonly UndocumentedModule[] = [
  // ---- ticket 14: the clinical API ----
  {
    module: 'appointments',
    prefix: '/api/appointments',
    source: 'src/routes/appointments.ts',
    routes: 7,
    ticket: 14,
    reason: 'Booking, the visit flow and per-provider state: the largest response shapes in the API.',
  },
  {
    module: 'records',
    prefix: '/api/records',
    source: 'src/routes/records.ts',
    routes: 11,
    ticket: 14,
    reason: 'The electronic record: odontogram, treatment plans and visits, and role-scoped reads.',
  },
  {
    module: 'patients',
    prefix: '/api/patients',
    source: 'src/routes/patients.ts',
    routes: 2,
    ticket: 14,
    reason: 'Patient creation and listing feed the record endpoints documented with records.',
  },
  {
    module: 'dentists',
    prefix: '/api/dentists',
    source: 'src/routes/dentists.ts',
    routes: 5,
    ticket: 14,
    reason: 'Dentist CRUD and the per-day schedule view the booking form reads.',
  },
  {
    // Ticket 15's list also names schedules. Whichever ticket documents the module removes this
    // entry; the conformance test does not care which one did it.
    module: 'schedules',
    prefix: '/api/schedules',
    source: 'src/routes/schedules.ts',
    routes: 3,
    ticket: 14,
    reason: 'Availability slots: the dentist-owned half of booking, documented with appointments.',
  },

  // ---- ticket 15: the operational API ----
  {
    module: 'users',
    prefix: '/api/users',
    source: 'src/routes/users.ts',
    routes: 3,
    ticket: 15,
    reason: 'Admin account management, including the role rules that every other endpoint depends on.',
  },
  {
    module: 'services',
    prefix: '/api/services',
    source: 'src/routes/services.ts',
    routes: 4,
    ticket: 15,
    reason: 'The service catalogue and its prices.',
  },
  {
    module: 'inventory',
    prefix: '/api/inventory',
    source: 'src/routes/inventory.ts',
    routes: 6,
    ticket: 15,
    reason: 'Stock items, adjustments and their transaction ledger.',
  },
  {
    module: 'notifications',
    prefix: '/api/notifications',
    source: 'src/routes/notifications.ts',
    routes: 3,
    ticket: 15,
    reason: 'The in-app notification inbox each signed-in user reads.',
  },
  {
    module: 'reports',
    prefix: '/api/reports',
    source: 'src/routes/reports.ts',
    routes: 1,
    ticket: 15,
    reason: 'The admin dashboard aggregates, whose query parameters carry their own rules.',
  },
];
