// The appointments list for the dentist (their own) and for the admin and receptionist (everyone's).
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, dateStr, fmtDate, fmtRange, peso } from '../../lib/api';
import type { Appointment, Role } from '../../lib/types';
import { Page, useApiMutation, useUser } from '../Page';
import { Badge, DataTable, STATUS_FILTERS } from '../ui';

export default function AppointmentsPage({ roles }: { roles: Role[] }) {
  return (
    <Page roles={roles}>
      <Appointments />
    </Page>
  );
}

function Appointments() {
  const role = useUser().role;
  const isAdmin = role !== 'dentist'; // admin or receptionist: everyone's appointments
  const today = dateStr();
  const [status, setStatus] = useState('');

  const { data = [], isPending, error } = useQuery({
    queryKey: ['appointments', status],
    queryFn: () => api<Appointment[]>('GET', '/appointments' + (status ? `?status=${status}` : '')),
  });

  const refresh = [['appointments'], ['schedule'], ['schedules']];
  const changeStatus = useApiMutation(
    ({ id, status }: { id: number; status: 'Confirmed' | 'Checked In' | 'Done' }) => api('PATCH', `/appointments/${id}/status`, { status }),
    { success: (_d, v) => `Appointment marked ${v.status}.`, refresh },
  );
  const cancel = useApiMutation((id: number) => api('PATCH', `/appointments/${id}/cancel`), {
    success: 'Appointment cancelled.',
    refresh,
  });
  const busy = changeStatus.isPending || cancel.isPending;

  return (
    <div className="card">
      <div className="row" style={{ marginBottom: 14 }}>
        <div className="field" style={{ maxWidth: 220 }}>
          <label>Show</label>
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All appointments</option>
            {STATUS_FILTERS.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </div>
        {isAdmin && (
          <a className="btn btn-primary" href="/book">
            + Book for a patient
          </a>
        )}
      </div>
      <DataTable
        head={
          isAdmin
            ? ['Date', 'Time', 'Patient', 'Dentist', 'Service', 'Price', 'Status', '']
            : ['Date', 'Time', 'Patient', 'Phone', 'Service', 'Status', '']
        }
        isPending={isPending}
        error={error}
        empty="No appointments to show."
        rows={data.map((a) => {
          const upcoming = a.status === 'Pending' || a.status === 'Confirmed';
          const open = upcoming || a.status === 'Checked In' || a.status === 'In Progress';
          return (
            <tr key={a.appointment_id}>
              <td>{fmtDate(a.schedule_date)}</td>
              <td>{fmtRange(a.start_time, a.end_time)}</td>
              <td>
                {a.patient_name}
                {a.patient_confirmed_at && upcoming && <div className="hint">Confirmed by patient ✓</div>}
              </td>
              {isAdmin ? <td>{a.doctor_name}</td> : <td>{a.patient_phone || '-'}</td>}
              <td>{a.service_name}</td>
              {isAdmin && <td>{peso(a.price)}</td>}
              <td>
                <Badge status={a.status} />
              </td>
              <td className="actions">
                {(isAdmin || a.status !== 'Cancelled') && (
                  <a className="btn btn-sm" href={`/record?id=${a.patient_id}`}>
                    Record
                  </a>
                )}
                {a.status === 'Pending' && (
                  <button
                    className="btn btn-sm btn-primary"
                    disabled={busy}
                    onClick={() => changeStatus.mutate({ id: a.appointment_id, status: 'Confirmed' })}
                  >
                    Confirm
                  </button>
                )}
                {upcoming && isAdmin && a.schedule_date === today && (
                  <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => changeStatus.mutate({ id: a.appointment_id, status: 'Checked In' })}>
                    Check in
                  </button>
                )}
                {open && role !== 'receptionist' && (
                  <button className="btn btn-sm" disabled={busy} onClick={() => changeStatus.mutate({ id: a.appointment_id, status: 'Done' })}>
                    {isAdmin ? 'Done' : 'Mark done'}
                  </button>
                )}
                {upcoming && isAdmin && (
                  <button
                    className="btn btn-sm btn-danger"
                    disabled={busy}
                    onClick={() =>
                      confirm('Cancel this appointment? The time slot will open up again.') && cancel.mutate(a.appointment_id)
                    }
                  >
                    Cancel
                  </button>
                )}
              </td>
            </tr>
          );
        })}
      />
    </div>
  );
}
