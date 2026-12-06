// Inventory: dental supplies and materials. Shows low-stock and expiring items, lets the staff restock or
// record use, and keeps the history of every change. Admin and assistant manage items; a dentist records use.
import { useState, type SubmitEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, dateStr, fmtDate, fmtStamp } from '../../lib/api';
import type { InventoryItem, InventoryTxn } from '../../lib/types';
import { Page, useApiMutation, useUser } from '../Page';
import { Badge, DataTable } from '../ui';

export default function InventoryPage() {
  return (
    <Page roles={['admin', 'assistant', 'dentist']}>
      <Inventory />
    </Page>
  );
}

const EMPTY = { name: '', category: '', unit: 'pcs', quantity: '0', reorder_level: '10', expiry_date: '' };
const soon = () => dateStr(30);

function Inventory() {
  const manager = useUser().role !== 'dentist';
  const [selected, setSelected] = useState<number | null>(null);
  const [form, setForm] = useState(EMPTY);
  const items = useQuery({ queryKey: ['inventory'], queryFn: () => api<InventoryItem[]>('GET', '/inventory') });
  const history = useQuery({
    queryKey: ['inventory', 'history', selected],
    queryFn: () => api<InventoryTxn[]>('GET', '/inventory/transactions' + (selected ? `?item_id=${selected}` : '')),
  });

  const add = useApiMutation((f: typeof form) => api('POST', '/inventory', f), {
    success: 'Item added.',
    onSuccess: () => setForm(EMPTY),
    refresh: [['inventory']],
  });
  function submit(e: SubmitEvent) {
    e.preventDefault();
    add.mutate(form);
  }
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });

  const list = items.data ?? [];
  const today = dateStr();
  const low = list.filter((i) => i.quantity <= i.reorder_level);
  const expiring = list.filter((i) => i.expiry_date && i.expiry_date >= today && i.expiry_date <= soon());
  const expired = list.filter((i) => i.expiry_date && i.expiry_date < today);
  const item = list.find((i) => i.item_id === selected) ?? null;

  return (
    <>
      <div className="tiles">
        <div className="tile">
          <span>Items</span>
          <strong>{list.length}</strong>
        </div>
        <div className="tile">
          <span>Low stock</span>
          <strong>{low.length}</strong>
          <small>at or below the reorder level</small>
        </div>
        <div className="tile">
          <span>Expiring in 30 days</span>
          <strong>{expiring.length}</strong>
        </div>
        <div className="tile">
          <span>Expired</span>
          <strong>{expired.length}</strong>
        </div>
      </div>

      {manager && (
        <div className="card">
          <h2>Register an item</h2>
          <form className="row" onSubmit={submit}>
            <div className="field">
              <label>Name</label>
              <input required maxLength={100} value={form.name} onChange={set('name')} />
            </div>
            <div className="field">
              <label>Category</label>
              <input maxLength={50} placeholder="e.g. Anesthetics" value={form.category} onChange={set('category')} />
            </div>
            <div className="field" style={{ maxWidth: 130 }}>
              <label>Unit</label>
              <input maxLength={20} value={form.unit} onChange={set('unit')} />
            </div>
            <div className="field" style={{ maxWidth: 120 }}>
              <label>Quantity</label>
              <input type="number" min={0} required value={form.quantity} onChange={set('quantity')} />
            </div>
            <div className="field" style={{ maxWidth: 130 }}>
              <label>Reorder at</label>
              <input type="number" min={0} required value={form.reorder_level} onChange={set('reorder_level')} />
            </div>
            <div className="field" style={{ maxWidth: 180 }}>
              <label>Expiry date</label>
              <input type="date" value={form.expiry_date} onChange={set('expiry_date')} />
            </div>
            <button className="btn btn-primary" disabled={add.isPending}>
              Add item
            </button>
          </form>
        </div>
      )}

      <div className="card">
        <h2>Stock</h2>
        <DataTable
          head={['Item', 'In stock', 'Reorder at', 'Expiry', '']}
          isPending={items.isPending}
          error={items.error}
          empty="No items yet."
          rows={list.map((i) => (
            <tr key={i.item_id} className={i.item_id === selected ? 'row-selected' : undefined}>
              <td>
                <strong>{i.name}</strong>
                <div className="hint">{i.category}</div>
              </td>
              <td>
                {i.quantity} {i.unit} {i.quantity <= i.reorder_level && <Badge status="Low" />}
              </td>
              <td>{i.reorder_level}</td>
              <td>
                {i.expiry_date ? fmtDate(i.expiry_date) : '-'}{' '}
                {i.expiry_date && i.expiry_date < today ? <Badge status="Expired" /> : i.expiry_date && i.expiry_date <= soon() ? <Badge status="Expiring" /> : null}
              </td>
              <td className="actions">
                <button className="btn btn-sm" onClick={() => setSelected(i.item_id === selected ? null : i.item_id)}>
                  {i.item_id === selected ? 'Close' : manager ? 'Manage' : 'Record use'}
                </button>
              </td>
            </tr>
          ))}
        />
      </div>

      {item && <ItemPanel key={item.item_id} item={item} manager={manager} onRemoved={() => setSelected(null)} />}

      <div className="card">
        <h2>{item ? `History of ${item.name}` : 'Recent stock changes'}</h2>
        <DataTable
          head={['When', 'Item', 'Change', 'Left', 'Reason', 'By']}
          isPending={history.isPending}
          error={history.error}
          empty="No stock changes yet."
          rows={(history.data ?? []).map((t) => (
            <tr key={t.txn_id}>
              <td>{fmtStamp(t.created_at)}</td>
              <td>{t.item_name}</td>
              <td className={t.change > 0 ? 'up' : 'down'}>
                {t.change > 0 ? '+' : ''}
                {t.change} {t.unit}
              </td>
              <td>{t.quantity_after}</td>
              <td>
                {t.reason}
                {t.note && <div className="hint">{t.note}</div>}
              </td>
              <td>{t.user_name ?? '-'}</td>
            </tr>
          ))}
        />
      </div>
    </>
  );
}

