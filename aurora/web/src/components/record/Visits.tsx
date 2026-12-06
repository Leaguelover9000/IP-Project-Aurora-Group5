// EMR: visits. The dentist records the consultation (complaint, findings, diagnosis), the procedure done
// (with the patient's consent, plan procedures done and materials taken from the inventory),
// and what comes after (observations, aftercare, follow-up date). Older visits can be corrected or removed.
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, dateStr, fmtDate, fmtTime } from '../../lib/api';
import type { InventoryItem, PatientRecord, TreatmentRecord } from '../../lib/types';
import { useApiMutation, useUser } from '../Page';

// The plan card's progress metric hands over to this form: it lives further down the same page, so the
// button asks for it through the document instead of a router or lifted state.
export const OPEN_VISIT_FORM_EVENT = 'aurora:open-visit-form';
const VISIT_FORM_ID = 'record-visit-form';

// the text parts of a visit, in the order they happen
const TEXTS = [
  ['chief_complaint', 'Chief complaint'],
  ['findings', 'Examination findings'],
  ['diagnosis', 'Diagnosis'],
  ['treatment', 'Procedure performed'],
  ['materials_used', 'Materials used'],
  ['post_op_notes', 'Post-treatment observations'],
  ['aftercare', 'Aftercare instructions'],
  ['notes', 'Clinical notes'],
] as const;
type TextKey = (typeof TEXTS)[number][0];

type Form = Record<TextKey, string> & {
  appointment_id: string;
  visit_date: string;
  teeth: string;
  consent_given: boolean;
  follow_up_date: string;
};

const toForm = (t?: TreatmentRecord): Form => ({
  appointment_id: t?.appointment_id ? String(t.appointment_id) : '',
  visit_date: t?.visit_date ?? dateStr(),
  teeth: t?.teeth ?? '',
  consent_given: t?.consent_given ?? false,
  follow_up_date: t?.follow_up_date ?? '',
  ...(Object.fromEntries(TEXTS.map(([k]) => [k, t?.[k] ?? ''])) as Record<TextKey, string>),
});

