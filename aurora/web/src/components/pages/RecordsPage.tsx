// EMR: every patient's record (admin, receptionist, assistant), and registering walk-in patients (front desk).
// Dentists open records from their appointments and the queue.
import { useState, type SubmitEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, fmtDate } from '../../lib/api';
import type { RecordListItem } from '../../lib/types';
import { Page, useApiMutation, useUser } from '../Page';
import { DataTable } from '../ui';

export default function RecordsPage() {
  return (
    <Page roles={['admin', 'receptionist', 'assistant']}>
      <Records />
    </Page>
  );
}

const EMPTY = { name: '', email: '', phone: '', password: '' };

// Creates an account for a walk-in or phone-in patient, so the admin can book for them and keep their record.
function AddPatient() {
  const [form, setForm] = useState(EMPTY);
  const add = useApiMutation((body: typeof form) => api('POST', '/patients', body), {
    success: 'Patient added.',
    onSuccess: () => setForm(EMPTY),
    refresh: [['records'], ['patients']],
  });

  function submit(e: SubmitEvent) {
    e.preventDefault();
    add.mutate(form);
  }
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });

  return (
    <div className="card">
      <h2>Add patient</h2>
      <form className="row" onSubmit={submit}>
        <div className="field">
          <label>Full name</label>
          <input required value={form.name} onChange={set('name')} />
        </div>
        <div className="field">
          <label>Email</label>
          <input type="email" required value={form.email} onChange={set('email')} />
        </div>
        <div className="field">
          <label>Phone</label>
          <input value={form.phone} onChange={set('phone')} />
        </div>
        <div className="field">
          <label>Password</label>
          <input type="password" minLength={6} required value={form.password} onChange={set('password')} />
        </div>
        <button className="btn btn-primary" disabled={add.isPending}>
          Add patient
        </button>
      </form>
    </div>
  );
}

function Records() {
  const front = useUser().role !== 'assistant';
  const [search, setSearch] = useState('');
  const { data = [], isPending, error } = useQuery({
    queryKey: ['records'],
    queryFn: () => api<RecordListItem[]>('GET', '/records'),
  });

  const q = search.trim().toLowerCase();
  const shown = q ? data.filter((p) => `${p.name} ${p.email} ${p.phone ?? ''}`.toLowerCase().includes(q)) : data;

  return (
    <>
    {front && <AddPatient />}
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
        empty={q ? 'No patient matches your search.' : 'No patients yet.'}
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
              {front && (
                <a className="btn btn-sm" href={`/book?patient=${p.user_id}`}>
                  Book
                </a>
              )}
            </td>
          </tr>
        ))}
      />
    </div>
    </>
  );
}
