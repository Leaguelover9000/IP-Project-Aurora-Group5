// The admin test console: fire each Integration once, and go and look at what it left behind.
//
// Why this page exists: the only way to answer "are my credentials right?" used to be booking a real
// appointment and watching a calendar, so a wrong key, an unshared calendar or a mistyped password was
// discovered by a patient not getting an email. Here each card calls one provider, shows the identity
// to go and look for, and counts down the minute before the object is deleted — with a button for an
// admin who has already seen enough.
//
// Nothing on this page reaches a provider itself: the server does, and answers with the provider's own
// reason when something is wrong. That reason is shown verbatim, because "Google said 403" is the
// answer the operator came for.
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import type { HealthReport, IntegrationState, Probe, ProbeDeleted, ProbeIntegration, ProbeResult } from '../../lib/types';
import { Page, useFlash, useUser } from '../Page';
import { Badge, DataTable } from '../ui';

export default function AdminTestingPage() {
  return (
    <Page roles={['admin']}>
      <TestConsole />
    </Page>
  );
}

interface Card {
  kind: ProbeIntegration;
  title: string;
  blurb: string;
  /** The configuration block the server checks: a disabled one cannot be probed. */
  block: 'googleCalendar' | 'baikal' | 'email';
  /** What to enable, said in the words of the configuration file. */
  enableHint: string;
  lookFor: string;
}

const CARDS: Card[] = [
  {
    kind: 'google',
    title: 'Google Calendar',
    blurb: 'Insert one event, and delete it a minute later. If the event appears in the calendar, the service account works and the calendar is shared with it.',
    block: 'googleCalendar',
    enableHint: 'Set GOOGLE_CALENDAR_ID and GOOGLE_CREDENTIALS_FILE to enable the googleCalendar block.',
    lookFor: 'event id in Google Calendar',
  },
  {
    kind: 'baikal',
    title: 'Baikal (CalDAV)',
    blurb: 'Write one .ics object, and delete it a minute later. If it appears on the server, the URL, the account and the calendar path are right.',
    block: 'baikal',
    enableHint: 'Set BAIKAL_URL, BAIKAL_USERNAME, BAIKAL_PASSWORD and BAIKAL_CALENDAR_PATH to enable the baikal block.',
    lookFor: 'calendar object path on the server',
  },
  {
    kind: 'resend',
    title: 'Email (Resend)',
    blurb: 'Send one message with the subject "Aurora probe". If it arrives, the API key and the sender address work — nothing is sent to a patient.',
    block: 'email',
    enableHint: 'Set RESEND_API_KEY and EMAIL_FROM to enable the email block.',
    lookFor: 'message id at Resend',
  },
];

/** One card's last result, and whether its object has been dealt with. */
interface CardResult {
  result: ProbeResult;
  deleted: boolean;
}

/**
 * What an Integration's state means, said about the Integration's own attempts. A probe is one of those
 * attempts — it is the newest one the moment it is fired, so this line catches up on the next health
 * poll — but the sentence is about the Integration, never about the probe on this card: that verdict is
 * probeHeadline() below, and the two must not read as one.
 */
const STATE_MEANING: Record<IntegrationState, string> = {
  disabled: 'the configuration block is empty, so nothing is attempted',
  enabled: 'the last recorded attempt at this Integration did not fail',
  failing: 'the last recorded attempt at this Integration failed',
};

/**
 * The probe's verdict in one line, and the only place the page states one. Its colour comes from the
 * probe's own `ok` field and nothing else, so a stale Integration state cannot repaint it.
 */
function probeHeadline(kind: ProbeIntegration, result: ProbeResult) {
  if (!result.ok) return `Probe failed — ${result.error ?? 'the provider gave no reason'}`;
  if (!result.detail) return 'Probe sent — the provider returned no identity';
  return kind === 'resend' ? `Probe sent — message id ${result.detail}` : `Probe created — ${result.detail}`;
}

/** Seconds until an instant, never negative. */
const secondsLeft = (iso: string, now: number) => Math.max(0, Math.ceil((Date.parse(iso) - now) / 1000));

