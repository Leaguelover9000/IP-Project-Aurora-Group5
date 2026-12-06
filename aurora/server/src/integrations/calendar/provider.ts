// The calendar seam's small vocabulary: what an appointment looks like to a calendar, the commands
// that can happen to it, and what an adapter has to be able to do.
//
// The interface expresses commands, never resources: "this appointment was booked", "it was
// cancelled", "the visit is complete", "the dentist is gone". An adapter translates a command into
// its own protocol (Google events, CalDAV objects), so adding a provider is writing an adapter and
// registering it — it never adds a command here.

/**
 * One appointment, as a calendar needs to hear about it. Date and times are the clinic's wall clock
 * ("2099-06-01", "09:00:00"); each adapter is responsible for the timezone it sends.
 */
export interface AppointmentFacts {
  appointmentId: number;
  date: string;
  startTime: string;
  endTime: string;
  patientName: string;
  patientPhone: string | null;
  doctorName: string;
  serviceName: string;
}

/** Everything that can happen to an appointment on a calendar. */
export type AppointmentCommand =
  | { readonly kind: 'booked'; readonly appointment: AppointmentFacts }
  | { readonly kind: 'cancelled'; readonly appointmentId: number }
  | { readonly kind: 'completed'; readonly appointmentId: number }
  | { readonly kind: 'dentistDeleted'; readonly appointmentIds: readonly number[] };

/**
 * One enabled calendar, addressed by the command seam.
 *
 * `create` returns the provider's external identity for the new object and `remove` takes that same
 * identity; both throw when the provider refuses, and the seam turns that throw into a recorded
 * `failed` Provider State. An adapter must never swallow its own errors: the reason is what makes a
 * broken provider distinguishable from a disabled one.
 */
export interface CalendarProvider {
  /** The Calendar Binding's name, as it is written into Provider State (e.g. "google"). */
  readonly name: string;
  create(appointment: AppointmentFacts): Promise<string>;
  remove(identity: string): Promise<void>;
  /**
   * Optional, for a provider that keeps the external identity on the appointment row itself.
   * Google Calendar has written `appointments.google_event_id` since before Provider State existed;
   * that column stays the Google adapter's source of truth, so the seam reads it for appointments
   * booked before this table existed and keeps it in step on the way back.
   */
  readonly appointmentIdentity?: {
    read(appointmentId: number): Promise<string | null>;
    write(appointmentId: number, identity: string): Promise<void>;
  };
}
