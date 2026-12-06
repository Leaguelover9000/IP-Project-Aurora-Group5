// EMR: visits. Recording a new one is the wizard (VisitWizard.tsx), step by step; an older visit can be
// corrected or removed here, in one form that carries every field the visit has.
import { useState } from 'react';
import { api, dateStr, fmtDate } from '../../lib/api';
import type { PatientRecord, TreatmentRecord } from '../../lib/types';
import { useApiMutation, useUser } from '../Page';
import VisitWizard from './VisitWizard';
import { VISIT_LIMITS, VISIT_TEXTS, visitValuesFrom, type VisitValues } from './visitForm';

// The plan card's progress metric asks for a visit to be recorded. It does not own the wizard (the record
// page does, because the wizard lives in the visits tab), so it asks through the document rather than
// through a router or lifted state that a plan card has no business knowing about.
export const OPEN_VISIT_FORM_EVENT = 'aurora:open-visit-form';

export default function Visits({
  patientId,
  data,
  startVisit,
  wizardOpen,
  onOpenWizard,
  onCloseWizard,
}: {
  patientId: number;
  data: PatientRecord;
  startVisit: number | null;
  wizardOpen: boolean;
  onOpenWizard: () => void;
  onCloseWizard: () => void;
}) {
  const user = useUser();
  const canWrite = user.role === 'dentist' || user.role === 'admin';
  const [editing, setEditing] = useState<number | null>(null);

  const remove = useApiMutation((id: number) => api('DELETE', `/records/treatments/${id}`), {
    success: 'Visit removed.',
    refresh: [['record', patientId], ['records']],
  });
  const mine = (t: TreatmentRecord) => user.role === 'admin' || (user.role === 'dentist' && t.dentist_id === user.dentist_id);

  return (
    <>
      {canWrite && wizardOpen && <VisitWizard patientId={patientId} data={data} startVisit={startVisit} onDone={onCloseWizard} />}
      <div className="card">
        <div className="card-head">
          <h2>Visit history</h2>
          {canWrite && !wizardOpen && (
            <button className="btn btn-sm btn-primary" onClick={onOpenWizard}>
              + Record a visit
            </button>
          )}
        </div>
        {data.treatments.length === 0 && <div className="empty">No visits recorded yet.</div>}
        {data.treatments.map((t) =>
          editing === t.record_id ? (
            <div key={t.record_id} className="visit">
              <VisitEditForm patientId={patientId} edit={t} onDone={() => setEditing(null)} />
            </div>
          ) : (
            <div key={t.record_id} className="visit">
              <div className="visit-head">
                <div>
                  <strong>{fmtDate(t.visit_date)}</strong>
                  <span className="hint">
                    {' · '}
                    {[t.service_name, t.doctor_name ?? 'Dentist removed', t.teeth && `Teeth ${t.teeth}`].filter(Boolean).join(' · ')}
                  </span>
                </div>
                {mine(t) && (
                  <div className="queue-actions">
                    <button className="btn btn-sm" onClick={() => setEditing(t.record_id)}>
                      Edit
                    </button>
                    <button
                      className="btn btn-sm btn-danger"
                      disabled={remove.isPending}
                      onClick={() => confirm('Remove this visit from the record?') && remove.mutate(t.record_id)}
                    >
                      Remove
                    </button>
                  </div>
                )}
              </div>
              <dl className="info">
                {VISIT_TEXTS.filter(([k]) => t[k]).map(([k, label]) => (
                  <div key={k} className={k === 'findings' || k === 'notes' ? 'wide' : undefined}>
                    <dt>{label}</dt>
                    <dd>{t[k]}</dd>
                  </div>
                ))}
                {t.treatment && (
                  <div>
                    <dt>Consent</dt>
                    <dd>{t.consent_given ? 'Given by the patient' : 'Not recorded'}</dd>
                  </div>
                )}
                {t.plan_items.length > 0 && (
                  <div>
                    <dt>Plan procedures done</dt>
                    <dd>{t.plan_items.join(', ')}</dd>
                  </div>
                )}
                {t.stock_used.length > 0 && (
                  <div>
                    <dt>Taken from inventory</dt>
                    <dd>{t.stock_used.map((s) => `${s.quantity} ${s.unit} ${s.name}`).join(', ')}</dd>
                  </div>
                )}
                {t.follow_up_date && (
                  <div>
                    <dt>Follow-up</dt>
                    <dd>{fmtDate(t.follow_up_date)}</dd>
                  </div>
                )}
              </dl>
            </div>
          ),
        )}
      </div>
    </>
  );
}

// Correcting a visit that is already in the record. Every field it has is here: the wizard only ever writes
// a new visit, and a correction must not be able to lose one.
function VisitEditForm({ patientId, edit, onDone }: { patientId: number; edit: TreatmentRecord; onDone: () => void }) {
  const [form, setForm] = useState<VisitValues>(() => visitValuesFrom(edit));

  const save = useApiMutation(() => api('PUT', `/records/treatments/${edit.record_id}`, { ...form, appointment_id: form.appointment_id || null }), {
    success: 'Visit updated.',
    onSuccess: onDone,
    refresh: [['record', patientId], ['records'], ['inventory'], ['appointments']],
  });

  const set = (key: keyof VisitValues) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  const area = (key: keyof VisitValues, label: string, rows = 2, required = false) => (
    <div className="field">
      <label>{label}</label>
      <textarea
        rows={rows}
        required={required}
        maxLength={VISIT_LIMITS[key as keyof typeof VISIT_LIMITS]?.max}
        value={form[key] as string}
        onChange={set(key)}
      />
    </div>
  );

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(undefined);
      }}
    >
      <h3 className="form-step">1. Consultation</h3>
      <div className="row" style={{ marginBottom: 16 }}>
        <div className="field" style={{ maxWidth: 200 }}>
          <label>Visit date</label>
          <input type="date" required max={dateStr()} value={form.visit_date} onChange={set('visit_date')} />
        </div>
        <div className="field" style={{ maxWidth: 200 }}>
          <label>Teeth</label>
          <input maxLength={VISIT_LIMITS.teeth.max} placeholder="e.g. 36, 46" value={form.teeth} onChange={set('teeth')} />
        </div>
      </div>
      {area('chief_complaint', 'Chief complaint (what the patient says)')}
      {area('findings', 'Examination findings')}
      {area('diagnosis', 'Diagnosis', 2, true)}

      <h3 className="form-step">2. Procedure (leave empty for a consultation only)</h3>
      {area('treatment', 'Procedure performed')}
      <label className="check">
        <input type="checkbox" checked={form.consent_given} onChange={(e) => setForm({ ...form, consent_given: e.target.checked })} />
        The patient gave consent for this procedure
      </label>
      {area('materials_used', 'Materials used (notes)')}

      <h3 className="form-step">3. After the procedure</h3>
      {area('post_op_notes', 'Post-treatment observations')}
      {area('aftercare', 'Aftercare instructions for the patient')}
      <div className="row" style={{ marginBottom: 16 }}>
        <div className="field" style={{ maxWidth: 240 }}>
          <label>Follow-up date (if needed)</label>
          <input type="date" min={form.visit_date} value={form.follow_up_date} onChange={set('follow_up_date')} />
        </div>
      </div>
      {area('notes', 'Clinical notes')}

      <button className="btn btn-primary" disabled={save.isPending}>
        Save changes
      </button>{' '}
      <button type="button" className="btn" onClick={onDone}>
        Cancel
      </button>
    </form>
  );
}
