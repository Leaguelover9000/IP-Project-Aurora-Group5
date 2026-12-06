// The shapes of the JSON the API sends back.

export type Role = 'patient' | 'dentist' | 'admin' | 'receptionist' | 'assistant';
export type AppointmentStatus = 'Pending' | 'Confirmed' | 'Checked In' | 'In Progress' | 'Done' | 'Cancelled';

export interface User {
  user_id: number;
  name: string;
  email: string;
  role: Role;
  dentist_id: number | null;
}

export interface Auth {
  token: string;
  user: User;
}

export interface Dentist {
  dentist_id: number;
  user_id: number;
  name: string;
  email: string;
  phone: string | null;
  specialization: string;
}

export interface Service {
  service_id: number;
  name: string;
  duration_minutes: number;
  price: number;
}

export interface Patient {
  user_id: number;
  name: string;
  email: string;
  phone: string | null;
}

// An open slot from GET /dentists/:id/schedule
export interface Slot {
  schedule_id: number;
  dentist_id: number;
  doctor_name: string;
  specialization: string;
  schedule_date: string;
  start_time: string;
  end_time: string;
  status: 'Open' | 'Booked';
}

// What clearing one day did, from DELETE /schedules?date=...
export interface DayCleared {
  date: string;
  removed: number; // open slots that went
  kept: number; // booked slots left in place
}

// A dentist's own slot from GET /schedules/me
export interface MySlot {
  schedule_id: number;
  schedule_date: string;
  start_time: string;
  end_time: string;
  status: 'Open' | 'Booked';
  appointment_id: number | null;
  appointment_status: AppointmentStatus | null;
  patient_name: string | null;
}

export interface Appointment {
  appointment_id: number;
  status: AppointmentStatus;
  reason: string | null;
  patient_confirmed_at: string | null;
  checked_in_at: string | null;
  created_at: string;
  patient_id: number;
  patient_name: string;
  patient_phone: string | null;
  schedule_id: number;
  schedule_date: string;
  start_time: string;
  end_time: string;
  dentist_id: number;
  doctor_name: string;
  service_id: number;
  service_name: string;
  price: number;
}

// EMR: a patient in the list from GET /records
export interface RecordListItem extends Patient {
  allergies: string | null;
  last_visit: string | null;
}

// EMR: the medical profile (null until someone saves it)
export interface PatientProfile {
  birth_date: string | null;
  sex: string | null;
  blood_type: string | null;
  address: string | null;
  emergency_contact_name: string | null;
  emergency_contact_phone: string | null;
  allergies: string | null;
  medical_conditions: string | null;
  medications: string | null;
  notes: string | null;
  updated_at: string;
}

// EMR: one visit (consultation, procedure and aftercare)
export interface TreatmentRecord {
  record_id: number;
  appointment_id: number | null;
  dentist_id: number | null;
  doctor_name: string | null;
  service_name: string | null;
  visit_date: string;
  teeth: string | null;
  chief_complaint: string | null;
  findings: string | null;
  diagnosis: string;
  treatment: string | null;
  consent_given: boolean;
  materials_used: string | null;
  post_op_notes: string | null;
  aftercare: string | null;
  follow_up_date: string | null;
  notes: string | null;
  created_at: string;
  stock_used: { name: string; unit: string; quantity: number }[];
  plan_items: string[];
}

// EMR odontogram: one saved finding on a tooth (FDI number, e.g. 36). The newest per tooth is its current state.
export type ToothCondition =
  | 'Healthy'
  | 'Caries'
  | 'Missing'
  | 'Filled'
  | 'Crown'
  | 'Fractured'
  | 'Extracted'
  | 'Root Canal'
  | 'Impacted';
export interface ToothFinding {
  finding_id: number;
  tooth: number;
  condition: ToothCondition;
  surfaces: string | null;
  notes: string | null;
  doctor_name: string | null;
  created_at: string;
}

