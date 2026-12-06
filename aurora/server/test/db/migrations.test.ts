// A second test file, here to prove two things about the harness rather than about the app:
// adding a test file needs no configuration change (it is found by the glob in "npm test"), and each
// file gets its own migrated database — this file never registers or books anything.
import test from 'node:test';
import assert from 'node:assert/strict';
import { useTestApi } from '../harness.ts';

const api = await useTestApi();

const tables = [
  'users',
  'dentists',
  'services',
  'schedules',
  'appointments',
  'provider_states',
  'deliveries',
  'notifications',
  'patient_records',
  'treatment_records',
];

test('the migrations brought the throwaway database up to date', async () => {
  const { rows } = await api.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
  );
  const present = rows.map((row) => row.table_name);

  for (const table of tables) {
    assert.ok(present.includes(table), `expected table ${table}, found: ${present.join(', ')}`);
  }
});

test('the throwaway database starts empty, so files cannot see each other', async () => {
  const { rows } = await api.query<{ count: string }>(`SELECT count(*) AS count FROM users`);

  assert.equal(rows[0].count, '0');
});
