// Today's queue: who is expected, who is waiting (in order of arrival) and who is with the dentist.
// Receptionist: confirm and check patients in. Dentist: call the next patient in and open their record.
// The page refreshes itself every 20 seconds.
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, dateStr, fmtDate, fmtTime } from '../../lib/api';
import type { Appointment, FollowUp } from '../../lib/types';
import { Page, useApiMutation, useUser } from '../Page';
import { Badge, DataTable } from '../ui';

export default function QueuePage() {
  return (
    <Page roles={['receptionist', 'dentist', 'assistant', 'admin']}>
      <Queue />
    </Page>
  );
}

const minutesSince = (iso: string) => Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));

function Queue() {
  const user = useUser();
  const front = user.role === 'receptionist' || user.role === 'admin'; // the front desk
  const clinical = user.role === 'dentist' || user.role === 'admin';
  const today = dateStr();

  const { data = [], isPending, error } = useQuery({
    queryKey: ['appointments', 'day', today],
    queryFn: () => api<Appointment[]>('GET', `/appointments?date=${today}`),
    refetchInterval: 20_000,
  });

  const refresh = [['appointments'], ['schedule'], ['follow-ups']];
  const setStatus = useApiMutation(
    ({ id, status }: { id: number; status: string }) => api('PATCH', `/appointments/${id}/status`, { status }),
    { success: (_d, v) => (v.status === 'Checked In' ? 'Patient checked in.' : `Marked ${v.status}.`), refresh },
  );
  const cancel = useApiMutation((id: number) => api('PATCH', `/appointments/${id}/cancel`), { success: 'Appointment cancelled.', refresh });
  const busy = setStatus.isPending || cancel.isPending;

  const byTime = (a: Appointment, b: Appointment) => a.start_time.localeCompare(b.start_time);
  const waiting = data.filter((a) => a.status === 'Checked In').sort((a, b) => (a.checked_in_at ?? '').localeCompare(b.checked_in_at ?? ''));
  const inChair = data.filter((a) => a.status === 'In Progress').sort(byTime);
  const expected = data.filter((a) => a.status === 'Pending' || a.status === 'Confirmed').sort(byTime);
  const finished = data.filter((a) => a.status === 'Done' || a.status === 'Cancelled').sort(byTime);

  const recordLink = (a: Appointment) => (
    <a className="btn btn-sm" href={`/record?id=${a.patient_id}`}>
      Record
    </a>
  );
  const who = (a: Appointment) => (
    <>
      <strong>{a.patient_name}</strong>
      <div className="hint">
        {fmtTime(a.start_time)} · {a.service_name}
        {user.role !== 'dentist' && ` · ${a.doctor_name}`}
      </div>
      {a.reason && <div className="hint">Reason: {a.reason}</div>}
    </>
  );

  return (
    <>
      {error && <div className="msg err">{error.message}</div>}
      <div className="tiles">
        <Tile label="Expected" value={expected.length} />
        <Tile label="Waiting" value={waiting.length} />
        <Tile label="With dentist" value={inChair.length} />
        <Tile label="Finished" value={finished.filter((a) => a.status === 'Done').length} />
      </div>

      <div className="queue-cols">
        <Column title="Waiting room" empty={isPending ? 'Loading...' : 'Nobody is waiting.'}>
          {waiting.map((a, i) => (
            <div key={a.appointment_id} className="queue-item">
              <span className="queue-no">{i + 1}</span>
              <div className="queue-body">
                {who(a)}
                <div className="hint">Waiting {minutesSince(a.checked_in_at ?? a.created_at)} min</div>
              </div>
              <div className="queue-actions">
                {clinical && (
                  <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => setStatus.mutate({ id: a.appointment_id, status: 'In Progress' })}>
                    Call in
                  </button>
                )}
                {recordLink(a)}
              </div>
            </div>
          ))}
        </Column>

        <Column title="With the dentist" empty="No one is in the chair.">
          {inChair.map((a) => (
            <div key={a.appointment_id} className="queue-item">
              <div className="queue-body">{who(a)}</div>
              <div className="queue-actions">
                {clinical && (
                  <a className="btn btn-sm btn-primary" href={`/record?id=${a.patient_id}&visit=${a.appointment_id}`}>
                    Open chart
                  </a>
                )}
                {clinical && (
                  <button className="btn btn-sm" disabled={busy} onClick={() => setStatus.mutate({ id: a.appointment_id, status: 'Done' })}>
                    Done
                  </button>
                )}
                {!clinical && recordLink(a)}
              </div>
            </div>
          ))}
        </Column>
      </div>

      <div className="card">
        <h2>Expected today</h2>
        <DataTable
          head={['Time', 'Patient', 'Service', 'Status', '']}
          isPending={isPending}
          error={null}
          empty="No more appointments expected today."
          rows={expected.map((a) => (
            <tr key={a.appointment_id}>
              <td>{fmtTime(a.start_time)}</td>
              <td>
                <strong>{a.patient_name}</strong>
                <div className="hint">
                  {a.patient_phone || 'No phone'}
                  {a.patient_confirmed_at && ' · confirmed by patient ✓'}
                </div>
              </td>
              <td>
                {a.service_name}
                {user.role !== 'dentist' && <div className="hint">{a.doctor_name}</div>}
              </td>
              <td>
                <Badge status={a.status} />
              </td>
              <td className="actions">
                {front && (
                  <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => setStatus.mutate({ id: a.appointment_id, status: 'Checked In' })}>
                    Check in
                  </button>
                )}
                {a.status === 'Pending' && user.role !== 'assistant' && (
                  <button className="btn btn-sm" disabled={busy} onClick={() => setStatus.mutate({ id: a.appointment_id, status: 'Confirmed' })}>
                    Confirm
                  </button>
                )}
                {front && (
                  <button
                    className="btn btn-sm btn-danger"
                    disabled={busy}
                    onClick={() => confirm('Cancel this appointment? The time slot will open up again.') && cancel.mutate(a.appointment_id)}
                  >
                    Cancel
                  </button>
                )}
              </td>
            </tr>
          ))}
        />
      </div>

      {finished.length > 0 && (
        <details className="card">
          <summary>
            <h2 style={{ display: 'inline' }}>Finished today ({finished.length})</h2>
          </summary>
          <DataTable
            head={['Time', 'Patient', 'Service', 'Status', '']}
            isPending={false}
            error={null}
            empty=""
            rows={finished.map((a) => (
              <tr key={a.appointment_id}>
                <td>{fmtTime(a.start_time)}</td>
                <td>{a.patient_name}</td>
                <td>{a.service_name}</td>
                <td>
                  <Badge status={a.status} />
                </td>
                <td className="actions">{a.status === 'Done' && recordLink(a)}</td>
              </tr>
            ))}
          />
        </details>
      )}

      {front && <FollowUps />}
    </>
  );
}

