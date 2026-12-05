// EMR: one patient's record - medical profile and treatment history.
// The admin (from Patient Records) and dentists (from their appointments) open it as /record?id=<patient user_id> and can edit it.
// A patient opens /record and sees their own record, read-only.
import { useState, type SubmitEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, dateStr, fmtDate, fmtTime } from '../../lib/api';
import type { PatientProfile, PatientRecord, TreatmentRecord } from '../../lib/types';
import { Page, useApiMutation, useUser } from '../Page';

export default function RecordPage() {
  return (
    <Page roles={['patient', 'dentist', 'admin']}>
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
  const back = user.role === 'admin' ? { href: '/records', label: 'All records' } : { href: '/dentist-appointments', label: 'My appointments' };
  const [patientId] = useState(() => (isStaff ? Number(new URLSearchParams(location.search).get('id')) : user.user_id));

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
          <a className="btn btn-sm" href={back.href}>
            {back.label}
          </a>
        )}
        {profile?.allergies && (
          <div className="allergy-alert">
            <strong>Allergies:</strong> {profile.allergies}
          </div>
        )}
      </div>

      <ProfileCard patientId={patientId} profile={profile} canEdit={isStaff} />
      {isStaff && <TreatmentForm patientId={patientId} visits={data.appointments} />}
      <TreatmentList patientId={patientId} treatments={data.treatments} />
    </>
  );
}

// ---------- medical profile ----------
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
type ProfileForm = Record<(typeof PROFILE_FIELDS)[number], string>;

const toForm = (p: PatientProfile | null) =>
  Object.fromEntries(PROFILE_FIELDS.map((k) => [k, p?.[k] ?? ''])) as ProfileForm;

function ProfileCard({ patientId, profile, canEdit }: { patientId: number; profile: PatientProfile | null; canEdit: boolean }) {
  const [form, setForm] = useState<ProfileForm | null>(null); // null = viewing, not editing

  const save = useApiMutation((body: ProfileForm) => api('PUT', `/records/${patientId}`, body), {
    success: 'Medical profile saved.',
    onSuccess: () => setForm(null),
    refresh: [['record', patientId], ['records']],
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
          <h2>Medical profile</h2>
          {canEdit && (
            <button className="btn btn-sm" onClick={() => setForm(toForm(profile))}>
              {profile ? 'Edit' : 'Fill in'}
            </button>
          )}
        </div>
        {!profile && !canEdit ? (
          <div className="empty">The clinic has not filled in your medical profile yet.</div>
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
            {canEdit && (
              <div className="wide">
                <dt>Clinic notes</dt>
                <dd>{show(profile?.notes)}</dd>
              </div>
            )}
          </dl>
        )}
        {profile && <div className="hint">Last updated {new Date(profile.updated_at).toLocaleString('en-US')}</div>}
      </div>
    );
  }

  const set = (key: keyof ProfileForm) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  return (
    <div className="card">
      <h2>Medical profile</h2>
      <form onSubmit={submit}>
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
        <div className="field">
          <label>Clinic notes (not shown to the patient)</label>
          <textarea rows={3} value={form.notes} onChange={set('notes')} />
        </div>
        <button className="btn btn-primary" disabled={save.isPending}>
          Save profile
        </button>{' '}
        <button type="button" className="btn" onClick={() => setForm(null)}>
          Cancel
        </button>
      </form>
    </div>
  );
}

// ---------- add a treatment ----------
const EMPTY_TREATMENT = { appointment_id: '', visit_date: dateStr(), teeth: '', diagnosis: '', treatment: '', notes: '' };

