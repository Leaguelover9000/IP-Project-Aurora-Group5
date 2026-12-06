// Admin: user accounts. Create staff accounts, change roles, switch accounts off/on and reset passwords.
// Dentist accounts are made on the Dentists page (they also need a dentist profile).
import { useState, type SubmitEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, fmtStamp } from '../../lib/api';
import type { Role, UserAccount } from '../../lib/types';
import { Page, useApiMutation, useUser } from '../Page';
import { Badge, DataTable } from '../ui';

export default function UsersPage() {
  return (
    <Page roles={['admin']}>
      <Users />
    </Page>
  );
}

const ROLE_NAMES: Record<Role, string> = {
  admin: 'Administrator',
  receptionist: 'Receptionist',
  assistant: 'Dental assistant',
  dentist: 'Dentist',
  patient: 'Patient',
};
const GIVABLE: Role[] = ['receptionist', 'assistant', 'admin', 'patient'];
const EMPTY = { name: '', email: '', phone: '', password: '', role: 'receptionist' as Role };

function Users() {
  const me = useUser();
  const [form, setForm] = useState(EMPTY);
  const [show, setShow] = useState<Role | ''>('');
  const { data = [], isPending, error } = useQuery({ queryKey: ['users'], queryFn: () => api<UserAccount[]>('GET', '/users') });

  const add = useApiMutation((body: typeof form) => api('POST', '/users', body), {
    success: 'Account created.',
    onSuccess: () => setForm(EMPTY),
    refresh: [['users']],
  });
  const change = useApiMutation(
    ({ id, ...body }: { id: number; role?: Role; active?: boolean; password?: string }) => api('PATCH', `/users/${id}`, body),
    { success: 'Account updated.', refresh: [['users'], ['patients'], ['records']] },
  );

  function submit(e: SubmitEvent) {
    e.preventDefault();
    add.mutate(form);
  }
  function resetPassword(u: UserAccount) {
    const password = window.prompt(`New password for ${u.name} (at least 6 characters):`);
    if (password) change.mutate({ id: u.user_id, password });
  }
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  const shown = show ? data.filter((u) => u.role === show) : data;

  return (
    <>
      <div className="card">
        <h2>Create an account</h2>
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
          <div className="field">
            <label>Role</label>
            <select value={form.role} onChange={set('role')}>
              {GIVABLE.map((r) => (
                <option key={r} value={r}>
                  {ROLE_NAMES[r]}
                </option>
              ))}
            </select>
          </div>
          <button className="btn btn-primary" disabled={add.isPending}>
            Create
          </button>
        </form>
        <div className="hint" style={{ marginTop: 12 }}>
          To add a dentist, use the <a href="/admin-dentists">Dentists</a> page.
        </div>
      </div>

      <div className="card">
        <div className="row" style={{ marginBottom: 14 }}>
          <div className="field" style={{ maxWidth: 240 }}>
            <label>Show</label>
            <select value={show} onChange={(e) => setShow(e.target.value as Role | '')}>
              <option value="">Everyone</option>
              {(Object.keys(ROLE_NAMES) as Role[]).map((r) => (
                <option key={r} value={r}>
                  {ROLE_NAMES[r]}s
                </option>
              ))}
            </select>
          </div>
        </div>
        <DataTable
          head={['Name', 'Role', 'Status', 'Since', '']}
          isPending={isPending}
          error={error}
          empty="No accounts."
          rows={shown.map((u) => {
            const self = u.user_id === me.user_id;
            return (
              <tr key={u.user_id}>
                <td>
                  <strong>{u.name}</strong>
                  {self && <span className="hint"> (you)</span>}
                  <div className="hint">
                    {u.email}
                    {u.phone ? ` · ${u.phone}` : ''}
                  </div>
                </td>
                <td>
                  {u.role === 'dentist' || self ? (
                    ROLE_NAMES[u.role]
                  ) : (
                    <select
                      className="select-sm"
                      value={u.role}
                      disabled={change.isPending}
                      onChange={(e) => confirm(`Make ${u.name} a ${ROLE_NAMES[e.target.value as Role]}?`) && change.mutate({ id: u.user_id, role: e.target.value as Role })}
                    >
                      {GIVABLE.map((r) => (
                        <option key={r} value={r}>
                          {ROLE_NAMES[r]}
                        </option>
                      ))}
                    </select>
                  )}
                </td>
                <td>
                  <Badge status={u.active ? 'Active' : 'Off'} />
                </td>
                <td>{fmtStamp(u.created_at)}</td>
                <td className="actions">
                  <button className="btn btn-sm" disabled={change.isPending} onClick={() => resetPassword(u)}>
                    Reset password
                  </button>
                  {!self && (
                    <button
                      className={`btn btn-sm ${u.active ? 'btn-danger' : ''}`}
                      disabled={change.isPending}
                      onClick={() =>
                        confirm(u.active ? `Switch off ${u.name}'s account? They will not be able to log in.` : `Switch ${u.name}'s account back on?`) &&
                        change.mutate({ id: u.user_id, active: !u.active })
                      }
                    >
                      {u.active ? 'Switch off' : 'Switch on'}
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        />
      </div>
    </>
  );
}
