// The notification bell in the menu: unread count, and the list when opened.
// It checks for new notifications every 30 seconds.
import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import type { Notification } from '../lib/types';

type Data = { unread: number; items: Notification[] };

// "2026-12-06T09:12:00Z" -> "5 min ago"
function ago(iso: string) {
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.round(min / 60)} h ago`;
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export default function Bell() {
  const [data, setData] = useState<Data>({ unread: 0, items: [] });
  const [open, setOpen] = useState(false);

  const load = () =>
    api<Data>('GET', '/notifications')
      .then(setData)
      .catch(() => {});
  useEffect(() => {
    load();
    const id = setInterval(load, 30_000);
    return () => clearInterval(id);
  }, []);

  async function openItem(n: Notification) {
    if (!n.read_at) await api('PATCH', `/notifications/${n.notification_id}/read`).catch(() => {});
    if (n.link) location.href = n.link;
    else load();
  }
  async function readAll() {
    await api('PATCH', '/notifications/read-all').catch(() => {});
    load();
  }

  return (
    <div className="bell-wrap">
      <button
        type="button"
        className="bell"
        aria-label={`Notifications, ${data.unread} unread`}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
          <path d="M13.73 21a2 2 0 0 1-3.46 0" />
        </svg>
        Notifications
        {data.unread > 0 && <span className="bell-count">{data.unread}</span>}
      </button>
      {open && (
        <div className="bell-panel">
          <div className="bell-head">
            <strong>Notifications</strong>
            {data.unread > 0 && (
              <button type="button" className="btn btn-sm" onClick={readAll}>
                Mark all read
              </button>
            )}
          </div>
          {data.items.length === 0 ? (
            <div className="empty">Nothing yet.</div>
          ) : (
            data.items.map((n) => (
              <button key={n.notification_id} type="button" className={`bell-item ${n.read_at ? '' : 'unread'}`} onClick={() => openItem(n)}>
                <span>{n.message}</span>
                <small>{ago(n.created_at)}</small>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}