// The chosen item: change its stock, edit its details (managers), or remove it (admin).
function ItemPanel({ item, manager, onRemoved }: { item: InventoryItem; manager: boolean; onRemoved: () => void }) {
  const isAdmin = useUser().role === 'admin';
  const [stock, setStock] = useState({ amount: '1', reason: manager ? 'Stock In' : 'Used', note: '' });
  const [details, setDetails] = useState({
    name: item.name,
    category: item.category,
    unit: item.unit,
    reorder_level: String(item.reorder_level),
    expiry_date: item.expiry_date ?? '',
  });
  const refresh = [['inventory']];

  const adjust = useApiMutation(
    () => {
      const n = Number(stock.amount);
      // Stock In adds; Used and Expired take out; Adjustment uses the sign typed in
      const change = stock.reason === 'Stock In' ? Math.abs(n) : stock.reason === 'Adjustment' ? n : -Math.abs(n);
      return api('POST', `/inventory/${item.item_id}/adjust`, { change, reason: stock.reason, note: stock.note });
    },
    { success: 'Stock updated.', onSuccess: () => setStock({ ...stock, amount: '1', note: '' }), refresh },
  );
  const save = useApiMutation(() => api('PUT', `/inventory/${item.item_id}`, details), { success: 'Item updated.', refresh });
  const remove = useApiMutation(() => api('DELETE', `/inventory/${item.item_id}`), { success: 'Item removed.', onSuccess: onRemoved, refresh });

  const reasons = manager ? ['Stock In', 'Used', 'Adjustment', 'Expired'] : ['Used'];
  const setD = (key: keyof typeof details) => (e: { target: { value: string } }) => setDetails({ ...details, [key]: e.target.value });

  return (
    <div className="card">
      <div className="card-head">
        <h2>{item.name}</h2>
        {isAdmin && (
          <button className="btn btn-sm btn-danger" disabled={remove.isPending} onClick={() => confirm(`Remove ${item.name} and its history?`) && remove.mutate(undefined)}>
            Remove item
          </button>
        )}
      </div>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          adjust.mutate(undefined);
        }}
      >
        <div className="field" style={{ maxWidth: 180 }}>
          <label>Reason</label>
          <select value={stock.reason} onChange={(e) => setStock({ ...stock, reason: e.target.value })}>
            {reasons.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        </div>
        <div className="field" style={{ maxWidth: 150 }}>
          <label>{stock.reason === 'Adjustment' ? 'Change (+ or -)' : `Amount (${item.unit})`}</label>
          <input type="number" required min={stock.reason === 'Adjustment' ? undefined : 1} value={stock.amount} onChange={(e) => setStock({ ...stock, amount: e.target.value })} />
        </div>
        <div className="field">
          <label>Note</label>
          <input maxLength={255} placeholder="e.g. Supplier order #12" value={stock.note} onChange={(e) => setStock({ ...stock, note: e.target.value })} />
        </div>
        <button className="btn btn-primary" disabled={adjust.isPending}>
          Update stock
        </button>
      </form>

      {manager && (
        <form
          className="row sub-form"
          style={{ marginTop: 20, marginBottom: 0 }}
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate(undefined);
          }}
        >
          <div className="field">
            <label>Name</label>
            <input required maxLength={100} value={details.name} onChange={setD('name')} />
          </div>
          <div className="field">
            <label>Category</label>
            <input maxLength={50} value={details.category} onChange={setD('category')} />
          </div>
          <div className="field" style={{ maxWidth: 120 }}>
            <label>Unit</label>
            <input maxLength={20} value={details.unit} onChange={setD('unit')} />
          </div>
          <div className="field" style={{ maxWidth: 120 }}>
            <label>Reorder at</label>
            <input type="number" min={0} required value={details.reorder_level} onChange={setD('reorder_level')} />
          </div>
          <div className="field" style={{ maxWidth: 180 }}>
            <label>Expiry date</label>
            <input type="date" value={details.expiry_date} onChange={setD('expiry_date')} />
          </div>
          <button className="btn" disabled={save.isPending}>
            Save details
          </button>
        </form>
      )}
    </div>
  );
}
