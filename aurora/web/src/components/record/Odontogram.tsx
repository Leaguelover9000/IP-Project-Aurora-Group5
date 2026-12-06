// EMR: the digital odontogram (dental chart). It shows the upper and lower arches in FDI numbering, and draws
// each tooth as a square cut into 5 surfaces. Clicking a tooth shows its surfaces, current state and history;
// a dentist can save a new finding (condition, affected surfaces, notes). Every save is kept as history.
import { useState } from 'react';
import { api, fmtStamp } from '../../lib/api';
import type { ToothCondition, ToothFinding } from '../../lib/types';
import { useApiMutation } from '../Page';
import { Badge } from '../ui';

// How each condition is drawn: on the chosen surfaces, as a mark on the whole tooth, or crossed out.
export const CONDITIONS: Record<ToothCondition, { color: string; surfaces?: boolean; mark?: string; ink?: string }> = {
  Healthy: { color: '#ffffff' },
  Caries: { color: '#e03131', surfaces: true },
  Filled: { color: '#1c7ed6', surfaces: true },
  Fractured: { color: '#f76707', surfaces: true },
  Crown: { color: '#f2b705', mark: 'CR', ink: '#4a3200' },
  'Root Canal': { color: '#9c36b5', mark: 'RC', ink: '#ffffff' },
  Impacted: { color: '#0c8599', mark: 'IM', ink: '#ffffff' },
  Missing: { color: '#adb5bd', mark: 'X' },
  Extracted: { color: '#343a40', mark: 'X' },
};
const CONDITION_NAMES = Object.keys(CONDITIONS) as ToothCondition[];

const SURFACES = ['M', 'O', 'D', 'B', 'L'] as const;
type Surface = (typeof SURFACES)[number];
export const SURFACE_NAMES: Record<Surface, string> = { M: 'Mesial', O: 'Occlusal', D: 'Distal', B: 'Buccal', L: 'Lingual' };

// the 5 parts of the drawn square (viewBox 0 0 40 40)
const POLYS = {
  top: '2,2 38,2 27,13 13,13',
  right: '38,2 38,38 27,27 27,13',
  bottom: '2,38 38,38 27,27 13,27',
  left: '2,2 2,38 13,27 13,13',
  center: '13,13 27,13 27,27 13,27',
};
type Part = keyof typeof POLYS;

// Where each surface is drawn. The chart is seen from the front, so the patient's right is on the left:
// buccal faces outward (up on upper teeth), mesial faces the middle of the mouth.
function partOf(tooth: number): Record<Surface, Part> {
  const q = Math.floor(tooth / 10);
  const upper = [1, 2, 5, 6].includes(q);
  const patientRight = [1, 4, 5, 8].includes(q);
  return {
    O: 'center',
    B: upper ? 'top' : 'bottom',
    L: upper ? 'bottom' : 'top',
    M: patientRight ? 'right' : 'left',
    D: patientRight ? 'left' : 'right',
  };
}

const ADULT_NAMES = ['central incisor', 'lateral incisor', 'canine', 'first premolar', 'second premolar', 'first molar', 'second molar', 'third molar'];
const BABY_NAMES = ['central incisor', 'lateral incisor', 'canine', 'first molar', 'second molar'];
const QUADRANTS = ['Upper right', 'Upper left', 'Lower left', 'Lower right'];
// 36 -> "Lower left first molar"
export function toothName(tooth: number) {
  const q = Math.floor(tooth / 10);
  const baby = q >= 5;
  return `${QUADRANTS[(q - 1) % 4]} ${baby ? 'baby ' : ''}${(baby ? BABY_NAMES : ADULT_NAMES)[(tooth % 10) - 1]}`;
}

// upper arch left to right on screen: 18..11 then 21..28; lower: 48..41 then 31..38 (baby teeth: 55..51 61..65 etc.)
const seq = (q: number, n: number, down: boolean) => Array.from({ length: n }, (_, i) => q * 10 + (down ? n - i : i + 1));
const ARCHES = {
  adult: { upper: [...seq(1, 8, true), ...seq(2, 8, false)], lower: [...seq(4, 8, true), ...seq(3, 8, false)] },
  child: { upper: [...seq(5, 5, true), ...seq(6, 5, false)], lower: [...seq(8, 5, true), ...seq(7, 5, false)] },
};

const surfaceText = (s: string | null) => (s ? [...s].map((c) => SURFACE_NAMES[c as Surface]).join(', ') : '');

