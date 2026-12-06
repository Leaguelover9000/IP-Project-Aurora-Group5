import { useRef, useState, type SubmitEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, dateStr } from '../../lib/api';
import type { DayCleared, Message, MySlot } from '../../lib/types';
import { Page, useApiMutation } from '../Page';
import { Badge } from '../ui';

// ---- small time helpers -------------------------------------------------------------------------
// Slots come back as "09:00:00", the form holds "09:00". Everything below works in minutes, so a
// range and its slots are one arithmetic, the same one the server does when it cuts the range.
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ymd = (y: number, m: number, d: number) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const toMin = (t: string) => {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
};
const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const clock = (t: string) => t.slice(0, 5);
const span = (start: string, end: string) => `${clock(start)}–${clock(end)}`;
const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

// "2026-12-25" -> "Thu 25 Dec" (plus the year when it is not this one)
function dayTitle(date: string) {
  const [y, m, d] = date.split('-').map(Number);
  const day = new Date(y, m - 1, d);
  const weekday = day.toLocaleDateString('en-US', { weekday: 'short' });
  const month = day.toLocaleDateString('en-US', { month: 'short' });
  return `${weekday} ${d} ${month}${y === new Date().getFullYear() ? '' : ` ${y}`}`;
}

// The browser's own wall clock as "YYYY-MM-DDTHH:MM", so it compares with a picked date and time the
// same way the server compares a slot with the clinic's clock.
const nowStamp = () => `${dateStr()}T${new Date().toTimeString().slice(0, 5)}`;

