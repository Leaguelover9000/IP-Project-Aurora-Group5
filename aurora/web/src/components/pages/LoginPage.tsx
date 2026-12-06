import { useEffect, useState, type SubmitEvent } from 'react';
import { HOME, api, getAuth, setAuth } from '../../lib/api';
import type { Auth } from '../../lib/types';
import BrandMark from '../BrandMark';
import { Page, useApiMutation, useFlash } from '../Page';

export default function LoginPage() {
  return (
    <Page>
      <Login />
    </Page>
  );
}

function Login() {
  const { showMsg } = useFlash();
  const [tab, setTab] = useState<'login' | 'register'>('login');
  const [login, setLogin] = useState({ email: '', password: '' });
  const [reg, setReg] = useState({ name: '', email: '', phone: '', password: '' });

  // already logged in? go to that role's home page
  useEffect(() => {
    const existing = getAuth();
    if (existing?.user && HOME[existing.user.role]) location.href = HOME[existing.user.role];
  }, []);

  const loginMutation = useApiMutation((body: typeof login) => api<Auth>('POST', '/auth/login', body), {
    onSuccess: (data) => {
      setAuth(data);
      location.href = HOME[data.user.role];
    },
  });

  const registerMutation = useApiMutation((body: typeof reg) => api('POST', '/auth/register', body), {
    onSuccess: (_data, body) => {
      setReg({ name: '', email: '', phone: '', password: '' });
      fill(body.email, body.password);
      showMsg('Account created! Click "Log in" to continue.');
    },
  });

  function fill(email: string, password: string) {
    setTab('login');
    setLogin({ email, password });
  }

  const submit = (fn: () => void) => (e: SubmitEvent) => {
    e.preventDefault();
    fn();
  };

  return (
    <div className="login-wrap">
      <div className="brand">
        <BrandMark />Aurora
      </div>

      <div className="card">
        <div className="tabs">
          <button className={tab === 'login' ? 'active' : ''} onClick={() => setTab('login')}>
            Log in
          </button>
          <button className={tab === 'register' ? 'active' : ''} onClick={() => setTab('register')}>
            Create account
          </button>
        </div>

        {tab === 'login' ? (
          <form onSubmit={submit(() => loginMutation.mutate(login))}>
            <div className="field">
              <label>Email</label>
              <input type="email" required value={login.email} onChange={(e) => setLogin({ ...login, email: e.target.value })} />
            </div>
            <div className="field">
              <label>Password</label>
              <input
                type="password"
                required
                value={login.password}
                onChange={(e) => setLogin({ ...login, password: e.target.value })}
              />
            </div>
            <button className="btn btn-primary" style={{ width: '100%' }} disabled={loginMutation.isPending}>
              Log in
            </button>
          </form>
        ) : (
          <form onSubmit={submit(() => registerMutation.mutate(reg))}>
            <div className="field">
              <label>Full name</label>
              <input required value={reg.name} onChange={(e) => setReg({ ...reg, name: e.target.value })} />
            </div>
            <div className="field">
              <label>Email</label>
              <input type="email" required value={reg.email} onChange={(e) => setReg({ ...reg, email: e.target.value })} />
            </div>
            <div className="field">
              <label>Phone (optional)</label>
              <input value={reg.phone} onChange={(e) => setReg({ ...reg, phone: e.target.value })} />
            </div>
            <div className="field">
              <label>Password (at least 6 characters)</label>
              <input
                type="password"
                minLength={6}
                required
                value={reg.password}
                onChange={(e) => setReg({ ...reg, password: e.target.value })}
              />
            </div>
            <button className="btn btn-primary" style={{ width: '100%' }} disabled={registerMutation.isPending}>
              Create patient account
            </button>
          </form>
        )}
      </div>

      <div className="card demo">
        <strong>Demo accounts</strong> (click to fill in the login form)
        <br />
        <button className="btn btn-sm" onClick={() => fill('patient@example.com', 'patient123')}>
          Patient
        </button>{' '}
        <button className="btn btn-sm" onClick={() => fill('santos@clinic.com', 'dentist123')}>
          Dentist
        </button>{' '}
        <button className="btn btn-sm" onClick={() => fill('reception@clinic.com', 'staff123')}>
          Receptionist
        </button>{' '}
        <button className="btn btn-sm" onClick={() => fill('assistant@clinic.com', 'staff123')}>
          Assistant
        </button>{' '}
        <button className="btn btn-sm" onClick={() => fill('admin@clinic.com', 'admin123')}>
          Admin
        </button>
      </div>
    </div>
  );
}