function TreatmentForm({ patientId, visits }: { patientId: number; visits: PatientRecord['appointments'] }) {
  const [form, setForm] = useState(EMPTY_TREATMENT);
  const add = useApiMutation(
    (f: typeof form) => api('POST', `/records/${patientId}/treatments`, { ...f, appointment_id: f.appointment_id || null }),
    { success: 'Treatment added.', onSuccess: () => setForm(EMPTY_TREATMENT), refresh: [['record', patientId], ['records']] },
  );

  // only visits that already happened can have a treatment
  const pastVisits = visits.filter((v) => v.schedule_date <= dateStr());

  function submit(e: SubmitEvent) {
    e.preventDefault();
    add.mutate(form);
  }
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  // picking an appointment also fills in its date
  function pickVisit(id: string) {
    const v = pastVisits.find((x) => String(x.appointment_id) === id);
    setForm({ ...form, appointment_id: id, visit_date: v ? v.schedule_date : form.visit_date });
  }

  return (
    <div className="card">
      <h2>Add treatment</h2>
      <form onSubmit={submit}>
        <div className="row" style={{ marginBottom: 16 }}>
          <div className="field">
            <label>Appointment</label>
            <select value={form.appointment_id} onChange={(e) => pickVisit(e.target.value)}>
              <option value="">None (walk-in or other)</option>
              {pastVisits.map((v) => (
                <option key={v.appointment_id} value={v.appointment_id}>
                  {fmtDate(v.schedule_date)} {fmtTime(v.start_time)} - {v.service_name} ({v.doctor_name})
                </option>
              ))}
            </select>
          </div>
          <div className="field" style={{ maxWidth: 200 }}>
            <label>Visit date</label>
            <input type="date" required max={dateStr()} value={form.visit_date} onChange={set('visit_date')} />
          </div>
          <div className="field" style={{ maxWidth: 200 }}>
            <label>Teeth</label>
            <input maxLength={100} placeholder="e.g. 36, 46" value={form.teeth} onChange={set('teeth')} />
          </div>
        </div>
        <div className="field">
          <label>Diagnosis</label>
          <textarea rows={2} required value={form.diagnosis} onChange={set('diagnosis')} />
        </div>
        <div className="field">
          <label>Treatment done</label>
          <textarea rows={2} required value={form.treatment} onChange={set('treatment')} />
        </div>
        <div className="field">
          <label>Notes / follow-up</label>
          <textarea rows={2} value={form.notes} onChange={set('notes')} />
        </div>
        <button className="btn btn-primary" disabled={add.isPending}>
          Add treatment
        </button>
      </form>
    </div>
  );
}

// ---------- treatment history ----------
function TreatmentList({ patientId, treatments }: { patientId: number; treatments: TreatmentRecord[] }) {
  const user = useUser();
  const remove = useApiMutation((id: number) => api('DELETE', `/records/treatments/${id}`), {
    success: 'Treatment removed.',
    refresh: [['record', patientId], ['records']],
  });
  const canRemove = (t: TreatmentRecord) => user.role === 'admin' || (user.role === 'dentist' && t.dentist_id === user.dentist_id);

  return (
    <div className="card">
      <h2>Treatment history</h2>
      {treatments.length === 0 ? (
        <div className="empty">No treatments recorded yet.</div>
      ) : (
        treatments.map((t) => (
          <div key={t.record_id} className="visit">
            <div className="visit-head">
              <div>
                <strong>{fmtDate(t.visit_date)}</strong>
                <span className="hint">
                  {' · '}
                  {[t.service_name, t.doctor_name ?? 'Dentist removed', t.teeth && `Teeth ${t.teeth}`].filter(Boolean).join(' · ')}
                </span>
              </div>
              {canRemove(t) && (
                <button
                  className="btn btn-sm btn-danger"
                  disabled={remove.isPending}
                  onClick={() => confirm('Remove this treatment from the record?') && remove.mutate(t.record_id)}
                >
                  Remove
                </button>
              )}
            </div>
            <dl className="info">
              <div>
                <dt>Diagnosis</dt>
                <dd>{t.diagnosis}</dd>
              </div>
              <div>
                <dt>Treatment</dt>
                <dd>{t.treatment}</dd>
              </div>
              {t.notes && (
                <div className="wide">
                  <dt>Notes</dt>
                  <dd>{t.notes}</dd>
                </div>
              )}
            </dl>
          </div>
        ))
      )}
    </div>
  );
}
