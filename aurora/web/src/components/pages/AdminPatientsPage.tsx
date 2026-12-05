import { useState, type SubmitEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import type { Patient } from '../../lib/types';
import { Page, useApiMutation } from '../Page';
import { DataTable } from '../ui';

export default function AdminPatientsPage() {
  return (
    <Page roles={['admin']}>
      <AdminPatients />
    </Page>
  );
}

const EMPTY = { name: '', email: '', phone: '', password: '' };

function AdminPatients() {
  const [form, setForm] = useState(EMPTY);
  const { data = [], isPending, error } = useQuery({
    queryKey: ['patients'],
    queryFn: () => api<Patient[]>('GET', '/patients'),
  });

  const add = useApiMutation((body: typeof form) => api('POST', '/patients', body), {
    success: 'Patient added.',
    onSuccess: () => setForm(EMPTY),
    refresh: [['patients']],
  });

  function submit(e: SubmitEvent) {
    e.preventDefault();
    add.mutate(form);
  }
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });

  return (
    <>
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

      <div className="card">
        <h2>All patients</h2>
        <DataTable
          head={['Name', 'Email', 'Phone', '']}
          isPending={isPending}
          error={error}
          empty="No patients yet."
          rows={data.map((p) => (
            <tr key={p.user_id}>
              <td>{p.name}</td>
              <td>{p.email}</td>
              <td>{p.phone || '-'}</td>
              <td className="actions">
                <a className="btn btn-sm" href={`/record?id=${p.user_id}`}>
                  Record
                </a>
                <a className="btn btn-sm" href="/book">
                  Book
                </a>
              </td>
            </tr>
          ))}
        />
      </div>
    </>
  );
}
