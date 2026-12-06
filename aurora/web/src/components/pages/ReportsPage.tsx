// Admin reports: appointments, patients, treatment plans, dental findings and inventory for a date range.
// Charts are single-series bars with the value printed at the end (no legend needed); detail goes in tables.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, dateStr, fmtDate, peso } from '../../lib/api';
import type { Report } from '../../lib/types';
import { Page } from '../Page';
import { DataTable } from '../ui';

export default function ReportsPage() {
  return (
    <Page roles={['admin']}>
      <Reports />
    </Page>
  );
}

// Horizontal bars: one row per label, value printed at the bar's end, tooltip on hover.
function Bars({ rows, unit }: { rows: { label: string; value: number }[]; unit: string }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  if (rows.length === 0) return <div className="empty">No data for this period.</div>;
  return (
    <div className="hbars" role="table">
      {rows.map((r) => (
        <div key={r.label} className="hbar-row" role="row" title={`${r.label}: ${r.value} ${unit}`}>
          <span className="hbar-label" role="cell">
            {r.label}
          </span>
          <span className="hbar-track" role="cell">
            <span className="hbar" style={{ width: `${(r.value / max) * 100}%` }} />
            <span className="hbar-value">{r.value}</span>
          </span>
        </div>
      ))}
    </div>
  );
}

// Vertical bars over time (one per week), value above each bar, tooltip on hover.
function Columns({ rows }: { rows: { label: string; value: number; title: string }[] }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  if (rows.length === 0) return <div className="empty">No data for this period.</div>;
  return (
    <div className="vbars">
      {rows.map((r) => (
        <div key={r.label} className="vbar-col" title={r.title}>
          <span className="vbar-value">{r.value}</span>
          <span className="vbar" style={{ height: `${(r.value / max) * 100}%` }} />
          <span className="vbar-label">{r.label}</span>
        </div>
      ))}
    </div>
  );
}