// One tooth drawing. "surfaces" overrides the finding's surfaces (used while editing).
function ToothSvg({
  tooth,
  condition,
  surfaces,
  onPart,
}: {
  tooth: number;
  condition: ToothCondition | null;
  surfaces: string | null;
  onPart?: (s: Surface) => void;
}) {
  const c = condition ? CONDITIONS[condition] : null;
  const parts = partOf(tooth);
  const surfaceAt = (part: Part) => SURFACES.find((s) => parts[s] === part)!;
  const fill = (part: Part) => {
    if (!c || condition === 'Healthy') return '#ffffff';
    if (c.surfaces) return !surfaces || surfaces.includes(surfaceAt(part)) ? c.color : '#ffffff';
    return c.mark === 'X' ? '#f1f3f5' : c.color;
  };
  return (
    <svg viewBox="0 0 40 40" aria-hidden={!onPart}>
      {(Object.keys(POLYS) as Part[]).map((part) => (
        <polygon
          key={part}
          points={POLYS[part]}
          fill={fill(part)}
          stroke="#97a0b5"
          strokeWidth={onPart ? 0.6 : 1}
          className={onPart ? 'tooth-part' : undefined}
          onClick={onPart ? () => onPart(surfaceAt(part)) : undefined}
        >
          {onPart && <title>{SURFACE_NAMES[surfaceAt(part)]}</title>}
        </polygon>
      ))}
      {c?.mark === 'X' && <path d="M6 6 L34 34 M34 6 L6 34" stroke={c.color} strokeWidth="3.5" strokeLinecap="round" pointerEvents="none" />}
      {c?.mark && c.mark !== 'X' && (
        <text x="20" y="24" textAnchor="middle" fontSize="11" fontWeight="800" fill={c.ink} pointerEvents="none">
          {c.mark}
        </text>
      )}
    </svg>
  );
}

export default function Odontogram({ patientId, findings, canEdit }: { patientId: number; findings: ToothFinding[]; canEdit: boolean }) {
  // findings come oldest first, so the last one per tooth wins
  const current = new Map<number, ToothFinding>();
  for (const f of findings) current.set(f.tooth, f);

  const [set, setSet] = useState<'adult' | 'child'>(() =>
    findings.length > 0 && findings.every((f) => f.tooth >= 51) ? 'child' : 'adult',
  );
  const [selected, setSelected] = useState<number | null>(null);
  const arch = ARCHES[set];
  const notable = [...current.values()].filter((f) => f.condition !== 'Healthy').sort((a, b) => a.tooth - b.tooth);

  const row = (teeth: number[], upper: boolean) => (
    <div className="arch">
      {teeth.map((t, i) => {
        const f = current.get(t);
        return (
          <button
            key={t}
            type="button"
            className={`tooth ${t === selected ? 'selected' : ''} ${i === teeth.length / 2 ? 'midline' : ''}`}
            title={`${t} · ${toothName(t)}${f ? ` · ${f.condition}` : ''}`}
            onClick={() => setSelected(t === selected ? null : t)}
          >
            {upper && <span className="tooth-no">{t}</span>}
            <ToothSvg tooth={t} condition={f?.condition ?? null} surfaces={f?.surfaces ?? null} />
            {!upper && <span className="tooth-no">{t}</span>}
          </button>
        );
      })}
    </div>
  );

  return (
    <div className="card">
      <div className="card-head">
        <h2>Dental chart (odontogram)</h2>
        <div className="seg">
          <button type="button" className={set === 'adult' ? 'active' : ''} onClick={() => setSet('adult')}>
            Adult teeth
          </button>
          <button type="button" className={set === 'child' ? 'active' : ''} onClick={() => setSet('child')}>
            Baby teeth
          </button>
        </div>
      </div>
      <div className="odonto-scroll">
        <div className="odonto">
          <div className="arch-label">Upper</div>
          {row(arch.upper, true)}
          {row(arch.lower, false)}
          <div className="arch-label">Lower</div>
        </div>
      </div>
      <div className="hint" style={{ textAlign: 'center', marginTop: 6 }}>
        Patient's right ← → Patient's left · {canEdit ? 'Click a tooth to record a finding.' : 'Click a tooth to see its details.'}
      </div>

      <div className="legend">
        {CONDITION_NAMES.filter((c) => c !== 'Healthy').map((c) => (
          <span key={c}>
            <span className="tooth-mini">
              <ToothSvg tooth={11} condition={c} surfaces={CONDITIONS[c].surfaces ? 'O' : null} />
            </span>
            {c}
          </span>
        ))}
      </div>

      {selected ? (
        <ToothPanel
          key={`${selected}-${current.get(selected)?.finding_id ?? 0}`}
          patientId={patientId}
          tooth={selected}
          current={current.get(selected) ?? null}
          history={findings.filter((f) => f.tooth === selected).reverse()}
          canEdit={canEdit}
          onClose={() => setSelected(null)}
        />
      ) : notable.length > 0 ? (
        <div className="findings-list">
          <strong>Findings:</strong>
          {notable.map((f) => (
            <button key={f.tooth} type="button" className="finding-chip" onClick={() => setSelected(f.tooth)}>
              {f.tooth} {f.condition}
              {f.surfaces ? ` (${f.surfaces})` : ''}
            </button>
          ))}
        </div>
      ) : (
        <div className="hint">No findings recorded yet: all teeth are healthy.</div>
      )}
    </div>
  );
}

