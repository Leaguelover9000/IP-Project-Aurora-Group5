// EMR: one patient's record - personal details and medical history, dental chart (odontogram),
// treatment plans and visits.
// Staff open it as /record?id=<patient user_id> (&visit=<appointment_id> from the queue); a patient opens /record.
// What each role sees and changes:
//   dentist, admin: everything      assistant: everything, read-only
//   receptionist:   details, medical history and plans (no clinical notes or chart)
//   patient:        their own details and history (can update them), chart, plans (approve/decline), visits
import { useState, type SubmitEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, dateStr, fmtDate, fmtStamp } from '../../lib/api';
import type { PatientProfile, PatientRecord } from '../../lib/types';
import { Page, useApiMutation, useUser } from '../Page';
import Odontogram from '../record/Odontogram';
import Plans from '../record/Plans';
import Visits from '../record/Visits';

export default function RecordPage() {
  return (
    <Page roles={['patient', 'dentist', 'admin', 'receptionist', 'assistant']}>
      <RecordView />
    </Page>
  );
}

const SEXES = ['Male', 'Female'];
const BLOOD_TYPES = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];

// "1995-03-12" -> 31
function age(birthDate: string) {
  const [y, m, d] = birthDate.split('-').map(Number);
  const now = new Date();
  return now.getFullYear() - y - (now.getMonth() + 1 < m || (now.getMonth() + 1 === m && now.getDate() < d) ? 1 : 0);
}

function RecordView() {
  const user = useUser();
  const isStaff = user.role !== 'patient';
  const clinical = user.role !== 'receptionist';
  const [params] = useState(() => new URLSearchParams(location.search));
  const patientId = isStaff ? Number(params.get('id')) : user.user_id;
  const back = user.role === 'dentist' ? { href: '/queue', label: "Today's queue" } : { href: '/records', label: 'All patients' };

  const { data, isPending, error } = useQuery({
    queryKey: ['record', patientId],
    queryFn: () => api<PatientRecord>('GET', `/records/${patientId}`),
    enabled: patientId > 0,
  });

  if (!patientId) {
    return (
      <div className="card empty">
        No patient chosen. <a href={back.href}>Go to {back.label}</a>
      </div>
    );
  }
  if (error) return <div className="msg err">{error.message}</div>;
  if (isPending) return <div className="card empty">Loading...</div>;

  const { patient, profile } = data;
  return (
    <>
      <div className="card record-head">
        <div>
          <h2>{patient.name}</h2>
          <div className="hint">
            {[
              profile?.birth_date && `${age(profile.birth_date)} years old`,
              profile?.sex,
              profile?.blood_type && `Blood type ${profile.blood_type}`,
              patient.phone,
              patient.email,
            ]
              .filter(Boolean)
              .join(' · ')}
          </div>
        </div>
        {isStaff && (
          <div className="queue-actions">
            {(user.role === 'admin' || user.role === 'receptionist') && (
              <a className="btn btn-sm" href={`/book?patient=${patient.user_id}`}>
                Book appointment
              </a>
            )}
            <a className="btn btn-sm" href={back.href}>
              {back.label}
            </a>
          </div>
        )}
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
      </div>

      <ProfileCard patientId={patientId} name={patient.name} phone={patient.phone} profile={profile} canEdit={user.role !== 'assistant'} />
      {clinical && <Odontogram patientId={patientId} findings={data.findings} canEdit={user.role === 'dentist' || user.role === 'admin'} />}
      <Plans patientId={patientId} plans={data.plans} />
      {clinical && <Visits patientId={patientId} data={data} startVisit={Number(params.get('visit')) || null} />}
    </>
  );
}