export default function Visits({ patientId, data, startVisit }: { patientId: number; data: PatientRecord; startVisit: number | null }) {
  const user = useUser();
  const canWrite = user.role === 'dentist' || user.role === 'admin';
  const [editing, setEditing] = useState<number | null>(null);
  // the form is open straight away when the dentist comes from the queue ("Open chart")
  const [adding, setAdding] = useState(startVisit !== null);
  const [wantsFocus, setWantsFocus] = useState(false);

  // "Record a visit" on a treatment plan opens this form; a second effect then scrolls to it and focuses it,
  // because the form does not exist in the DOM at the moment the button is clicked.
  useEffect(() => {
    const open = () => {
      setAdding(true);
      setWantsFocus(true);
    };
    document.addEventListener(OPEN_VISIT_FORM_EVENT, open);
    return () => document.removeEventListener(OPEN_VISIT_FORM_EVENT, open);
  }, []);

  useEffect(() => {
    if (!adding || !wantsFocus) return;
    const form = document.getElementById(VISIT_FORM_ID);
    const firstField = form?.querySelector<HTMLElement>('input, select, textarea');
    // centre the first field, not the whole form: the form is taller than the viewport, so centring it
    // would drop the dentist halfway down section 2
    (firstField ?? form)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    firstField?.focus({ preventScroll: true });
    setWantsFocus(false);
  }, [adding, wantsFocus]);

  const remove = useApiMutation((id: number) => api('DELETE', `/records/treatments/${id}`), {
    success: 'Visit removed.',
    refresh: [['record', patientId], ['records']],
  });
  const mine = (t: TreatmentRecord) => user.role === 'admin' || (user.role === 'dentist' && t.dentist_id === user.dentist_id);

  return (
    <>
      {canWrite && adding && <VisitForm patientId={patientId} data={data} startVisit={startVisit} onDone={() => setAdding(false)} />}
      <div className="card">
        <div className="card-head">
          <h2>Visit history</h2>
          {canWrite && !adding && (
            <button className="btn btn-sm btn-primary" onClick={() => setAdding(true)}>
              + Record a visit
            </button>
          )}
        </div>
        {data.treatments.length === 0 && <div className="empty">No visits recorded yet.</div>}
        {data.treatments.map((t) =>
          editing === t.record_id ? (
            <div key={t.record_id} className="visit">
              <VisitForm patientId={patientId} data={data} startVisit={null} edit={t} onDone={() => setEditing(null)} />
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
                {TEXTS.filter(([k]) => t[k]).map(([k, label]) => (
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

function VisitForm({
  patientId,
  data,
  startVisit,
  edit,
  onDone,
}: {
  patientId: number;
  data: PatientRecord;
  startVisit: number | null;
  edit?: TreatmentRecord;
  onDone?: () => void;
}) {
  // past and today's appointments can have a visit; the one from the queue ("Open chart") is picked already
  const visits = data.appointments.filter((v) => v.schedule_date <= dateStr());
  const fromQueue = visits.find((v) => v.appointment_id === startVisit);
  const [form, setForm] = useState<Form>(() =>
    edit ? toForm(edit) : { ...toForm(), appointment_id: fromQueue ? String(fromQueue.appointment_id) : '', chief_complaint: fromQueue?.reason ?? '' },
  );
  const [planItems, setPlanItems] = useState<number[]>([]);
  const [stock, setStock] = useState<{ item_id: string; quantity: string }[]>([]);

  const inventory = useQuery({
    queryKey: ['inventory'],
    queryFn: () => api<InventoryItem[]>('GET', '/inventory'),
    enabled: !edit,
  });
  const openItems = data.plans
    .filter((p) => p.status === 'Approved')
    .flatMap((p) => p.items.filter((i) => !i.done_at).map((i) => ({ ...i, plan: p.diagnosis })));

  const blank = () => {
    setForm(toForm());
    setPlanItems([]);
    setStock([]);
  };
  const refresh = [['record', patientId], ['records'], ['inventory'], ['appointments']];
  const save = useApiMutation(
    () => {
      const body = { ...form, appointment_id: form.appointment_id || null };
      return edit
        ? api('PUT', `/records/treatments/${edit.record_id}`, body)
        : api('POST', `/records/${patientId}/treatments`, {
            ...body,
            plan_item_ids: planItems,
            stock: stock.filter((s) => s.item_id).map((s) => ({ item_id: Number(s.item_id), quantity: Number(s.quantity) })),
          });
    },
    {
      success: edit ? 'Visit updated.' : 'Visit recorded.',
      onSuccess: () => {
        blank();
        onDone?.();
      },
      refresh,
    },
  );

  const set = (key: keyof Form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  function pickVisit(id: string) {
    const v = visits.find((x) => String(x.appointment_id) === id);
    setForm({ ...form, appointment_id: id, visit_date: v ? v.schedule_date : form.visit_date, chief_complaint: form.chief_complaint || v?.reason || '' });
  }
  const area = (key: TextKey, label: string, rows = 2, required = false) => (
    <div className="field">
      <label>{label}</label>
      <textarea rows={rows} required={required} value={form[key]} onChange={set(key)} />
    </div>
  );

  const body = (
    <form
      id={edit ? undefined : VISIT_FORM_ID}
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(undefined);
      }}
    >
      <h3 className="form-step">1. Consultation</h3>
      <div className="row" style={{ marginBottom: 16 }}>
        {!edit && (
          <div className="field">
            <label>Appointment</label>
            <select value={form.appointment_id} onChange={(e) => pickVisit(e.target.value)}>
              <option value="">None (walk-in or other)</option>
              {visits.map((v) => (
                <option key={v.appointment_id} value={v.appointment_id}>
                  {fmtDate(v.schedule_date)} {fmtTime(v.start_time)} - {v.service_name} ({v.doctor_name})
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="field" style={{ maxWidth: 200 }}>
          <label>Visit date</label>
          <input type="date" required max={dateStr()} value={form.visit_date} onChange={set('visit_date')} />
        </div>
        <div className="field" style={{ maxWidth: 200 }}>
          <label>Teeth</label>
          <input maxLength={100} placeholder="e.g. 36, 46" value={form.teeth} onChange={set('teeth')} />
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
      {!edit && openItems.length > 0 && (
        <div className="field">
          <label>Procedures from the approved plan done today</label>
          <p className="hint" style={{ margin: '0 0 10px' }}>
            Saving this visit is what marks a procedure done. Setting an appointment to Done does not.
          </p>
          {openItems.map((i) => (
            <label key={i.item_id} className="check">
              <input
                type="checkbox"
                checked={planItems.includes(i.item_id)}
                onChange={(e) => setPlanItems(e.target.checked ? [...planItems, i.item_id] : planItems.filter((x) => x !== i.item_id))}
              />
              {i.service_name}
              {i.tooth ? ` · tooth ${i.tooth}` : ''} <span className="hint">({i.plan})</span>
            </label>
          ))}
        </div>
      )}
      {area('materials_used', 'Materials used (notes)')}
      {!edit && (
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
                <input type="number" min={1} value={s.quantity} onChange={(e) => setStock(stock.map((x, n) => (n === i ? { ...x, quantity: e.target.value } : x)))} />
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
      )}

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
        {edit ? 'Save changes' : 'Save visit'}
      </button>{' '}
      <button type="button" className="btn" onClick={onDone}>
        Cancel
      </button>
    </form>
  );

  return edit ? (
    body
  ) : (
    <div className="card" id="new-visit">
      <h2>Record a visit</h2>
      {fromQueue && <div className="summary">Visit for today's appointment: {fromQueue.service_name}. Saving it marks the appointment Done.</div>}
      {body}
    </div>
  );
}
