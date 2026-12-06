import { useQuery } from '@tanstack/react-query';
import { api, fmtDate, fmtRange, peso } from '../../lib/api';
import type { Appointment } from '../../lib/types';
import { Page, useApiMutation } from '../Page';
import { Badge, DataTable } from '../ui';

export default function MyAppointmentsPage() {
  return (
    <Page roles={['patient']}>
      <MyAppointments />
    </Page>
  );
}

function MyAppointments() {
  const { data = [], isPending, error } = useQuery({
    queryKey: ['appointments', 'me'],
    queryFn: () => api<Appointment[]>('GET', '/appointments/me'),
  });

  const cancel = useApiMutation((id: number) => api('PATCH', `/appointments/${id}/cancel`), {
    success: 'Appointment cancelled.',
    refresh: [['appointments'], ['schedule']],
  });
  // answers the reminder: "I will come"
  const attend = useApiMutation((id: number) => api<{ message: string }>('PATCH', `/appointments/${id}/attend`), {
    success: (d) => d.message,
    refresh: [['appointments']],
  });

  return (
    <div className="card">
      <DataTable
        head={['Date', 'Time', 'Dentist', 'Service', 'Price', 'Status', '']}
        isPending={isPending}
        error={error}
        empty={
          <>
            You have no appointments yet. <a href="/book">Book one now</a>.
          </>
        }
        rows={data.map((a) => (
          <tr key={a.appointment_id}>
            <td>{fmtDate(a.schedule_date)}</td>
            <td>{fmtRange(a.start_time, a.end_time)}</td>
            <td>{a.doctor_name}</td>
            <td>
              {a.service_name}
              {a.reason && <div className="hint">{a.reason}</div>}
            </td>
            <td>{peso(a.price)}</td>
            <td>
              <Badge status={a.status} />
            </td>
            <td className="actions">
              {['Pending', 'Confirmed'].includes(a.status) &&
                (a.patient_confirmed_at ? (
                  <span className="hint">You confirmed ✓ </span>
                ) : (
                  <button className="btn btn-sm btn-primary" disabled={attend.isPending} onClick={() => attend.mutate(a.appointment_id)}>
                    I'll be there
                  </button>
                ))}
              {['Pending', 'Confirmed'].includes(a.status) && (
                <button
                  className="btn btn-sm btn-danger"
                  disabled={cancel.isPending}
                  onClick={() => confirm('Cancel this appointment?') && cancel.mutate(a.appointment_id)}
                >
                  Cancel
                </button>
              )}
            </td>
          </tr>
        ))}
      />
    </div>
  );
}
