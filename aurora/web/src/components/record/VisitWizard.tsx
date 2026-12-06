// EMR: recording a visit, one step at a time. The old single form asked for sixteen fields at once, so a
// mistake in the diagnosis was found by the server after the whole thing had been filled in. This asks for
// the visit in the order it happens - when, what was found, what was done, what comes after - refuses to
// move on while a step is invalid, and shows exactly what will be saved before it saves it.
// Every rule here is the server's own (visitFields() in server/src/routes/records.ts), word for word.
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, dateStr, fmtDate, fmtTime } from '../../lib/api';
import type { InventoryItem, PatientRecord } from '../../lib/types';
import { useApiMutation, useUser } from '../Page';
import { blankVisit, dayAfter, isRealDate, lengthError, VISIT_ERROR, VISIT_LIMITS, type VisitValues } from './visitForm';

const WIZARD_ID = 'new-visit';
const STEPS = ['Visit', 'Clinical record', 'What was done', 'Wrap-up', 'Review & save'] as const;

// What each step asks for, and which of its fields are required. The required ones are named here, so the
// asterisks on the fields below are never the only clue.
const INTROS = [
  'When this visit happened. Required: the visit date (*). The appointment is optional: leave it empty for a walk-in.',
  'What you found and what you did. Required: the diagnosis (*), and the consent tick once a procedure is entered.',
  'Procedures from an approved plan that were done today, and the materials taken from the inventory. Nothing here is required.',
  'What comes next. Nothing here is required; a follow-up date, if you give one, must be after the visit.',
  'Everything below is exactly what will be saved. One last look, then save it.',
];

type StockRow = { item_id: string; quantity: string };

