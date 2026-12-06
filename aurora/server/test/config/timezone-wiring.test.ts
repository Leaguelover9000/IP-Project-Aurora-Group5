// The clinic timezone is one configured value, and the Postgres session has to be told it: that
// session decides what "now" and "today" mean for reminders and for every stored time.
//
// The zone is chosen here to be a real zone that is neither the clinic default nor this machine's
// zone, so a passing test cannot be the host zone accidentally. It is set before the harness
// imports anything from ../src, because settings are read once, when the modules load.
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.CLINIC_TIMEZONE = 'Pacific/Kiritimati';

const { useTestApi } = await import('../harness.ts');

const api = await useTestApi();

test('the database session uses the configured clinic timezone, not the host zone', async () => {
  const { rows } = await api.query<{ TimeZone: string }>('SHOW TimeZone');

  assert.equal(rows[0].TimeZone, 'Pacific/Kiritimati');
});