export type PlanStatus = 'Proposed' | 'Approved' | 'Declined' | 'Completed';
export interface TreatmentPlan {
  plan_id: number;
  dentist_id: number | null;
  doctor_name: string | null;
  diagnosis: string;
  notes: string | null;
  status: PlanStatus;
  decision_note: string | null;
  decided_at: string | null;
  created_at: string;
  total: number;
  items: {
    item_id: number;
    service_id: number;
    service_name: string;
    tooth: number | null;
    price: number;
    record_id: number | null;
    done_at: string | null;
  }[];
}

// EMR: everything on one record page, from GET /records/:patientId
export interface PatientRecord {
  patient: Patient;
  profile: PatientProfile | null;
  findings: ToothFinding[];
  plans: TreatmentPlan[];
  treatments: TreatmentRecord[];
  appointments: {
    appointment_id: number;
    schedule_date: string;
    start_time: string;
    status: AppointmentStatus;
    reason: string | null;
    service_name: string;
    doctor_name: string;
  }[];
}

export interface FollowUp {
  record_id: number;
  patient_id: number;
  patient_name: string;
  patient_phone: string | null;
  visit_date: string;
  follow_up_date: string;
  doctor_name: string | null;
  reason: string | null;
}

export interface Notification {
  notification_id: number;
  message: string;
  link: string | null;
  read_at: string | null;
  created_at: string;
}

export interface UserAccount {
  user_id: number;
  name: string;
  email: string;
  phone: string | null;
  role: Role;
  active: boolean;
  created_at: string;
}

export interface InventoryItem {
  item_id: number;
  name: string;
  category: string;
  unit: string;
  quantity: number;
  reorder_level: number;
  expiry_date: string | null;
}

export interface InventoryTxn {
  txn_id: number;
  item_id: number;
  item_name: string;
  unit: string;
  change: number;
  quantity_after: number;
  reason: 'Stock In' | 'Used' | 'Adjustment' | 'Expired';
  note: string | null;
  user_name: string | null;
  created_at: string;
}

export interface Report {
  from: string;
  to: string;
  appointments: {
    byStatus: { status: AppointmentStatus; n: number }[];
    byDentist: { name: string; total: number; done: number; cancelled: number }[];
    byService: { name: string; n: number }[];
    byWeek: { week: string; n: number }[];
    noShows: number;
  };
  patients: { total: number; new: number };
  plans: { status: PlanStatus; n: number; value: number }[];
  conditions: { condition: string; n: number }[];
  inventory: {
    lowStock: { name: string; quantity: number; reorder_level: number; unit: string }[];
    expiring: { name: string; expiry_date: string; quantity: number; unit: string }[];
  };
}

export interface Message {
  message: string;
}

// ---- the admin test console ----

// One Integration's state in the health report: `disabled` means the block is off, `failing` means the
// last recorded attempt of real work failed. Probes never change either.
export type IntegrationState = 'disabled' | 'enabled' | 'failing';

export interface HealthReport {
  status: 'ok' | 'unhealthy';
  uptimeSeconds: number;
  database: { reachable: boolean };
  integrations: Record<'googleCalendar' | 'baikal' | 'email', IntegrationState>;
}

export type ProbeIntegration = 'google' | 'baikal' | 'resend';
export type ProbeOutcome = 'active' | 'deleted' | 'failed';

// What one probe did. A provider failure is a successful diagnostic: same shape, `ok: false`, and the
// provider's own reason in `error`.
export interface ProbeResult {
  probeId: number;
  integration: ProbeIntegration;
  ok: boolean;
  detail: string | null; // the identity to look for: event id, calendar path, message id
  expiresAt: string;
  error?: string;
}

// One probe as the list reads it. `secondsLeft` counts down to the automatic delete.
export interface Probe {
  probeId: number;
  integration: ProbeIntegration;
  outcome: ProbeOutcome;
  detail: string | null;
  error: string | null;
  createdAt: string;
  expiresAt: string;
  secondsLeft: number;
}

export interface ProbeDeleted {
  probeId: number;
  integration: ProbeIntegration;
  outcome: ProbeOutcome;
  ok: boolean;
  detail: string | null;
  error?: string;
}
