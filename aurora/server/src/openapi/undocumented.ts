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
// Tickets 14 and 15 document these modules and delete their entries. Ticket 14 has documented the
// clinical half — appointments, records, patients, dentists and schedules — and removed its five
// entries, so what is left here is ticket 15's operational half. When the list is empty the concept —
// and this file — go away.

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
