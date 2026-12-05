// EMR: the list of patient records (admin: every patient, dentist: their own patients).
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, fmtDate } from '../../lib/api';
import type { RecordListItem } from '../../lib/types';
import { Page, useUser } from '../Page';
import { DataTable } from '../ui';

export default function RecordsPage() {
  return (
    <Page roles={['admin', 'dentist']}>
      <Records />
    </Page>
  );
}

function Records() {
  const isAdmin = useUser().role === 'admin';
  const [search, setSearch] = useState('');
  const { data = [], isPending, error } = useQuery({
    queryKey: ['records'],
    queryFn: () => api<RecordListItem[]>('GET', '/records'),
  });

  const q = search.trim().toLowerCase();
  const shown = q ? data.filter((p) => `${p.name} ${p.email} ${p.phone ?? ''}`.toLowerCase().includes(q)) : data;

  return (
    <div className="card">
      <div className="row" style={{ marginBottom: 14 }}>
        <div className="field" style={{ maxWidth: 320 }}>
          <label>Search</label>
          <input placeholder="Name, email or phone" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
      </div>
      <DataTable
        head={['Patient', 'Phone', 'Allergies', 'Last visit', '']}
        isPending={isPending}
        error={error}
        empty={q ? 'No patient matches your search.' : isAdmin ? 'No patients yet.' : 'You have no patients with appointments yet.'}
        rows={shown.map((p) => (
          <tr key={p.user_id}>
            <td>
              <strong>{p.name}</strong>
              <div className="hint">{p.email}</div>
            </td>
            <td>{p.phone || '-'}</td>
            <td>{p.allergies ? <span className="allergy-tag">{p.allergies}</span> : '-'}</td>
            <td>{p.last_visit ? fmtDate(p.last_visit) : '-'}</td>
            <td className="actions">
              <a className="btn btn-sm btn-primary" href={`/record?id=${p.user_id}`}>
                Open record
              </a>
            </td>
          </tr>
        ))}
      />
    </div>
  );
}