// ---------- personal details and medical history ----------
const PROFILE_FIELDS = [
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
type ProfileForm = Record<(typeof PROFILE_FIELDS)[number] | 'name' | 'phone', string>;

const toForm = (name: string, phone: string | null, p: PatientProfile | null) =>
  ({ name, phone: phone ?? '', ...Object.fromEntries(PROFILE_FIELDS.map((k) => [k, p?.[k] ?? ''])) }) as ProfileForm;

function ProfileCard({
  patientId,
  name,
  phone,
  profile,
  canEdit,
}: {
  patientId: number;
  name: string;
  phone: string | null;
  profile: PatientProfile | null;
  canEdit: boolean;
}) {
  const user = useUser();
  const seesNotes = user.role === 'dentist' || user.role === 'admin' || user.role === 'assistant';
  const editsNotes = user.role === 'dentist' || user.role === 'admin';
  const [form, setForm] = useState<ProfileForm | null>(null); // null = viewing, not editing

  const save = useApiMutation((body: ProfileForm) => api('PUT', `/records/${patientId}`, body), {
    success: 'Patient information saved.',
    onSuccess: () => setForm(null),
    refresh: [['record', patientId], ['records'], ['patients']],
  });

  function submit(e: SubmitEvent) {
    e.preventDefault();
    if (form) save.mutate(form);
  }

  if (!form) {
    const show = (v: string | null | undefined) => v || <span className="hint">Not recorded</span>;
    return (
      <div className="card">
        <div className="card-head">
          <h2>Personal details and medical history</h2>
          {canEdit && (
            <button className="btn btn-sm" onClick={() => setForm(toForm(name, phone, profile))}>
              {profile ? 'Update' : 'Fill in'}
            </button>
          )}
        </div>
        {!profile && !canEdit ? (
          <div className="empty">No details recorded yet.</div>
        ) : (
          <dl className="info">
            <div>
              <dt>Birth date</dt>
              <dd>{profile?.birth_date ? fmtDate(profile.birth_date) : show(null)}</dd>
            </div>
            <div>
              <dt>Address</dt>
              <dd>{show(profile?.address)}</dd>
            </div>
            <div>
              <dt>Emergency contact</dt>
              <dd>
                {profile?.emergency_contact_name
                  ? `${profile.emergency_contact_name}${profile.emergency_contact_phone ? ` · ${profile.emergency_contact_phone}` : ''}`
                  : show(profile?.emergency_contact_phone)}
              </dd>
            </div>
            <div>
              <dt>Allergies</dt>
              <dd>{show(profile?.allergies)}</dd>
            </div>
            <div>
              <dt>Medical conditions</dt>
              <dd>{show(profile?.medical_conditions)}</dd>
            </div>
            <div>
              <dt>Medications</dt>
              <dd>{show(profile?.medications)}</dd>
            </div>
            {seesNotes && (
              <div className="wide">
                <dt>Clinic notes</dt>
                <dd>{show(profile?.notes)}</dd>
              </div>
            )}
          </dl>
        )}
        {profile && <div className="hint">Last updated {fmtStamp(profile.updated_at)}</div>}
      </div>
    );
  }

  const set = (key: keyof ProfileForm) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  return (
    <div className="card">
      <h2>Personal details and medical history</h2>
      <form onSubmit={submit}>
        <div className="row" style={{ marginBottom: 16 }}>
          <div className="field">
            <label>Full name</label>
            <input required maxLength={100} value={form.name} onChange={set('name')} />
          </div>
          <div className="field">
            <label>Phone</label>
            <input maxLength={20} value={form.phone} onChange={set('phone')} />
          </div>
        </div>
        <div className="row" style={{ marginBottom: 16 }}>
          <div className="field">
            <label>Birth date</label>
            <input type="date" max={dateStr()} value={form.birth_date} onChange={set('birth_date')} />
          </div>
          <div className="field">
            <label>Sex</label>
            <select value={form.sex} onChange={set('sex')}>
              <option value="">-</option>
              {SEXES.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Blood type</label>
            <select value={form.blood_type} onChange={set('blood_type')}>
              <option value="">Unknown</option>
              {BLOOD_TYPES.map((b) => (
                <option key={b}>{b}</option>
              ))}
            </select>
          </div>
        </div>
        <div className="field">
          <label>Address</label>
          <input maxLength={255} value={form.address} onChange={set('address')} />
        </div>
        <div className="row" style={{ marginBottom: 16 }}>
          <div className="field">
            <label>Emergency contact name</label>
            <input maxLength={100} value={form.emergency_contact_name} onChange={set('emergency_contact_name')} />
          </div>
          <div className="field">
            <label>Emergency contact phone</label>
            <input maxLength={20} value={form.emergency_contact_phone} onChange={set('emergency_contact_phone')} />
          </div>
        </div>
        <div className="field">
          <label>Allergies</label>
          <textarea rows={2} placeholder="e.g. Penicillin, latex" value={form.allergies} onChange={set('allergies')} />
        </div>
        <div className="field">
          <label>Medical conditions</label>
          <textarea rows={2} placeholder="e.g. Diabetes, hypertension, pregnancy" value={form.medical_conditions} onChange={set('medical_conditions')} />
        </div>
        <div className="field">
          <label>Medications</label>
          <textarea rows={2} value={form.medications} onChange={set('medications')} />
        </div>
        {editsNotes && (
          <div className="field">
            <label>Clinic notes (not shown to the patient)</label>
            <textarea rows={3} value={form.notes} onChange={set('notes')} />
          </div>
        )}
        <button className="btn btn-primary" disabled={save.isPending}>
          Save
        </button>{' '}
        <button type="button" className="btn" onClick={() => setForm(null)}>
          Cancel
        </button>
      </form>
    </div>
  );
}