// The selected tooth: its surfaces, current state, history, and (dentist) the form for a new finding.
function ToothPanel({
  patientId,
  tooth,
  current,
  history,
  canEdit,
  onClose,
}: {
  patientId: number;
  tooth: number;
  current: ToothFinding | null;
  history: ToothFinding[];
  canEdit: boolean;
  onClose: () => void;
}) {
  const [condition, setCondition] = useState<ToothCondition>(current?.condition ?? 'Healthy');
  const [surfaces, setSurfaces] = useState(current?.surfaces ?? '');
  const [notes, setNotes] = useState('');
  const bySurface = !!CONDITIONS[condition].surfaces;

  const save = useApiMutation(
    () => api('POST', `/records/${patientId}/teeth/${tooth}`, { condition, surfaces: bySurface ? surfaces : '', notes }),
    { refresh: [['record', patientId]] },
  );
  const toggle = (s: Surface) => setSurfaces((cur) => (cur.includes(s) ? cur.replace(s, '') : cur + s));

  return (
    <div className="tooth-panel">
      <div className="card-head">
        <h3>
          Tooth {tooth} · {toothName(tooth)}
        </h3>
        <button type="button" className="btn btn-sm" onClick={onClose}>
          Close
        </button>
      </div>
      <div className="tooth-panel-body">
        <div className="tooth-big">
          <ToothSvg
            tooth={tooth}
            condition={canEdit ? condition : (current?.condition ?? null)}
            surfaces={canEdit ? (bySurface ? surfaces || null : null) : (current?.surfaces ?? null)}
            onPart={canEdit && bySurface ? toggle : undefined}
          />
          <div className="hint">{canEdit && bySurface ? 'Click the surfaces that are affected' : 'Surfaces'}</div>
        </div>

        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ marginBottom: 14 }}>
            <strong>Now: </strong>
            {current ? (
              <>
                <Badge status={current.condition} /> {surfaceText(current.surfaces)}
                {current.notes && <div className="hint">{current.notes}</div>}
                <div className="hint">
                  {fmtStamp(current.created_at)}
                  {current.doctor_name ? ` · ${current.doctor_name}` : ''}
                </div>
              </>
            ) : (
              <span className="hint">Healthy (nothing recorded)</span>
            )}
          </div>

          {canEdit && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                save.mutate(undefined);
              }}
            >
              <label>Condition</label>
              <div className="chips-row">
                {CONDITION_NAMES.map((c) => (
                  <button key={c} type="button" className={`cond-chip ${c === condition ? 'selected' : ''}`} onClick={() => setCondition(c)}>
                    <i style={{ background: CONDITIONS[c].color }} />
                    {c}
                  </button>
                ))}
              </div>
              {bySurface && (
                <>
                  <label>Affected surfaces</label>
                  <div className="chips-row">
                    {SURFACES.map((s) => (
                      <button key={s} type="button" className={`cond-chip ${surfaces.includes(s) ? 'selected' : ''}`} onClick={() => toggle(s)}>
                        {SURFACE_NAMES[s]} ({s})
                      </button>
                    ))}
                  </div>
                </>
              )}
              <div className="field">
                <label>Examination notes</label>
                <input maxLength={255} placeholder="e.g. Deep cavity, sensitive to cold" value={notes} onChange={(e) => setNotes(e.target.value)} />
              </div>
              <button className="btn btn-primary" disabled={save.isPending}>
                Save finding
              </button>
            </form>
          )}
        </div>
      </div>

      {history.length > 0 && (
        <div className="tooth-history">
          <strong>History of tooth {tooth}</strong>
          {history.map((f) => (
            <div key={f.finding_id} className="tooth-history-row">
              <span className="hint">{fmtStamp(f.created_at)}</span>
              <Badge status={f.condition} />
              <span>
                {surfaceText(f.surfaces)}
                {f.notes ? `${f.surfaces ? ' · ' : ''}${f.notes}` : ''}
              </span>
              <span className="hint">{f.doctor_name ?? ''}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