export default function VisitWizard({
  patientId,
  data,
  startVisit,
  onDone,
}: {
  patientId: number;
  data: PatientRecord;
  startVisit: number | null;
  onDone: () => void;
}) {
  const user = useUser();
  // past and today's appointments can have a visit; the one from the queue ("Open chart") is picked already
  const visits = data.appointments.filter((v) => v.schedule_date <= dateStr());
  const fromQueue = visits.find((v) => v.appointment_id === startVisit);

  const [step, setStep] = useState(1);
  const [form, setForm] = useState<VisitValues>(() => ({
    ...blankVisit(),
    appointment_id: fromQueue ? String(fromQueue.appointment_id) : '',
    chief_complaint: fromQueue?.reason ?? '',
  }));
  const [planItems, setPlanItems] = useState<number[]>([]);
  const [stock, setStock] = useState<StockRow[]>([]);

  const inventory = useQuery({ queryKey: ['inventory'], queryFn: () => api<InventoryItem[]>('GET', '/inventory') });

  // a new visit opens at the top of its card, with the cursor in the first field
  useEffect(() => {
    const card = document.getElementById(WIZARD_ID);
    card?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    card?.querySelector<HTMLElement>('input, select, textarea')?.focus({ preventScroll: true });
  }, []);

  const openItems = data.plans
    .filter((p) => p.status === 'Approved')
    .flatMap((p) => p.items.filter((i) => !i.done_at).map((i) => ({ ...i, planId: p.plan_id, plan: p.diagnosis })));

  const set = (key: keyof VisitValues) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  function pickVisit(id: string) {
    const v = visits.find((x) => String(x.appointment_id) === id);
    // the appointment's own reason is the chief complaint the patient booked with
    setForm({ ...form, appointment_id: id, visit_date: v ? v.schedule_date : form.visit_date, chief_complaint: form.chief_complaint || v?.reason || '' });
  }

  const appointment = visits.find((v) => String(v.appointment_id) === form.appointment_id) ?? null;
  const recordedUnder = appointment
    ? `${appointment.doctor_name}, the dentist of the chosen appointment`
    : user.role === 'dentist'
      ? `you, ${user.name}`
      : 'no dentist: an admin’s entry is not tied to one';

  const chosenMaterials = stock.filter((s) => s.item_id);
  const itemOf = (id: number) => inventory.data?.find((i) => i.item_id === id);

  // ---- the rules, step by step: the server's own, in the server's words ------------------------------
  function stepError(n: number): string | null {
    if (n === 1) {
      if (!isRealDate(form.visit_date)) return VISIT_ERROR.dateFormat;
      if (form.visit_date > dateStr()) return VISIT_ERROR.future;
      return null;
    }
    if (n === 2) {
      if (!form.diagnosis.trim()) return VISIT_ERROR.diagnosis;
      const long = lengthError(form, ['diagnosis', 'chief_complaint', 'treatment', 'findings', 'teeth']);
      if (long) return long;
      if (form.treatment.trim() && !form.consent_given) return VISIT_ERROR.consent;
      return null;
    }
    if (n === 3) {
      for (const row of chosenMaterials) {
        const quantity = Number(row.quantity);
        if (!Number.isInteger(quantity) || quantity < 1) return VISIT_ERROR.quantity;
      }
      return lengthError(form, ['materials_used']);
    }
    if (n === 4) {
      if (form.follow_up_date && (!isRealDate(form.follow_up_date) || form.follow_up_date <= form.visit_date)) {
        return VISIT_ERROR.followUp;
      }
      return lengthError(form, ['post_op_notes', 'aftercare', 'notes']);
    }
    return null; // the review step asks nothing of its own: it re-checks the four before it
  }

  const reasons = [1, 2, 3, 4].map((n) => [n, stepError(n)] as const);
  const firstInvalid = reasons.find(([, r]) => r !== null) ?? null;
  const blocked = stepError(step);
  const reason = blocked ?? (step === 5 && firstInvalid ? `Fix step ${firstInvalid[0]} first: ${firstInvalid[1]}` : null);

  // ---- saving -----------------------------------------------------------------------------------------
  const save = useApiMutation(
    () =>
      api('POST', `/records/${patientId}/treatments`, {
        ...form,
        appointment_id: form.appointment_id || null,
        plan_item_ids: planItems,
        stock: chosenMaterials.map((s) => ({ item_id: Number(s.item_id), quantity: Number(s.quantity) })),
      }),
    {
      success: 'Visit recorded.',
      onSuccess: () => {
        setForm(blankVisit());
        setPlanItems([]);
        setStock([]);
        setStep(1);
        onDone();
      },
      refresh: [['record', patientId], ['records'], ['inventory'], ['appointments']],
    },
  );

  function saveVisit() {
    // the review step cannot invent a shortcut past the server: the four steps are re-checked here
    if (firstInvalid) {
      setStep(firstInvalid[0]);
      return;
    }
    save.mutate(undefined);
  }

  const area = (key: keyof VisitValues, label: string, rows = 2, required = false) => (
    <div className="field">
      <label>
        {label}
        {required && ' *'}
      </label>
      <textarea rows={rows} required={required} maxLength={VISIT_LIMITS[key as keyof typeof VISIT_LIMITS]?.max} value={form[key] as string} onChange={set(key)} />
    </div>
  );

  const filled = (key: keyof VisitValues) => (form[key] as string).trim() !== '';

  return (
    <div className="card" id={WIZARD_ID}>
      <div className="card-head">
        <h2>Record a visit</h2>
        <button type="button" className="btn btn-sm" onClick={onDone}>
          Close
        </button>
      </div>
      {fromQueue && (
        <div className="summary">Visit for today's appointment: {fromQueue.service_name}. Saving it marks the appointment Done.</div>
      )}

      <ol className="stepper">
        {STEPS.map((name, i) => (
          <li key={name} className={i + 1 === step ? 'current' : i + 1 < step ? 'done' : undefined} aria-current={i + 1 === step ? 'step' : undefined}>
            <span className="step-no">{i + 1}</span>
            {name}
          </li>
        ))}
      </ol>
      <p className="hint wizard-intro">
        Step {step} of {STEPS.length} · {STEPS[step - 1]}. {INTROS[step - 1]}
      </p>

      {step === 1 && (
        <div className="row" style={{ marginBottom: 16 }}>
          <div className="field" style={{ maxWidth: 200 }}>
            <label>Visit date *</label>
            <input type="date" required max={dateStr()} value={form.visit_date} onChange={set('visit_date')} />
          </div>
          <div className="field">
            <label>Appointment (optional)</label>
            <select value={form.appointment_id} onChange={(e) => pickVisit(e.target.value)}>
              <option value="">None (walk-in or other)</option>
              {visits.map((v) => (
                <option key={v.appointment_id} value={v.appointment_id}>
                  {fmtDate(v.schedule_date)} {fmtTime(v.start_time)} - {v.service_name} ({v.doctor_name})
                </option>
              ))}
            </select>
          </div>
        </div>
      )}
      {step === 1 && <div className="summary">This visit will be recorded under {recordedUnder}.</div>}

      {step === 2 && (
        <>
          {area('chief_complaint', 'Chief complaint (what the patient says)')}
          {area('findings', 'Examination findings', 3)}
          {area('diagnosis', 'Diagnosis', 2, true)}
          <div className="row" style={{ marginBottom: 16 }}>
            <div className="field" style={{ maxWidth: 200 }}>
              <label>Teeth</label>
              <input maxLength={VISIT_LIMITS.teeth.max} placeholder="e.g. 36, 46" value={form.teeth} onChange={set('teeth')} />
            </div>
          </div>
          {area('treatment', 'Procedure performed (leave empty for a consultation only)')}
          <label className="check">
            <input type="checkbox" checked={form.consent_given} onChange={(e) => setForm({ ...form, consent_given: e.target.checked })} />
            Confirm that the patient gave consent before recording a procedure
          </label>
        </>
      )}

      {step === 3 && (
        <>
          {openItems.length > 0 ? (
            <div className="field">
              <label>Procedures from the approved plan done today</label>
              <p className="hint" style={{ margin: '0 0 10px' }}>
                Saving this visit is what marks a procedure done. Setting an appointment to Done does not.
              </p>
              {openItems.map((i) => {
                const completes = openItems.filter((o) => o.planId === i.planId).length === 1;
                return (
                  <label key={i.item_id} className="check">
                    <input
                      type="checkbox"
                      checked={planItems.includes(i.item_id)}
                      onChange={(e) => setPlanItems(e.target.checked ? [...planItems, i.item_id] : planItems.filter((x) => x !== i.item_id))}
                    />
                    {i.service_name}
                    {i.tooth ? ` · tooth ${i.tooth}` : ''} <span className="hint">(plan: {i.plan})</span>
                    {completes && planItems.includes(i.item_id) && <span className="hint"> · this completes the plan</span>}
                  </label>
                );
              })}
            </div>
          ) : (
            <div className="empty">No approved plan has a procedure left to do.</div>
          )}

          <div className="field">
            <label>Take materials from the inventory</label>
            {stock.map((s, i) => (
              <div key={i} className="row" style={{ marginBottom: 8 }}>
                <div className="field">
                  <select value={s.item_id} onChange={(e) => setStock(stock.map((x, n) => (n === i ? { ...x, item_id: e.target.value } : x)))}>
                    <option value="">Choose an item...</option>
                    {inventory.data?.map((it) => (
                      <option key={it.item_id} value={it.item_id}>
                        {it.name} ({it.quantity} {it.unit} left)
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field" style={{ maxWidth: 110 }}>
                  <label>Quantity</label>
                  <input
                    type="number"
                    min={1}
                    step={1}
                    value={s.quantity}
                    onChange={(e) => setStock(stock.map((x, n) => (n === i ? { ...x, quantity: e.target.value } : x)))}
                  />
                </div>
                <button type="button" className="btn btn-sm" onClick={() => setStock(stock.filter((_, n) => n !== i))}>
                  Remove
                </button>
              </div>
            ))}
            <div>
              <button type="button" className="btn btn-sm" onClick={() => setStock([...stock, { item_id: '', quantity: '1' }])}>
                + Add material
              </button>
            </div>
          </div>
          {area('materials_used', 'Materials used (notes)')}
        </>
      )}

      {step === 4 && (
        <>
          <div className="row" style={{ marginBottom: 16 }}>
            <div className="field" style={{ maxWidth: 240 }}>
              <label>Follow-up date (if needed)</label>
              <input type="date" min={dayAfter(form.visit_date)} value={form.follow_up_date} onChange={set('follow_up_date')} />
            </div>
          </div>
          {area('post_op_notes', 'Post-treatment observations')}
          {area('aftercare', 'Aftercare instructions for the patient')}
          {area('notes', 'Clinical notes', 3)}
        </>
      )}

      {step === 5 && (
        <dl className="info review">
          <div>
            <dt>Visit date</dt>
            <dd>{isRealDate(form.visit_date) ? fmtDate(form.visit_date) : form.visit_date}</dd>
          </div>
          <div>
            <dt>Appointment</dt>
            <dd>
              {appointment
                ? `${fmtDate(appointment.schedule_date)} ${fmtTime(appointment.start_time)} · ${appointment.service_name} (${appointment.doctor_name})`
                : 'None (walk-in or other)'}
            </dd>
          </div>
          <div>
            <dt>Recorded under</dt>
            <dd>{recordedUnder}</dd>
          </div>
          {filled('teeth') && (
            <div>
              <dt>Teeth</dt>
              <dd>{form.teeth}</dd>
            </div>
          )}
          <div className="wide">
            <dt>Diagnosis</dt>
            <dd>{form.diagnosis}</dd>
          </div>
          <div className="wide">
            <dt>Procedure performed</dt>
            <dd>
              {form.treatment.trim() ? (
                <>
                  {form.treatment} <span className="hint">· consent {form.consent_given ? 'given' : 'not given'}</span>
                </>
              ) : (
                <span className="hint">None: a consultation only.</span>
              )}
            </dd>
          </div>
          {filled('chief_complaint') && (
            <div className="wide">
              <dt>Chief complaint</dt>
              <dd>{form.chief_complaint}</dd>
            </div>
          )}
          {filled('findings') && (
            <div className="wide">
              <dt>Examination findings</dt>
              <dd>{form.findings}</dd>
            </div>
          )}
          <div className="wide">
            <dt>Plan procedures marked done</dt>
            <dd>
              {planItems.length === 0 ? (
                <span className="hint">None.</span>
              ) : (
                planItems.map((id) => {
                  const i = openItems.find((o) => o.item_id === id)!;
                  return (
                    <div key={id}>
                      {i.service_name}
                      {i.tooth ? ` · tooth ${i.tooth}` : ''} <span className="hint">(plan: {i.plan})</span>
                    </div>
                  );
                })
              )}
            </dd>
          </div>
          <div className="wide">
            <dt>Materials taken from the inventory</dt>
            <dd>
              {chosenMaterials.length === 0 ? (
                <span className="hint">None.</span>
              ) : (
                chosenMaterials.map((s) => {
                  const it = itemOf(Number(s.item_id));
                  return (
                    <div key={s.item_id}>
                      {s.quantity} {it?.unit ?? ''} {it?.name ?? 'item'}
                    </div>
                  );
                })
              )}
            </dd>
          </div>
          {filled('materials_used') && (
            <div className="wide">
              <dt>Materials used (notes)</dt>
              <dd>{form.materials_used}</dd>
            </div>
          )}
          {form.follow_up_date && (
            <div>
              <dt>Follow-up</dt>
              <dd>{fmtDate(form.follow_up_date)}</dd>
            </div>
          )}
          {filled('post_op_notes') && (
            <div className="wide">
              <dt>Post-treatment observations</dt>
              <dd>{form.post_op_notes}</dd>
            </div>
          )}
          {filled('aftercare') && (
            <div className="wide">
              <dt>Aftercare instructions</dt>
              <dd>{form.aftercare}</dd>
            </div>
          )}
          {filled('notes') && (
            <div className="wide">
              <dt>Clinical notes</dt>
              <dd>{form.notes}</dd>
            </div>
          )}
        </dl>
      )}

      <div className="wizard-nav">
        {step > 1 && (
          <button type="button" className="btn" onClick={() => setStep(step - 1)}>
            Back
          </button>
        )}
        {step < STEPS.length ? (
          <button type="button" className="btn btn-primary" disabled={!!blocked} onClick={() => setStep(step + 1)}>
            Next
          </button>
        ) : (
          <button type="button" className="btn btn-primary" disabled={!!reason || save.isPending} onClick={saveVisit}>
            Save visit
          </button>
        )}
        {reason && (
          <span className="step-reason" role="status">
            {reason}
          </span>
        )}
        <button type="button" className="btn" onClick={onDone} style={{ marginLeft: 'auto' }}>
          Cancel
        </button>
      </div>
    </div>
  );
}
