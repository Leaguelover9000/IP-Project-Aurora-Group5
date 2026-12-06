// The email allowlist: the one table that decides which events may reach an inbox.
//
// The in-app notification path keeps its full breadth (staff alerts, inventory alerts, clinical plan
// events). Email is attached only to the kinds named here, and every one of them is a patient-facing
// appointment moment. Widening the allowlist must be a deliberate act: it is an edit to this one
// array, it needs no migration (a Delivery's kind is text), and the seam's test asserts the set
// exactly, so the change is reviewed twice.
import type { NotificationKind } from '../../notify.ts';

/** The events that may be emailed. Patient-facing appointment moments only — never staff or inventory. */
export const EMAILABLE_KINDS = ['booking-confirmation', 'reminder', 'cancellation'] as const satisfies readonly NotificationKind[];

export type EmailableKind = (typeof EMAILABLE_KINDS)[number];

const emailable: ReadonlySet<string> = new Set(EMAILABLE_KINDS);

/** The policy, consulted by one function at the chokepoint. Every other kind stays in the app. */
export function isEmailable(kind: NotificationKind): kind is EmailableKind {
  return emailable.has(kind);
}