function Reports() {
  const [range, setRange] = useState({ from: dateStr(-29), to: dateStr() });
  const { data, isPending, error } = useQuery({
    queryKey: ['reports', range.from, range.to],
    queryFn: () => api<Report>('GET', `/reports?from=${range.from}&to=${range.to}`),
  });

  const presets: [string, number][] = [
    ['7 days', 6],
    ['30 days', 29],
    ['90 days', 89],
  ];

  const filters = (
    <div className="card">
      <div className="row">
        <div className="field" style={{ maxWidth: 190 }}>
          <label>From</label>
          <input type="date" value={range.from} max={range.to} onChange={(e) => e.target.value && setRange({ ...range, from: e.target.value })} />
        </div>
        <div className="field" style={{ maxWidth: 190 }}>
          <label>To</label>
          <input type="date" value={range.to} min={range.from} onChange={(e) => e.target.value && setRange({ ...range, to: e.target.value })} />
        </div>
        <div className="seg">
          {presets.map(([label, days]) => (
            <button
              key={label}
              type="button"
              className={range.from === dateStr(-days) && range.to === dateStr() ? 'active' : ''}
              onClick={() => setRange({ from: dateStr(-days), to: dateStr() })}
            >
              Last {label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );

  if (error) return (<>{filters}<div className="msg err">{error.message}</div></>);
  if (isPending) return (<>{filters}<div className="card empty">Loading...</div></>);

  const a = data.appointments;
  const count = (s: string) => a.byStatus.find((x) => x.status === s)?.n ?? 0;
  const total = a.byStatus.reduce((sum, x) => sum + x.n, 0);
  const plan = (s: string) => data.plans.find((p) => p.status === s);
  const decided = (plan('Approved')?.n ?? 0) + (plan('Completed')?.n ?? 0) + (plan('Declined')?.n ?? 0);
  const accepted = (plan('Approved')?.n ?? 0) + (plan('Completed')?.n ?? 0);

  return (
    <>
      {filters}
      <p className="hint" style={{ margin: '-8px 0 18px' }}>
        {fmtDate(data.from)} to {fmtDate(data.to)}
      </p>

      <div className="tiles">
        <div className="tile">
          <span>Appointments</span>
          <strong>{total}</strong>
          <small>{count('Done')} done · {count('Cancelled')} cancelled</small>
        </div>
        <div className="tile">
          <span>Did not come</span>
          <strong>{a.noShows}</strong>
          <small>past and never checked in</small>
        </div>
        <div className="tile">
          <span>New patients</span>
          <strong>{data.patients.new}</strong>
          <small>{data.patients.total} patients in total</small>
        </div>
        <div className="tile">
          <span>Plans accepted</span>
          <strong>{decided ? `${Math.round((accepted / decided) * 100)}%` : '-'}</strong>
          <small>
            {accepted} of {decided} answered
          </small>
        </div>
      </div>

      <div className="report-grid">
        <div className="card">
          <h2>Appointments per week</h2>
          <Columns
            rows={a.byWeek.map((w) => ({
              label: new Date(w.week + 'T00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
              value: w.n,
              title: `Week of ${fmtDate(w.week)}: ${w.n} appointments`,
            }))}
          />
          <div className="hint">Not counting cancelled appointments. Weeks start on Monday.</div>
        </div>
        <div className="card">
          <h2>Most booked services</h2>
          <Bars rows={a.byService.map((s) => ({ label: s.name, value: s.n }))} unit="appointments" />
        </div>
      </div>

      <div className="report-grid">
        <div className="card">
          <h2>Appointments by dentist</h2>
          <DataTable
            head={['Dentist', 'Total', 'Done', 'Cancelled']}
            isPending={false}
            error={null}
            empty="No appointments in this period."
            rows={a.byDentist.map((d) => (
              <tr key={d.name}>
                <td>{d.name}</td>
                <td>{d.total}</td>
                <td>{d.done}</td>
                <td>{d.cancelled}</td>
              </tr>
            ))}
          />
        </div>
        <div className="card">
          <h2>Treatment plans made</h2>
          <DataTable
            head={['Status', 'Plans', 'Estimated value']}
            isPending={false}
            error={null}
            empty="No plans in this period."
            rows={data.plans.map((p) => (
              <tr key={p.status}>
                <td>{p.status}</td>
                <td>{p.n}</td>
                <td>{peso(p.value)}</td>
              </tr>
            ))}
          />
          <div className="hint">Estimates from service prices, not payments.</div>
        </div>
      </div>

      <div className="report-grid">
        <div className="card">
          <h2>Teeth by current condition</h2>
          <Bars rows={data.conditions.map((c) => ({ label: c.condition, value: c.n }))} unit="teeth" />
          <div className="hint">Across all patients, from the newest finding on each tooth.</div>
        </div>
        <div className="card">
          <h2>Inventory to act on</h2>
          {data.inventory.lowStock.length === 0 && data.inventory.expiring.length === 0 ? (
            <div className="empty">Nothing low or expiring.</div>
          ) : (
            <DataTable
              head={['Item', 'Problem']}
              isPending={false}
              error={null}
              empty=""
              rows={[
                ...data.inventory.lowStock.map((i) => (
                  <tr key={'low' + i.name}>
                    <td>{i.name}</td>
                    <td>
                      Low: {i.quantity} {i.unit} (reorder at {i.reorder_level})
                    </td>
                  </tr>
                )),
                ...data.inventory.expiring.map((i) => (
                  <tr key={'exp' + i.name}>
                    <td>{i.name}</td>
                    <td>
                      {i.expiry_date < dateStr() ? 'Expired' : 'Expires'} {fmtDate(i.expiry_date)}
                    </td>
                  </tr>
                )),
              ]}
            />
          )}
          <div className="hint" style={{ marginTop: 10 }}>
            <a href="/inventory">Open inventory</a>
          </div>
        </div>
      </div>
    </>
  );
}
