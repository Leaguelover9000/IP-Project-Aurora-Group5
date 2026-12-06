// Small pieces shared by the pages.
import type { ReactNode } from 'react';
import { cls } from '../lib/api';

export const Badge = ({ status }: { status: string }) => <span className={`badge ${cls(status)}`}>{status}</span>;

// A table inside a card, with "loading", error and empty states.
export function DataTable({
  head,
  rows,
  isPending,
  error,
  empty,
}: {
  head: string[];
  rows: ReactNode[];
  isPending: boolean;
  error: Error | null;
  empty: ReactNode;
}) {
  return (
    <>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {head.map((h, i) => (
                <th key={i}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>{rows}</tbody>
        </table>
      </div>
      {error ? (
        <div className="msg err">{error.message}</div>
      ) : isPending ? (
        <div className="empty">Loading...</div>
      ) : (
        rows.length === 0 && <div className="empty">{empty}</div>
      )}
    </>
  );
}

export const STATUS_FILTERS = ['Pending', 'Confirmed', 'Checked In', 'In Progress', 'Done', 'Cancelled'] as const;
