import { useQuery } from '@tanstack/react-query';
import { api, peso } from '../../lib/api';
import type { Dentist, Service } from '../../lib/types';
import { Page } from '../Page';
import { DataTable } from '../ui';

export default function DentistsPage() {
  return (
    <Page roles={['patient']}>
      <Dentists />
    </Page>
  );
}

function Dentists() {
  const dentists = useQuery({ queryKey: ['dentists'], queryFn: () => api<Dentist[]>('GET', '/dentists') });
  const services = useQuery({ queryKey: ['services'], queryFn: () => api<Service[]>('GET', '/services') });

  return (
    <>
      <h1>Our Dentists</h1>
      <p className="subtitle">Choose a dentist to see their available schedule.</p>
      {dentists.error && <div className="msg err">{dentists.error.message}</div>}
      <div className="grid">
        {dentists.data?.map((d) => (
          <div key={d.dentist_id} className="card dentist-card">
            <h2>{d.name}</h2>
            <div className="spec">{d.specialization}</div>
            <p>{d.email}</p>
            {d.phone && <p>{d.phone}</p>}
            <a className="btn btn-primary" href={`/book?dentist=${d.dentist_id}`}>
              View schedule &amp; book
            </a>
          </div>
        ))}
      </div>

      <h1 style={{ marginTop: 32 }}>Services</h1>
      <p className="subtitle">What we offer and how much it costs.</p>
      <div className="card">
        <DataTable
          head={['Service', 'Duration', 'Price']}
          isPending={services.isPending}
          error={services.error}
          empty="No services yet."
          rows={(services.data ?? []).map((s) => (
            <tr key={s.service_id}>
              <td>{s.name}</td>
              <td>{s.duration_minutes} min</td>
              <td>{peso(s.price)}</td>
            </tr>
          ))}
        />
      </div>
    </>
  );
}
