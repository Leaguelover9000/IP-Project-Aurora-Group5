import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, dateStr, fmtDate, fmtRange, peso } from '../../lib/api';
import type { Dentist, Message, Patient, Service, Slot } from '../../lib/types';
import { Page, useApiMutation, useUser } from '../Page';

export default function BookPage() {
  return (
    <Page roles={['patient', 'admin', 'receptionist']}>
      <Book />
    </Page>
  );
}

function Book() {
  const user = useUser();
  const isAdmin = user.role !== 'patient'; // admin or receptionist booking for a patient

  // What the user picked. An empty value means "use the first one in the list".
  // ?dentist=2 (and, for the admin, ?patient=5) in the address preselects a dentist (patient).
  const [patientId, setPatientId] = useState(() => new URLSearchParams(location.search).get('patient') ?? '');
  const [dentistId, setDentistId] = useState(() => new URLSearchParams(location.search).get('dentist') ?? '');
  const [serviceId, setServiceId] = useState('');
  const [date, setDate] = useState<string | null>(null); // null = first date with open slots
  const [slotId, setSlotId] = useState<number | null>(null);
  const [reason, setReason] = useState('');

  const patients = useQuery({
    queryKey: ['patients'],
    queryFn: () => api<Patient[]>('GET', '/patients'),
    enabled: isAdmin,
  });
  const dentists = useQuery({ queryKey: ['dentists'], queryFn: () => api<Dentist[]>('GET', '/dentists') });
  const services = useQuery({ queryKey: ['services'], queryFn: () => api<Service[]>('GET', '/services') });

  const patient = patientId || String(patients.data?.[0]?.user_id ?? '');
  const dentist = dentistId || String(dentists.data?.[0]?.dentist_id ?? '');
  const service = services.data?.find((s) => String(s.service_id) === serviceId) ?? services.data?.[0];

  // every upcoming slot of this dentist (open and booked) -> drawn on the calendar
  const allSlots = useQuery({
    queryKey: ['schedule', dentist],
    queryFn: () => api<Slot[]>('GET', `/dentists/${dentist}/schedule?include_booked=1`),
    enabled: !!dentist,
  });
  const byDate = new Map<string, Slot[]>();
  for (const s of allSlots.data ?? []) byDate.set(s.schedule_date, [...(byDate.get(s.schedule_date) ?? []), s]);
  const openDates = [...byDate.keys()].filter((d) => byDate.get(d)!.some((s) => s.status === 'Open'));
  const day = date ?? openDates[0] ?? '';
  const daySlots = byDate.get(day) ?? [];
  const slot = daySlots.find((s) => s.schedule_id === slotId) ?? null;

  const book = useApiMutation(
    (body: { schedule_id: number; service_id: number; reason: string; patient_id?: number }) => api<Message>('POST', '/appointments', body),
    {
      success: 'Appointment booked! Status: Pending until the dentist confirms.',
      onSuccess: () => {
        setSlotId(null);
        setReason('');
      },
      // refresh either way: the slot is taken now, or somebody else took it first
      refresh: [['schedule'], ['appointments']],
    },
  );

  function pickDentist(id: string) {
    setDentistId(id);
    setDate(null);
    setSlotId(null);
  }
  function pickDate(d: string) {
    setDate(d);
    setSlotId(null);
  }

  const loadError = patients.error || dentists.error || services.error || allSlots.error;
  const canBook = !!slot && !!service && (!isAdmin || !!patient) && !book.isPending;

  return (
    <>
      <h1>{isAdmin ? 'Book for a Patient' : 'Book an Appointment'}</h1>
      <p className="subtitle">Pick a dentist, then a day on the calendar and one of its open times.</p>
      {loadError && <div className="msg err">{loadError.message}</div>}

      <div className="card">
        <h2>1. Choose dentist and service</h2>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          {isAdmin && (
            <div className="field">
              <label>Patient</label>
              <select value={patient} onChange={(e) => setPatientId(e.target.value)}>
                {patients.data?.length === 0 && <option value="">No patients yet</option>}
                {patients.data?.map((p) => (
                  <option key={p.user_id} value={p.user_id}>
                    {p.name} ({p.email})
                  </option>
                ))}
              </select>
              <span className="hint">
                New patient? <a href="/records">Add one here</a>.
              </span>
            </div>
          )}
          <div className="field">
            <label>Dentist</label>
            <select value={dentist} onChange={(e) => pickDentist(e.target.value)}>
              {dentists.data?.map((d) => (
                <option key={d.dentist_id} value={d.dentist_id}>
                  {d.name} - {d.specialization}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Service</label>
            <select value={service?.service_id ?? ''} onChange={(e) => setServiceId(e.target.value)}>
              {services.data?.map((s) => (
                <option key={s.service_id} value={s.service_id}>
                  {s.name} ({peso(s.price)})
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>

      <div className="card">
        <h2>2. Choose a date and time</h2>
        {allSlots.isSuccess && openDates.length === 0 && (
          <div className="hint" style={{ marginBottom: 14 }}>
            This dentist has no open slots right now. Try another dentist.
          </div>
        )}
        <div className="cal-layout">
          <Calendar
            key={dentist}
            byDate={byDate}
            selected={day}
            firstOpen={openDates[0]}
            lastDate={[...byDate.keys()].at(-1)}
            onPick={pickDate}
          />
          <div>
            <div className="cal-day-title">{day ? fmtDate(day) : 'Pick a day'}</div>
            <div className="slots">
              {!dentist || allSlots.isPending ? (
                <span className="hint">Loading...</span>
              ) : !day ? (
                <span className="hint">Days with open times are highlighted on the calendar.</span>
              ) : (
                daySlots.map((s) => {
                  const taken = s.status === 'Booked';
                  return (
                    <button
                      key={s.schedule_id}
                      type="button"
                      disabled={taken}
                      title={taken ? 'Already booked' : undefined}
                      className={`slot ${s.schedule_id === slotId ? 'selected' : ''} ${taken ? 'booked' : ''}`}
                      onClick={() => setSlotId(s.schedule_id)}
                    >
                      {fmtRange(s.start_time, s.end_time)}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
        <div className="field" style={{ marginTop: 20, marginBottom: 0 }}>
          <label>Reason for the visit (optional)</label>
          <input maxLength={255} placeholder="e.g. Toothache on the lower left, bleeding gums" value={reason} onChange={(e) => setReason(e.target.value)} />
        </div>
        {slot && (
          <div className="summary">
            <strong>{slot.doctor_name}</strong> on {fmtDate(slot.schedule_date)}, {fmtRange(slot.start_time, slot.end_time)}
            {service && ` · ${service.name} (${peso(service.price)})`}
          </div>
        )}
        <button
          className="btn btn-primary"
          style={{ marginTop: 20 }}
          disabled={!canBook}
          onClick={() =>
            slot &&
            service &&
            book.mutate({
              schedule_id: slot.schedule_id,
              service_id: service.service_id,
              reason,
              ...(isAdmin ? { patient_id: Number(patient) } : {}),
            })
          }
        >
          Book appointment
        </button>
      </div>
    </>
  );
}

// ---------- month calendar ----------
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ymd = (y: number, m: number, d: number) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

// Shows one month. Days with open slots can be clicked and show how many are left; fully booked days say "Full".
function Calendar({
  byDate,
  selected,
  firstOpen,
  lastDate,
  onPick,
}: {
  byDate: Map<string, Slot[]>;
  selected: string;
  firstOpen?: string;
  lastDate?: string;
  onPick: (date: string) => void;
}) {
  const today = dateStr();
  const monthOf = (d: string) => ({ y: +d.slice(0, 4), m: +d.slice(5, 7) - 1 });
  // starts on the month of the selected day (or the first open day), and follows it when it changes
  const [shown, setShown] = useState<{ y: number; m: number } | null>(null);
  const { y, m } = shown ?? monthOf(selected || firstOpen || today);

  const first = monthOf(today);
  const last = monthOf(lastDate && lastDate > today ? lastDate : today);
  const canPrev = y > first.y || (y === first.y && m > first.m);
  const canNext = y < last.y || (y === last.y && m < last.m);
  const move = (step: number) => setShown({ y: m + step < 0 ? y - 1 : m + step > 11 ? y + 1 : y, m: (m + step + 12) % 12 });

  const blanks = new Date(y, m, 1).getDay();
  const days = new Date(y, m + 1, 0).getDate();
  const title = new Date(y, m, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });

  return (
    <div className="cal">
      <div className="cal-head">
        <button type="button" className="btn btn-sm" disabled={!canPrev} onClick={() => move(-1)} aria-label="Previous month">
          ‹
        </button>
        <strong>{title}</strong>
        <button type="button" className="btn btn-sm" disabled={!canNext} onClick={() => move(1)} aria-label="Next month">
          ›
        </button>
      </div>
      <div className="cal-grid">
        {WEEKDAYS.map((w) => (
          <div key={w} className="cal-weekday">
            {w}
          </div>
        ))}
        {Array.from({ length: blanks }, (_, i) => (
          <div key={'b' + i} />
        ))}
        {Array.from({ length: days }, (_, i) => {
          const d = ymd(y, m, i + 1);
          const slots = byDate.get(d) ?? [];
          const open = slots.filter((s) => s.status === 'Open').length;
          const full = slots.length > 0 && open === 0;
          return (
            <button
              key={d}
              type="button"
              disabled={open === 0}
              className={`cal-day ${open ? 'has-open' : ''} ${full ? 'full' : ''} ${d === selected ? 'selected' : ''} ${d === today ? 'today' : ''}`}
              onClick={() => onPick(d)}
            >
              <span>{i + 1}</span>
              {open > 0 && <small>{open} open</small>}
              {full && <small>Full</small>}
            </button>
          );
        })}
      </div>
    </div>
  );
}