// ---- the public form's rule, kept exactly as it was -----------------------------------------------
// Changing From or the slot length moves To to From plus that length. Extending To is what makes more
// than one slot.
function endAfter(start: string, duration: number) {
  const [hours, minutes] = start.split(':').map(Number);
  const end = hours * 60 + minutes + duration;
  if (!Number.isFinite(end) || end >= 24 * 60) return '';
  return `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
}

export default function DentistSchedulePage() {
  return (
    <Page roles={['dentist']}>
      <DentistSchedule />
    </Page>
  );
}

interface Form {
  schedule_date: string;
  start_time: string;
  end_time: string;
  slot_minutes: string;
}

// ---- the preview ---------------------------------------------------------------------------------
// Every rule POST /api/schedules applies, worked out here from the same numbers: the form says what
// it will do (or why it cannot) before anything is sent. The rules appear in the server's own order,
// so the first refusal the dentist reads is the one the server would have sent back.
type Preview = { ok: true; count: number; text: string } | { ok: false; text: string };

const PRESETS: { label: string; from: string; to: string }[] = [
  { label: '09:00–12:00', from: '09:00', to: '12:00' },
  { label: '13:00–16:00', from: '13:00', to: '16:00' },
  { label: 'Whole day 09:00–16:00', from: '09:00', to: '16:00' },
];

function previewOf(form: Form, daySlots: MySlot[]): Preview {
  const { schedule_date: date, start_time: start, end_time: end, slot_minutes } = form;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, text: 'Pick a date first.' };
  if (!/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end)) {
    return { ok: false, text: 'Enter a start and an end time.' };
  }

  const from = toMin(start);
  const to = toMin(end);
  const total = to - from;
  if (total <= 0) return { ok: false, text: 'The end time must be later than the start time.' };
  if (`${date}T${start}` <= nowStamp()) return { ok: false, text: 'That time is in the past — slots can only be added ahead of now.' };

  // With no slot length the whole range is one slot; otherwise it is cut into equal pieces.
  const minutes = slot_minutes ? Number(slot_minutes) : 0;
  let count = 1;
  if (minutes) {
    if (!Number.isInteger(minutes) || minutes < 10) return { ok: false, text: 'The slot length must be at least 10 minutes.' };
    if (total % minutes !== 0) {
      // The way out is the nearest later boundary that does divide: 09:00–11:20 at 30 minutes says 11:30.
      const later = from + Math.ceil(total / minutes) * minutes;
      const suggestion = hhmm(later < 24 * 60 ? later : from + Math.floor(total / minutes) * minutes);
      return {
        ok: false,
        text: `${clock(start)}–${clock(end)} does not divide into ${minutes}-minute slots (${total} min) — use ${suggestion} instead.`,
      };
    }
    count = total / minutes;
  }
  if (count > 48) return { ok: false, text: `That would create ${count} slots; the limit is 48.` };

  const clash = daySlots.find((slot) => toMin(slot.start_time) < to && toMin(slot.end_time) > from);
  if (clash) return { ok: false, text: `You already have a slot overlapping ${span(clash.start_time, clash.end_time)} that day.` };

  const times: string[] = [];
  if (minutes) for (let m = from; m < to; m += minutes) times.push(`${hhmm(m)}–${hhmm(m + minutes)}`);
  else times.push(`${clock(start)}–${clock(end)}`);
  const list = times.length <= 3 ? times.join(', ') : `${times[0]}, ${times[1]}, … ${times[times.length - 1]}`;
  return { ok: true, count: times.length, text: `Creates ${plural(times.length, 'slot')} — ${list}` };
}

// ---- the page ------------------------------------------------------------------------------------
function DentistSchedule() {
  const [form, setForm] = useState<Form>({ schedule_date: dateStr(1), start_time: '09:00', end_time: '09:30', slot_minutes: '30' });
  // null = "the day that makes sense": today when it has slots, otherwise the next day with an open one
  const [picked, setPicked] = useState<string | null>(null);
  const formCard = useRef<HTMLDivElement>(null);

  const { data = [], isPending, error } = useQuery({
    queryKey: ['schedules', 'me'],
    queryFn: () => api<MySlot[]>('GET', '/schedules/me'),
  });

  // One day's slots, in the order the API sends them (date, then start time).
  const byDate = new Map<string, MySlot[]>();
  for (const slot of data) byDate.set(slot.schedule_date, [...(byDate.get(slot.schedule_date) ?? []), slot]);
  const openDates = [...byDate.keys()].filter((d) => byDate.get(d)!.some((s) => s.status === 'Open'));
  const today = dateStr(0);
  const day = picked ?? (byDate.has(today) ? today : openDates[0] ?? today);
  const daySlots = byDate.get(day) ?? [];
  const open = daySlots.filter((s) => s.status === 'Open').length;
  const booked = daySlots.length - open;

  const refresh = [['schedules'], ['schedule']];
  const add = useApiMutation((body: Form) => api<Message>('POST', '/schedules', { ...body, slot_minutes: body.slot_minutes || undefined }), {
    success: (res) => res.message,
    refresh,
    // Show the day that was just filled, so the new slots are right there.
    onSuccess: () => setPicked(form.schedule_date),
  });
  const remove = useApiMutation((id: number) => api('DELETE', `/schedules/${id}`), { success: 'Slot removed.', refresh });
  const clearDay = useApiMutation((date: string) => api<DayCleared>('DELETE', `/schedules?date=${date}`), {
    success: (res) =>
      res.removed === 0
        ? res.kept > 0
          ? `Nothing to remove — ${plural(res.kept, 'booked slot stays', 'booked slots stay')} because ${res.kept === 1 ? 'it is' : 'they are'} booked.`
          : 'That day had no open slots.'
        : `${plural(res.removed, 'open slot')} removed${res.kept ? `, ${res.kept} kept because ${res.kept === 1 ? 'it is' : 'they are'} booked` : ''}.`,
    refresh,
  });

  const preview = previewOf(form, byDate.get(form.schedule_date) ?? []);
  const set = (key: keyof Form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  const setStartTime = (start_time: string) =>
    setForm((current) => ({
      ...current,
      start_time,
      end_time: current.slot_minutes ? endAfter(start_time, Number(current.slot_minutes)) : current.end_time,
    }));
  const setSlotLength = (slot_minutes: string) =>
    setForm((current) => ({
      ...current,
      slot_minutes,
      end_time: slot_minutes ? endAfter(current.start_time, Number(slot_minutes)) : current.end_time,
    }));

  function submit(e: SubmitEvent) {
    e.preventDefault();
    if (preview.ok) add.mutate(form);
  }
  // "Add slots on this day": put that date in the form and take the dentist to it.
  function fillFromDay(date: string) {
    setForm({ ...form, schedule_date: date });
    formCard.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  return (
    <>
      <div className="card">
        <h2>What each day has left</h2>
        {error ? (
          <div className="msg err">{error.message}</div>
        ) : isPending ? (
          <div className="empty">Loading...</div>
        ) : (
          <div className="cal-layout">
            <Calendar
              key={day.slice(0, 7)}
              byDate={byDate}
              selected={day}
              lastDate={[...byDate.keys()].at(-1)}
              onPick={setPicked}
            />
            <div>
              <div className="cal-day-title" style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 16px', justifyContent: 'space-between' }}>
                <span>{dayTitle(day)}</span>
                {daySlots.length > 0 && (
                  <span className="hint" style={{ fontWeight: 700, paddingTop: 2 }}>
                    {`${plural(daySlots.length, 'slot')} · ${open} open · ${booked} booked`}
                  </span>
                )}
              </div>

              {daySlots.length === 0 ? (
                <div className="empty" style={{ padding: '18px 4px' }}>
                  No slots on this day
                </div>
              ) : (
                daySlots.map((s) => (
                  <div key={s.schedule_id} className="queue-item">
                    <span style={{ flex: 'none', minWidth: 94, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                      {span(s.start_time, s.end_time)}
                    </span>
                    <Badge status={s.status} />
                    <div className="queue-body">
                      {s.status === 'Open' ? (
                        <span className="hint">Open — nobody has booked this one.</span>
                      ) : (
                        <>
                          <div>
                            {s.patient_name ?? 'Unknown patient'}
                            {s.appointment_status ? ` (${s.appointment_status})` : ''}
                          </div>
                          {/* why there is no Remove on this row */}
                          <div className="hint">Booked, so it stays — cancel the appointment to free it.</div>
                        </>
                      )}
                    </div>
                    <div className="queue-actions">
                      {s.status === 'Open' && (
                        <button className="btn btn-sm btn-danger" disabled={remove.isPending} onClick={() => remove.mutate(s.schedule_id)}>
                          Remove
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}

              <div className="queue-actions" style={{ justifyContent: 'space-between', gap: 10, marginTop: 18 }}>
                <button type="button" className="btn btn-sm" onClick={() => fillFromDay(day)}>
                  Add slots on this day
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={open === 0 || clearDay.isPending}
                  title={open === 0 ? 'Every slot on this day is booked, so none can be removed' : undefined}
                  onClick={() =>
                    confirm(`Remove ${plural(open, 'open slot')} on ${dayTitle(day)}? Anything booked stays.`) &&
                    clearDay.mutate(day)
                  }
                >
                  Remove {plural(open, 'open slot')}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="card" ref={formCard}>
        <h2>Add available slots</h2>
        <form className="row" onSubmit={submit}>
          <div className="field">
            <label>Date</label>
            <input type="date" min={today} required value={form.schedule_date} onChange={set('schedule_date')} />
          </div>
          <div className="field">
            <label>From</label>
            <input type="time" required value={form.start_time} onChange={(e) => setStartTime(e.target.value)} />
          </div>
          <div className="field">
            <label>To</label>
            <input type="time" required value={form.end_time} onChange={set('end_time')} />
          </div>
          <div className="field">
            <label>Slot length</label>
            <select value={form.slot_minutes} onChange={(e) => setSlotLength(e.target.value)}>
              <option value="30">30 minutes</option>
              <option value="45">45 minutes</option>
              <option value="60">1 hour</option>
              <option value="">One slot (whole range)</option>
            </select>
          </div>
          <button className="btn btn-primary" disabled={!preview.ok || add.isPending}>
            {preview.ok ? (preview.count > 1 ? `Add ${preview.count} slots` : 'Add slot') : 'Add slots'}
          </button>
        </form>

        <div className="row" style={{ marginTop: 14, gap: 10, alignItems: 'center' }}>
          <span className="hint" style={{ fontWeight: 700 }}>
            Fill a session:
          </span>
          {PRESETS.map((preset) => (
            <button
              key={preset.label}
              type="button"
              className="btn btn-sm"
              onClick={() => setForm({ ...form, start_time: preset.from, end_time: preset.to })}
            >
              {preset.label}
            </button>
          ))}
        </div>

        {/* The outcome, before it is sent: what will be created, or the one rule that stops it. */}
        <p className={preview.ok ? 'summary' : 'msg err'} style={{ margin: '16px 0 0' }}>
          {preview.text}
        </p>

        <p className="hint" style={{ margin: '10px 0 0' }}>
          To starts as From plus the slot length; extend it to create consecutive slots. For example, 09:00 to 12:00 with 30-minute slots creates 6
          slots. A booked slot is somebody&apos;s appointment, so it stays until that appointment is cancelled.
        </p>
      </div>
    </>
  );
}

// ---- month calendar ------------------------------------------------------------------------------
// One month at a time, mirroring the patients' booking calendar: a day says how many slots are still
// open, "Full" when its slots are all booked, and nothing when it has none. A day with a booking is
// clickable even when nothing is open, because that is how "Full" gets an explanation.
function Calendar({
  byDate,
  selected,
  lastDate,
  onPick,
}: {
  byDate: Map<string, MySlot[]>;
  selected: string;
  lastDate?: string;
  onPick: (date: string) => void;
}) {
  const today = dateStr(0);
  const monthOf = (d: string) => ({ y: +d.slice(0, 4), m: +d.slice(5, 7) - 1 });
  const [shown, setShown] = useState<{ y: number; m: number } | null>(null);
  const { y, m } = shown ?? monthOf(selected || today);

  // Bounded to the months the dentist has slots in, plus today: there is nothing to see outside them.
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
              disabled={slots.length === 0}
              className={`cal-day ${open ? 'has-open' : ''} ${full ? 'full' : ''} ${slots.length ? 'has-booked' : ''} ${d === selected ? 'selected' : ''} ${d === today ? 'today' : ''}`}
              title={slots.length === 0 ? undefined : `${plural(slots.length, 'slot')}, ${open} open`}
              onClick={() => onPick(d)}
            >
              <span>{i + 1}</span>
              {open > 0 && <small>{open} open</small>}
              {full && <small>Full</small>}
            </button>
          );
        })}
      </div>
      <p className="hint" style={{ margin: '12px 0 0' }}>
        A number is how many slots are still open; <strong>Full</strong> means every slot that day is booked. Days with nothing are greyed out.
      </p>
    </div>
  );
}
