// The top menu. It shows the links for the logged-in user's role.
import { useEffect, useState } from 'react';
import { HOME, MENUS, getAuth, logout } from '../lib/api';
import Bell from './Bell';
import BrandMark from './BrandMark';

const KEY = 'aurora-nav-collapsed';

export default function Nav() {
  const [user] = useState(() => getAuth()?.user ?? null);

  // remembers whether the sidebar was closed
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(KEY) === '1';
    } catch {
      return false;
    }
  });

  // tells the CSS to open/close the sidebar
  useEffect(() => {
    document.body.classList.toggle('nav-collapsed', collapsed);
    try {
      localStorage.setItem(KEY, collapsed ? '1' : '0');
    } catch {}
  }, [collapsed]);

  // turns on the slide animation only after the first paint
  useEffect(() => {
    const id = requestAnimationFrame(() =>
      requestAnimationFrame(() => document.body.classList.add('nav-animate'))
    );
    return () => cancelAnimationFrame(id);
  }, []);

  if (!user) return null;
  const current = location.pathname.replace(/\.html$/, '').replace(/\/$/, '');

  return (
    <>
      <header className="nav">
        <div className="nav-inner">
          <a className="brand" href={HOME[user.role]}>
            <BrandMark />Aurora
          </a>
          <nav className="nav-links">
            {MENUS[user.role].map(([href, label]) => (
              <a key={href} href={href} className={href === current ? 'active' : ''}>
                {label}
              </a>
            ))}
          </nav>
          <div className="who">
            <Bell />
            <span>
              <strong>{user.name}</strong> ({user.role})
            </span>
            <button className="btn btn-sm" onClick={logout}>
              Log out
            </button>
          </div>
        </div>
      </header>

      <button
        type="button"
        className="nav-toggle"
        aria-label="Toggle sidebar"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((c) => !c)}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polyline points="15 18 9 12 15 6" />
        </svg>
      </button>
    </>
  );
}