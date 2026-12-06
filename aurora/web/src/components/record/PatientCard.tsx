// EMR: one patient, one card. Identity, the safety alerts a clinician must read before touching anything
// clinical, and the personal details and medical history behind them, on the same card instead of two boxes
// that repeat the name. The staff actions (book an appointment, go back) sit in its head.
import { useState, type ReactNode, type SubmitEvent } from 'react';
import { api, dateStr, fmtDate, fmtStamp } from '../../lib/api';
import type { Patient, PatientProfile } from '../../lib/types';
import { useApiMutation, useUser } from '../Page';

const SEXES = ['Male', 'Female'];
const BLOOD_TYPES = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];

// "1995-03-12" -> 31
function age(birthDate: string) {
  const [y, m, d] = birthDate.split('-').map(Number);
  const now = new Date();
  return now.getFullYear() - y - (now.getMonth() + 1 < m || (now.getMonth() + 1 === m && now.getDate() < d) ? 1 : 0);
}

// Every field of the profile, so none can be forgotten when the card is laid out.
export const PROFILE_FIELDS = [
  'birth_date',
  'sex',
  'blood_type',
  'address',
  'emergency_contact_name',
  'emergency_contact_phone',
  'allergies',
  'medical_conditions',
  'medications',
  'notes',
] as const;

// How each field reads on the card. A birth date is shown as a date, the rest as written.
const PROFILE_LABELS: Record<(typeof PROFILE_FIELDS)[number], string> = {
  birth_date: 'Birth date',
  sex: 'Sex',
  blood_type: 'Blood type',
  address: 'Address',
  emergency_contact_name: 'Emergency contact',
  emergency_contact_phone: 'Emergency contact phone',
  allergies: 'Allergies',
  medical_conditions: 'Medical conditions',
  medications: 'Medications',
  notes: 'Clinic notes',
};

