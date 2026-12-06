// EMR: treatment plans. The dentist lists the recommended procedures (per tooth) and the system adds up the
// estimated cost; the patient approves or declines it (or the staff record the patient's answer at the clinic).
// A plan is Completed when every procedure has been done in a visit.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, fmtStamp, peso } from '../../lib/api';
import type { Service, TreatmentPlan } from '../../lib/types';
import { useApiMutation, useUser } from '../Page';
import { Badge } from '../ui';
import { OPEN_VISIT_FORM_EVENT } from './Visits';

type PlanDecision = 'Approved' | 'Declined';

export default function Plans({ patientId, plans }: { patientId: number; plans: TreatmentPlan[] }) {
  const user = useUser();
  const canCreate = user.role === 'dentist' || user.role === 'admin';
  // recording a visit is what marks plan procedures done, so only the roles that can write one get the button
  const canRecordVisit = user.role === 'dentist' || user.role === 'admin';
  const [creating, setCreating] = useState(false);
  const [responding, setResponding] = useState<{ planId: number; decision: PlanDecision } | null>(null);
  const [decisionNote, setDecisionNote] = useState('');
  const refresh = [['record', patientId]];

  const decide = useApiMutation(
    ({ id, decision, note }: { id: number; decision: PlanDecision; note: string }) =>
      api('PATCH', `/records/plans/${id}/decision`, { decision, note }),
    {
      success: (_d, v) => `Plan ${v.decision.toLowerCase()}.`,
      onSuccess: () => {
        setResponding(null);
        setDecisionNote('');
      },
      refresh,
    },
  );
  const remove = useApiMutation((id: number) => api('DELETE', `/records/plans/${id}`), { success: 'Plan removed.', refresh });

  function startDecision(planId: number, decision: PlanDecision) {
    setResponding({ planId, decision });
    setDecisionNote('');
  }

  function cancelDecision() {
    setResponding(null);
    setDecisionNote('');
  }

  const bookHref = user.role === 'patient' ? '/book' : `/book?patient=${patientId}`;

  // No router here. The visit form lives further down this same page, so we ask Visits to open it and
  // Visits scrolls to it and puts the cursor in the first field (see the listener there).
  function openVisitForm() {
    document.dispatchEvent(new CustomEvent(OPEN_VISIT_FORM_EVENT));
  }

  return (
    <div className="card">
      <div className="card-head">
        <h2>Treatment plans</h2>
        {canCreate && !creating && (
          <button className="btn btn-sm btn-primary" onClick={() => setCreating(true)}>
            + New plan
          </button>
        )}
      </div>
      {creating && <PlanForm patientId={patientId} onDone={() => setCreating(false)} />}

      {plans.length === 0 && !creating && <div className="empty">No treatment plans yet.</div>}
      {plans.map((p) => {
        const done = p.items.filter((i) => i.done_at).length;
        const remaining = p.items.length - done;
        // a count of nothing (a completed plan, or a plan with no procedures) would only confuse: the
        // status badge already says it all
        const showProgress = p.status === 'Approved' && p.items.length > 0;
        const mineToRemove = user.role === 'admin' || (user.role === 'dentist' && p.dentist_id === user.dentist_id);
        return (
          <div key={p.plan_id} className="visit">
            <div className="visit-head">
              <div>
                <Badge status={p.status} /> <strong>{p.diagnosis}</strong>
                <div className="plan-actions" style={{ margin: 0 }}>
                  <span className="hint">
                    {fmtStamp(p.created_at)}
                    {p.doctor_name ? ` · ${p.doctor_name}` : ''}
                    {showProgress && ` · ${done} of ${p.items.length} done`}
                    {showProgress && remaining > 0 && ' — tick the remaining procedures when you record a visit'}
                  </span>
                  {showProgress && remaining > 0 && canRecordVisit && (
                    <button type="button" className="btn btn-sm btn-primary" onClick={openVisitForm}>
                      Record a visit
                    </button>
                  )}
                </div>
              </div>
              {mineToRemove && (p.status === 'Proposed' || p.status === 'Declined') && (
                <button className="btn btn-sm btn-danger" disabled={remove.isPending} onClick={() => confirm('Remove this plan?') && remove.mutate(p.plan_id)}>
                  Remove
                </button>
              )}
            </div>
            {p.notes && (
              <p className="plan-notes">
                <strong>Notes for you:</strong> {p.notes}
              </p>
            )}
            <div className="table-wrap">
              <table className="plan-table">
                <thead>
                  <tr>
                    <th>Procedure</th>
                    <th>Tooth</th>
                    <th>Estimated cost</th>
                    <th></th>
                  </tr>
                </thead>
                {/* The rows below only ever show a Done badge. There is deliberately no checkbox or button
                    to mark a procedure done from the plan: a procedure becomes done only through a visit
                    record, which is what carries the notes, the materials and the closure of the
                    appointment. A shortcut here would skip the clinical record. The progress metric above
                    points at the visit form instead. */}
                <tbody>
                  {p.items.map((i) => (
                    <tr key={i.item_id}>
                      <td>{i.service_name}</td>
                      <td>{i.tooth ?? '-'}</td>
                      <td>{peso(i.price)}</td>
                      <td>{i.done_at ? <Badge status="Done" /> : ''}</td>
                    </tr>
                  ))}
                  <tr className="total-row">
                    <td colSpan={2}>Total estimate</td>
                    <td>{peso(p.total)}</td>
                    <td></td>
                  </tr>
                </tbody>
              </table>
            </div>

            {p.status === 'Proposed' && (
              <div className="plan-actions">
                <span className="hint">{user.role === 'patient' ? 'Please review this plan:' : "Record the patient's answer:"}</span>
                <button className="btn btn-sm btn-primary" disabled={decide.isPending} onClick={() => startDecision(p.plan_id, 'Approved')}>
                  {user.role === 'patient' ? 'Approve' : 'Patient approved'}
                </button>
                <button className="btn btn-sm" disabled={decide.isPending} onClick={() => startDecision(p.plan_id, 'Declined')}>
                  {user.role === 'patient' ? 'Decline' : 'Patient declined'}
                </button>
              </div>
            )}
            {responding?.planId === p.plan_id && (
              <form
                className="sub-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  decide.mutate({ id: p.plan_id, decision: responding.decision, note: decisionNote });
                }}
              >
                <h3 className="form-step">
                  {user.role === 'patient'
                    ? `${responding.decision === 'Approved' ? 'Approve' : 'Decline'} this plan?`
                    : `Record that the patient ${responding.decision === 'Approved' ? 'approved' : 'declined'} this plan?`}
                </h3>
                <p className="hint">The decision note is optional and is saved separately from the dentist's plan notes.</p>
                <div className="field">
                  <label htmlFor={`decision-note-${p.plan_id}`}>Decision note (optional)</label>
                  <textarea
                    id={`decision-note-${p.plan_id}`}
                    rows={3}
                    maxLength={2000}
                    value={decisionNote}
                    onChange={(event) => setDecisionNote(event.target.value)}
                    placeholder={responding.decision === 'Declined' ? 'Optional reason or note' : 'Optional note'}
                  />
                </div>
                <button className="btn btn-primary" disabled={decide.isPending}>
                  {user.role === 'patient'
                    ? `Confirm ${responding.decision.toLowerCase()}`
                    : `Record patient ${responding.decision.toLowerCase()}`}
                </button>{' '}
                <button type="button" className="btn" disabled={decide.isPending} onClick={cancelDecision}>
                  Cancel
                </button>
              </form>
            )}
            {p.decision_note && (
              <div className="hint">
                <strong>Decision note:</strong> {p.decision_note}
              </div>
            )}
            {p.status === 'Declined' && user.role !== 'assistant' && (
              <div className="hint">
                Declined{p.decided_at ? ` on ${fmtStamp(p.decided_at)}` : ''}. Talk about other options, or <a href={bookHref}>book another consultation</a>.
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

type Row = { service_id: string; tooth: string };

function PlanForm({ patientId, onDone }: { patientId: number; onDone: () => void }) {
  const services = useQuery({ queryKey: ['services'], queryFn: () => api<Service[]>('GET', '/services') });
  const [diagnosis, setDiagnosis] = useState('');
  const [notes, setNotes] = useState('');
  const [rows, setRows] = useState<Row[]>([{ service_id: '', tooth: '' }]);

  const save = useApiMutation(
    () =>
      api('POST', `/records/${patientId}/plans`, {
        diagnosis,
        notes,
        items: rows.filter((r) => r.service_id).map((r) => ({ service_id: Number(r.service_id), tooth: r.tooth ? Number(r.tooth) : null })),
      }),
    { success: 'Treatment plan created. The patient was notified.', onSuccess: onDone, refresh: [['record', patientId]] },
  );

  const price = (id: string) => services.data?.find((s) => String(s.service_id) === id)?.price ?? 0;
  const total = rows.reduce((sum, r) => sum + price(r.service_id), 0);
  const setRow = (i: number, key: keyof Row, value: string) => setRows(rows.map((r, n) => (n === i ? { ...r, [key]: value } : r)));

  return (
    <form
      className="sub-form"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(undefined);
      }}
    >
      <div className="field">
        <label>Diagnosis</label>
        <textarea rows={2} required value={diagnosis} onChange={(e) => setDiagnosis(e.target.value)} />
      </div>
      <label>Recommended procedures</label>
      {rows.map((r, i) => (
        <div key={i} className="row" style={{ marginBottom: 10 }}>
          <div className="field">
            <select required value={r.service_id} onChange={(e) => setRow(i, 'service_id', e.target.value)}>
              <option value="">Choose a service...</option>
              {services.data?.map((s) => (
                <option key={s.service_id} value={s.service_id}>
                  {s.name} ({peso(s.price)})
                </option>
              ))}
            </select>
          </div>
          <div className="field" style={{ maxWidth: 130 }}>
            <input type="number" min={11} max={85} placeholder="Tooth (opt.)" value={r.tooth} onChange={(e) => setRow(i, 'tooth', e.target.value)} />
          </div>
          {rows.length > 1 && (
            <button type="button" className="btn btn-sm" onClick={() => setRows(rows.filter((_, n) => n !== i))}>
              Remove
            </button>
          )}
        </div>
      ))}
      <button type="button" className="btn btn-sm" onClick={() => setRows([...rows, { service_id: '', tooth: '' }])}>
        + Add procedure
      </button>
      <div className="summary">
        Estimated cost: <strong>{peso(total)}</strong>
      </div>
      <div className="field">
        <label>Notes for the patient (optional)</label>
        <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </div>
      <button className="btn btn-primary" disabled={save.isPending}>
        Propose plan
      </button>{' '}
      <button type="button" className="btn" onClick={onDone}>
        Cancel
      </button>
    </form>
  );
}