function useNow() {
  const [now, setNow] = useState(() => Date.now());
  // The page is about a 60-second deadline, so a number that is a second stale is a lie.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

function TestConsole() {
  const user = useUser();
  const { showMsg, showError } = useFlash();
  const now = useNow();
  const [email, setEmail] = useState(user.email);
  const [results, setResults] = useState<Partial<Record<ProbeIntegration, CardResult>>>({});
  const [busy, setBusy] = useState<ProbeIntegration | null>(null);

  // The configured state of each Integration is the health report's, not a second opinion: if the
  // block is off, there is nothing to probe.
  const health = useQuery({ queryKey: ['health'], queryFn: () => api<HealthReport>('GET', '/health'), refetchInterval: 30_000 });
  const probes = useQuery({
    queryKey: ['probes'],
    queryFn: () => api<Probe[]>('GET', '/testing/probes'),
    refetchInterval: 5_000,
  });

  async function run(kind: ProbeIntegration) {
    setBusy(kind);
    try {
      const body = kind === 'resend' ? { integration: kind, email } : { integration: kind };
      const result = await api<ProbeResult>('POST', '/testing/probes', body);
      setResults((previous) => ({ ...previous, [kind]: { result, deleted: false } }));
      if (result.ok) showMsg(`Probe sent. Look for ${result.detail}.`);
      else showError(new Error(result.error ?? 'The probe failed.'));
      await probes.refetch();
    } catch (error) {
      showError(error);
    } finally {
      setBusy(null);
    }
  }

  async function deleteNow(probeId: number, kind: ProbeIntegration) {
    try {
      const result = await api<ProbeDeleted>('DELETE', `/testing/probes/${probeId}`);
      if (result.ok) {
        showMsg('Probe object deleted.');
        setResults((previous) => {
          const card = previous[kind];
          return card && card.result.probeId === probeId ? { ...previous, [kind]: { ...card, deleted: true } } : previous;
        });
      } else {
        showError(new Error(result.error ?? 'The provider refused to delete it.'));
      }
      await probes.refetch();
    } catch (error) {
      showError(error);
    }
  }

  return (
    <>
      {health.error && <div className="msg err">Could not read the health report: {health.error.message}</div>}

      <div className="grid">
        {CARDS.map((card) => {
          const state = health.data?.integrations[card.block];
          const disabled = state === 'disabled';
          const busyHere = busy === card.kind;
          const mine = results[card.kind];
          const left = mine ? secondsLeft(mine.result.expiresAt, now) : 0;
          const gone = mine ? mine.deleted || left === 0 : false;

          return (
            <div className="card" key={card.kind}>
              <div className="card-head">
                <h2>{card.title}</h2>
              </div>
              <p className="hint">{card.blurb}</p>

              {/* The Integration's own state, kept deliberately quiet: it describes real work the
                  Integration has done, and says nothing about the probe fired from this card. */}
              {state ? (
                <p className="integration-state">
                  Integration: <span className="badge Integration">{state}</span> — {STATE_MEANING[state]}.
                </p>
              ) : (
                <p className="integration-state hint">Integration: checking…</p>
              )}

              {card.kind === 'resend' && (
                <div className="field">
                  <label>Send to</label>
                  <input
                    type="email"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    placeholder="you@example.com"
                    disabled={disabled}
                  />
                </div>
              )}

              <div className="row">
                <button
                  className="btn btn-primary"
                  disabled={disabled || state === undefined || busyHere || (card.kind === 'resend' && !email)}
                  onClick={() => run(card.kind)}
                >
                  {busyHere ? 'Probing...' : mine ? 'Run probe again' : 'Run probe'}
                </button>
                {mine && !gone && card.kind !== 'resend' && (
                  <button className="btn btn-danger" onClick={() => deleteNow(mine.result.probeId, card.kind)}>
                    Delete now
                  </button>
                )}
              </div>

              {disabled && <p className="hint">{card.enableHint}</p>}

              {mine && (
                <div className={`probe-result ${mine.result.ok ? 'ok' : 'err'}`}>
                  <p className="probe-line">{probeHeadline(card.kind, mine.result)}</p>
                  {mine.result.ok && card.kind !== 'resend' && (
                    <p className="probe-note">
                      {gone
                        ? `Deleted — the ${card.lookFor} is no longer there.`
                        : `Deletes itself in ${left}s — look for the ${card.lookFor}.`}
                    </p>
                  )}
                  {mine.result.ok && card.kind === 'resend' && (
                    <p className="probe-note">A message cannot be unfired, so there is nothing to delete.</p>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="card">
        <div className="card-head">
          <h2>Recent probes</h2>
          <span className="hint">Fired in the last 15 minutes</span>
        </div>
        <p className="hint">
          Every probe leaves the object in the real system for a minute so it can be looked at. The server deletes it
          then, or on the next visit to this page if it was restarted in between.
        </p>
        <DataTable
          head={['#', 'Integration', 'State', 'Identity', 'Deletes in', '']}
          isPending={probes.isPending}
          error={probes.error}
          empty="No probes yet."
          rows={(probes.data ?? []).map((probe) => (
            <tr key={probe.probeId}>
              <td>{probe.probeId}</td>
              <td>{CARDS.find((card) => card.kind === probe.integration)?.title ?? probe.integration}</td>
              <td>
                <Badge status={probe.outcome === 'active' ? 'Active' : probe.outcome === 'deleted' ? 'Deleted' : 'Failed'} />
                {probe.error && <div className="hint">{probe.error}</div>}
              </td>
              <td className="hint">{probe.detail ?? '—'}</td>
              <td>{probe.outcome === 'active' ? `${probe.secondsLeft}s` : '—'}</td>
              <td className="actions">
                {probe.outcome === 'active' && probe.integration !== 'resend' && (
                  <button className="btn btn-sm btn-danger" onClick={() => deleteNow(probe.probeId, probe.integration)}>
                    Delete now
                  </button>
                )}
              </td>
            </tr>
          ))}
        />
      </div>
    </>
  );
}