export default function PatientCard({
  patient,
  profile,
  canEdit,
  actions,
}: {
  patient: Patient;
  profile: PatientProfile | null;
  canEdit: boolean;
  actions?: ReactNode;
}) {
  const user = useUser();
  const seesNotes = user.role === 'dentist' || user.role === 'admin' || user.role === 'assistant';
  const editsNotes = user.role === 'dentist' || user.role === 'admin';
  const [form, setForm] = useState<ProfileForm | null>(null); // null = viewing, not editing

  const save = useApiMutation((body: ProfileForm) => api('PUT', `/records/${patient.user_id}`, body), {
    success: 'Patient information saved.',
    onSuccess: () => setForm(null),
    refresh: [['record', patient.user_id], ['records'], ['patients']],
  });

  function submit(e: SubmitEvent) {
    e.preventDefault();
    if (form) save.mutate(form);
  }

  const meta = [
    profile?.birth_date && `${age(profile.birth_date)} years old`,
    profile?.sex,
    profile?.blood_type && `Blood type ${profile.blood_type}`,
    patient.phone,
    patient.email,
  ]
    .filter(Boolean)
    .join(' · ');

  const show = (v: string | null | undefined) => v || <span className="hint">Not recorded</span>;

  return (
    <div className="card record-card">
      <div className="record-head">
        <div>
          <h2>{patient.name}</h2>
          <div className="hint">{meta}</div>
        </div>
        {actions && <div className="queue-actions">{actions}</div>}
      </div>

      {/* Safety first: what would hurt this patient is read before any treatment is planned. */}
      {profile?.allergies && (
        <div className="allergy-alert">
          <strong>Allergies:</strong> {profile.allergies}
        </div>
      )}
      {profile?.medical_conditions && (
        <div className="condition-alert">
          <strong>Medical conditions:</strong> {profile.medical_conditions}
        </div>
      )}

      <div className="card-head record-details-head">
        <h3>Personal details and medical history</h3>
        {canEdit && !form && (
          <button className="btn btn-sm" onClick={() => setForm(toForm(patient.name, patient.phone, profile))}>
            {profile ? 'Update' : 'Fill in'}
          </button>
        )}
      </div>

      {form ? (
        <form onSubmit={submit}>
          <div className="row" style={{ marginBottom: 16 }}>
            <div className="field">
              <label>Full name</label>
              <input required maxLength={100} value={form.name} onChange={set(form, setForm, 'name')} />
            </div>
            <div className="field">
              <label>Phone</label>
              <input maxLength={20} value={form.phone} onChange={set(form, setForm, 'phone')} />
            </div>
          </div>
          <div className="row" style={{ marginBottom: 16 }}>
            <div className="field">
              <label>Birth date</label>
              <input type="date" max={dateStr()} value={form.birth_date} onChange={set(form, setForm, 'birth_date')} />
            </div>
            <div className="field">
              <label>Sex</label>
              <select value={form.sex} onChange={set(form, setForm, 'sex')}>
                <option value="">-</option>
                {SEXES.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>Blood type</label>
              <select value={form.blood_type} onChange={set(form, setForm, 'blood_type')}>
                <option value="">Unknown</option>
                {BLOOD_TYPES.map((b) => (
                  <option key={b}>{b}</option>
                ))}
              </select>
            </div>
          </div>
          <div className="field">
            <label>Address</label>
            <input maxLength={255} value={form.address} onChange={set(form, setForm, 'address')} />
          </div>
          <div className="row" style={{ marginBottom: 16 }}>
            <div className="field">
              <label>Emergency contact name</label>
              <input maxLength={100} value={form.emergency_contact_name} onChange={set(form, setForm, 'emergency_contact_name')} />
            </div>
            <div className="field">
              <label>Emergency contact phone</label>
              <input maxLength={20} value={form.emergency_contact_phone} onChange={set(form, setForm, 'emergency_contact_phone')} />
            </div>
          </div>
          <div className="field">
            <label>Allergies</label>
            <textarea rows={2} placeholder="e.g. Penicillin, latex" value={form.allergies} onChange={set(form, setForm, 'allergies')} />
          </div>
          <div className="field">
            <label>Medical conditions</label>
            <textarea
              rows={2}
              placeholder="e.g. Diabetes, hypertension, pregnancy"
              value={form.medical_conditions}
              onChange={set(form, setForm, 'medical_conditions')}
            />
          </div>
          <div className="field">
            <label>Medications</label>
            <textarea rows={2} value={form.medications} onChange={set(form, setForm, 'medications')} />
          </div>
          {editsNotes && (
            <div className="field">
              <label>Clinic notes (not shown to the patient)</label>
              <textarea rows={3} value={form.notes} onChange={set(form, setForm, 'notes')} />
            </div>
          )}
          <button className="btn btn-primary" disabled={save.isPending}>
            Save
          </button>{' '}
          <button type="button" className="btn" onClick={() => setForm(null)}>
            Cancel
          </button>
        </form>
      ) : !profile && !canEdit ? (
        <div className="empty">No details recorded yet.</div>
      ) : (
        <>
          <dl className="info record-info">
            {PROFILE_FIELDS.filter((key) => key !== 'notes').map((key) => (
              <div key={key}>
                <dt>{PROFILE_LABELS[key]}</dt>
                <dd>{key === 'birth_date' ? (profile?.birth_date ? fmtDate(profile.birth_date) : show(null)) : show(profile?.[key])}</dd>
              </div>
            ))}
            {seesNotes && (
              <div className="wide">
                <dt>{PROFILE_LABELS.notes}</dt>
                <dd>{show(profile?.notes)}</dd>
              </div>
            )}
          </dl>
          <div className="hint">{profile ? `Last updated ${fmtStamp(profile.updated_at)}` : 'Nothing recorded yet.'}</div>
        </>
      )}
    </div>
  );
}

// ---------- editing the details ----------
type ProfileForm = Record<(typeof PROFILE_FIELDS)[number] | 'name' | 'phone', string>;

const toForm = (name: string, phone: string | null, p: PatientProfile | null) =>
  ({ name, phone: phone ?? '', ...Object.fromEntries(PROFILE_FIELDS.map((k) => [k, p?.[k] ?? ''])) }) as ProfileForm;

// One change handler per field, for the form above.
const set =
  (form: ProfileForm, setForm: (next: ProfileForm) => void, key: keyof ProfileForm) =>
  (e: { target: { value: string } }) =>
    setForm({ ...form, [key]: e.target.value });