const Tile = ({ label, value }: { label: string; value: number }) => (
  <div className="tile">
    <span>{label}</span>
    <strong>{value}</strong>
  </div>
);

function Column({ title, empty, children }: { title: string; empty: string; children: ReactNode[] }) {
  return (
    <div className="card">
      <h2>{title}</h2>
      {children.length ? children : <div className="empty">{empty}</div>}
    </div>
  );
}

// Follow-ups the dentists asked for that nobody has booked yet.
function FollowUps() {
  const { data = [], isPending, error } = useQuery({
    queryKey: ['follow-ups'],
    queryFn: () => api<FollowUp[]>('GET', '/records/follow-ups'),
  });
  const today = dateStr();
  return (
    <div className="card">
      <h2>Follow-ups to book</h2>
      <DataTable
        head={['Patient', 'Recommended', 'Last visit', '']}
        isPending={isPending}
        error={error}
        empty="Every recommended follow-up is booked."
        rows={data.map((f) => (
          <tr key={f.record_id}>
            <td>
              <strong>{f.patient_name}</strong>
              <div className="hint">{f.patient_phone || 'No phone'}</div>
            </td>
            <td>
              {fmtDate(f.follow_up_date)} {f.follow_up_date < today && <Badge status="Overdue" />}
            </td>
            <td>
              {fmtDate(f.visit_date)}
              <div className="hint">{f.doctor_name ?? ''}</div>
            </td>
            <td className="actions">
              <a className="btn btn-sm btn-primary" href={`/book?patient=${f.patient_id}`}>
                Book
              </a>
            </td>
          </tr>
        ))}
      />
    </div>
  );
}
