// EMR: one patient's record - a single patient card, then one tab per clinical section: the dental chart
// (odontogram), the treatment plans and the visits.
// Staff open it as /record?id=<patient user_id> (&visit=<appointment_id> from the queue); a patient opens /record.
// What each role sees and changes:
//   dentist, admin: everything      assistant: everything, read-only
//   receptionist:   details, medical history and plans (no clinical notes, no chart, no visits: just the plans)
//   patient:        their own details and history (can update them), chart, plans (approve/decline), visits
// The open tab lives in the URL (?tab=chart|plans|visits), so a refresh and the Back button keep it.
import { useCallback, useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import type { PatientRecord } from '../../lib/types';
import { Page, useUser } from '../Page';
import PatientCard from '../record/PatientCard';
import Odontogram from '../record/Odontogram';
import Plans from '../record/Plans';
import Visits, { OPEN_VISIT_FORM_EVENT } from '../record/Visits';

export default function RecordPage() {
  return (
    <Page roles={['patient', 'dentist', 'admin', 'receptionist', 'assistant']}>
      <RecordView />
    </Page>
  );
}

type Tab = 'chart' | 'plans' | 'visits';

const TABS: { id: Tab; label: string }[] = [
  { id: 'chart', label: 'Dental chart' },
  { id: 'plans', label: 'Treatment plans' },
  { id: 'visits', label: 'Visit history' },
];

const isTab = (value: string | null): value is Tab => TABS.some((t) => t.id === value);

// The tab to open: the one in the URL, else the one the visit link from the queue implies, else the role's
// own first tab.
function initialTab(fallback: Tab) {
  const tab = new URLSearchParams(location.search).get('tab');
  if (isTab(tab)) return tab;
  return new URLSearchParams(location.search).get('visit') ? 'visits' : fallback;
}

function RecordView() {
  const user = useUser();
  const isStaff = user.role !== 'patient';
  const clinical = user.role !== 'receptionist';
  const [params] = useState(() => new URLSearchParams(location.search));
  const patientId = isStaff ? Number(params.get('id')) : user.user_id;
  const back = user.role === 'dentist' ? { href: '/queue', label: "Today's queue" } : { href: '/records', label: 'All patients' };
  // a patient starts on their plans (the thing they have to answer); the clinical staff start on the chart
  const defaultTab: Tab = user.role === 'patient' ? 'plans' : 'chart';
  const startVisit = Number(params.get('visit')) || null;
  const canWriteVisit = user.role === 'dentist' || user.role === 'admin';

  const [tab, setTab] = useState<Tab>(() => (clinical ? initialTab(defaultTab) : 'plans'));
  // the visit wizard lives in the visits tab; a plan's "Record a visit" opens it from wherever you are
  const [wizardOpen, setWizardOpen] = useState(canWriteVisit && startVisit !== null);

  // keep ?tab= in step with the chosen tab, leaving ?id= and ?visit= alone. replaceState, not pushState:
  // the tab is not a page, so Back should still leave the page.
  const selectTab = useCallback((next: Tab) => {
    setTab(next);
    const url = new URL(location.href);
    url.searchParams.set('tab', next);
    history.replaceState(history.state, '', url);
  }, []);

  // The URL is the truth: a refresh lands on it, and so does Back from another page. The receptionist has no
  // tabs, so there is nothing to keep.
  useEffect(() => {
    if (!clinical) return;
    const sync = () => setTab(initialTab(defaultTab));
    window.addEventListener('popstate', sync);
    if (!new URLSearchParams(location.search).get('tab')) {
      const url = new URL(location.href);
      url.searchParams.set('tab', initialTab(defaultTab));
      history.replaceState(history.state, '', url);
    }
    return () => window.removeEventListener('popstate', sync);
  }, [clinical, defaultTab]);

  // A treatment plan asks for a visit to be recorded; the wizard is in the visits tab, so go there and open it.
  useEffect(() => {
    if (!canWriteVisit) return;
    const open = () => {
      selectTab('visits');
      setWizardOpen(true);
    };
    document.addEventListener(OPEN_VISIT_FORM_EVENT, open);
    return () => document.removeEventListener(OPEN_VISIT_FORM_EVENT, open);
  }, [canWriteVisit, selectTab]);

  const { data, isPending, error } = useQuery({
    queryKey: ['record', patientId],
    queryFn: () => api<PatientRecord>('GET', `/records/${patientId}`),
    enabled: patientId > 0,
  });

  if (!patientId) {
    return (
      <div className="card empty">
        No patient chosen. <a href={back.href}>Go to {back.label}</a>
      </div>
    );
  }
  if (error) return <div className="msg err">{error.message}</div>;
  if (isPending) return <div className="card empty">Loading...</div>;

  const { patient, profile } = data;
  const counts: Record<Tab, number | null> = { chart: null, plans: data.plans.length, visits: data.treatments.length };

  return (
    <>
      <PatientCard
        patient={patient}
        profile={profile}
        canEdit={user.role !== 'assistant'}
        actions={
          isStaff && (
            <>
              {(user.role === 'admin' || user.role === 'receptionist') && (
                <a className="btn btn-sm" href={`/book?patient=${patient.user_id}`}>
                  Book appointment
                </a>
              )}
              <a className="btn btn-sm" href={back.href}>
                {back.label}
              </a>
            </>
          )
        }
      />

      {!clinical ? (
        <Plans patientId={patientId} plans={data.plans} />
      ) : (
        <>
          <div className="tabs" role="tablist" aria-label="Record sections">
            {TABS.map((t) => (
              <button
                key={t.id}
                id={`record-tab-${t.id}`}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                aria-controls={`record-panel-${t.id}`}
                tabIndex={tab === t.id ? 0 : -1}
                className={tab === t.id ? 'active' : ''}
                onClick={() => selectTab(t.id)}
                onKeyDown={(e) => {
                  const at = TABS.findIndex((x) => x.id === tab);
                  const to =
                    e.key === 'ArrowRight'
                      ? TABS[(at + 1) % TABS.length]
                      : e.key === 'ArrowLeft'
                        ? TABS[(at - 1 + TABS.length) % TABS.length]
                        : e.key === 'Home'
                          ? TABS[0]
                          : e.key === 'End'
                            ? TABS[TABS.length - 1]
                            : null;
                  if (!to) return;
                  e.preventDefault();
                  selectTab(to.id);
                  document.getElementById(`record-tab-${to.id}`)?.focus();
                }}
              >
                {t.label}
                {counts[t.id] !== null && <span className="tab-count"> · {counts[t.id]}</span>}
              </button>
            ))}
          </div>

          {/* One panel per tab, all three mounted and only one shown: switching tabs must not throw away a
              half-filled visit. */}
          {TABS.map((t) => (
            <div
              key={t.id}
              role="tabpanel"
              id={`record-panel-${t.id}`}
              aria-labelledby={`record-tab-${t.id}`}
              tabIndex={0}
              hidden={tab !== t.id}
            >
              {t.id === 'chart' && (
                <Odontogram patientId={patientId} findings={data.findings} canEdit={user.role === 'dentist' || user.role === 'admin'} />
              )}
              {t.id === 'plans' && <Plans patientId={patientId} plans={data.plans} />}
              {t.id === 'visits' && (
                <Visits
                  patientId={patientId}
                  data={data}
                  startVisit={startVisit}
                  wizardOpen={wizardOpen}
                  onOpenWizard={() => setWizardOpen(true)}
                  onCloseWizard={() => setWizardOpen(false)}
                />
              )}
            </div>
          ))}
        </>
      )}
    </>
  );
}
