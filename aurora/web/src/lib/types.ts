// The shapes of the JSON the API sends back.

export type Role = 'patient' | 'dentist' | 'admin';
export type AppointmentStatus = 'Pending' | 'Confirmed' | 'Cancelled' | 'Done';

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

export interface TreatmentRecord {
  record_id: number;
  appointment_id: number | null;
  dentist_id: number | null;
  doctor_name: string | null;
  service_name: string | null;
  visit_date: string;
  teeth: string | null;
  diagnosis: string;
  treatment: string;
  notes: string | null;
  created_at: string;
}

// EMR: everything on one record page, from GET /records/:patientId
export interface PatientRecord {
  patient: Patient;
  profile: PatientProfile | null;
  treatments: TreatmentRecord[];
  appointments: {
    appointment_id: number;
    schedule_date: string;
    start_time: string;
    status: AppointmentStatus;
    service_name: string;
    doctor_name: string;
  }[];
}

export interface Message {
  message: string;
}
