import { useState } from 'react';
import { laneLabel, PRIORITY_HELP, PRIORITY_NAMES } from '../core/labels.js';
import type { Preset } from '../core/presets.js';
import type { GovernorSettings } from '../core/settings.js';
import type { StatusSnapshot } from '../core/stats.js';
import type { Priority } from '../core/types.js';
import { count } from './format.js';
import { Card, ErrorNote, Loading, Pill, useGov, useLive } from './shared.js';

interface LaneDetail {
  lane: { provider: string; model: string | null };
  preset: string;
  stepDown: boolean;
  usable: boolean;
  why: string | null;
  kind: string;
  room: boolean;
}
type PresetRow = Preset & { lanes_detail: LaneDetail[] };
interface CatalogRow {
  provider: string;
  model: string;
  in_catalog: number;
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;

function laneState(d: LaneDetail): { text: string; tone: 'ok' | 'warn' | 'bad' | 'accent' } {
  if (!d.usable) return { text: "Can't use", tone: 'bad' };
  if (d.kind === 'local') return { text: d.room ? 'Local, has room' : 'Local, busy', tone: 'accent' };
  return d.room ? { text: 'Has room', tone: 'ok' } : { text: 'Pacing', tone: 'warn' };
}

function parseLane(s: string): { provider: string; model: string | null } {
  const i = s.indexOf(':');
  return i < 0 ? { provider: s, model: null } : { provider: s.slice(0, i), model: s.slice(i + 1) };
}

export function Presets() {
  const rpc = useGov();
  const presets = useLive(async () => ((await rpc.call('presets.list', null)) as { presets: PresetRow[] }).presets, [rpc]);
  const status = useLive(async () => (await rpc.call('status', null)) as StatusSnapshot, [rpc], 30_000);
  const settings = useLive(async () => ((await rpc.call('settings.get', null)) as { settings: GovernorSettings }).settings, [rpc], 0);
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!presets.data) return <main className="op-main">{presets.error ? <ErrorNote error={presets.error} /> : <Loading lines={6} />}</main>;
  const threads = [...(status.data?.running ?? []), ...(status.data?.waiting ?? [])];
  const using = (id: string) => threads.filter((t) => t.preset === id).length;
  const setDefault = async (v: string) => {
    setError(null);
    const r = (await rpc.call('settings.update', { default_preset: v })) as { ok: boolean; error: string | null };
    if (!r.ok) setError(r.error);
    settings.reload();
  };

  return (
    <main className="op-main" data-testid="optimus-presets">
      <div className="op-between" style={{ alignItems: 'flex-end' }}>
        <div className="op-stack" style={{ maxWidth: 720 }}>
          <h1 className="op-h1-sm">Presets</h1>
          <p className="op-lead">A preset says how capable a thread's model must be. Optimus runs it on the first model in the list that has room, and never drops below the preset. A model someone picks by hand always wins.</p>
        </div>
        <button type="button" className="op-btn op-btn-primary" onClick={() => setEditing('+new')}>
          Add a preset
        </button>
      </div>
      <ErrorNote error={error} />
      <Card className="op-inline" label="op-def-h">
        <label id="op-def-h" htmlFor="op-def" className="op-label">
          Preset for new threads
        </label>
        <select id="op-def" className="op-select" value={settings.data?.default_preset ?? ''} onChange={(e) => void setDefault(e.target.value)}>
          <option value="">None: a new thread keeps the model it was given</option>
          {presets.data.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </Card>

      {editing === '+new' && <PresetEditor preset={null} all={presets.data} onClose={() => setEditing(null)} onSaved={() => (setEditing(null), presets.reload())} />}

      <div className="op-preset-grid">
        {presets.data.map((p) =>
          editing === p.id ? (
            <div key={p.id} style={{ gridColumn: '1 / -1' }}>
              <PresetEditor preset={p} all={presets.data!} onClose={() => setEditing(null)} onSaved={() => (setEditing(null), presets.reload())} />
            </div>
          ) : (
            <article key={p.id} className="op-card op-stack" aria-labelledby={`op-p-${p.id}`}>
              <div className="op-between">
                <h2 id={`op-p-${p.id}`} className="op-h2">
                  {p.name}
                </h2>
                <button type="button" className="op-link" onClick={() => setEditing(p.id)}>
                  Edit
                </button>
              </div>
              {p.description && <p className="op-small">{p.description}</p>}
              <ol className="op-lanes">
                {p.lanes_detail
                  .filter((d) => !d.stepDown)
                  .map((d) => {
                    const st = laneState(d);
                    return (
                      <li key={`${d.lane.provider}:${d.lane.model}`} className="op-lane" title={d.why ?? undefined}>
                        <span className="op-grow op-ellipsis">{laneLabel(d.lane)}</span>
                        <Pill tone={st.tone}>{st.text}</Pill>
                      </li>
                    );
                  })}
                {p.lanes_detail.length === 0 && <li className="op-small">No models yet. Edit to add some.</li>}
              </ol>
              <div className="op-muted">
                {count(using(p.id), 'thread')} now
                {p.effort ? ` · ${p.effort} effort` : ''}
                {p.needs ? ` · needs ${p.needs}` : ''}
                {p.step_down ? ` · may step down to ${presets.data!.find((x) => x.id === p.step_down)?.name ?? p.step_down}` : ''}
              </div>
            </article>
          ),
        )}
      </div>

      <Card className="op-stack" label="op-prio-h">
        <h2 id="op-prio-h" className="op-h2">
          Priority is separate
        </h2>
        <p className="op-small" style={{ maxWidth: 720 }}>
          Priority decides who starts first when an account is busy. The preset decides which models a thread may use. A Lightweight thread can be urgent, and a Super Smart one can wait its turn.
        </p>
        <div className="op-options" role="list" aria-label="Priority levels">
          {([0, 1, 2, 3] as Priority[]).map((p) => (
            <div key={p} className="op-option" role="listitem">
              <span className="op-h3">{PRIORITY_NAMES[p]}</span>
              <span className="op-small">{PRIORITY_HELP[p]}</span>
            </div>
          ))}
        </div>
      </Card>
    </main>
  );
}

function PresetEditor({ preset, all, onClose, onSaved }: { preset: PresetRow | null; all: PresetRow[]; onClose: () => void; onSaved: () => void }) {
  const rpc = useGov();
  const catalog = useLive(async () => ((await rpc.call('models.list', null)) as { models: CatalogRow[] }).models, [rpc], 0);
  const [name, setName] = useState(preset?.name ?? '');
  const [description, setDescription] = useState(preset?.description ?? '');
  const [lanes, setLanes] = useState<string[]>(
    (preset?.lanes ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  );
  const [effort, setEffort] = useState<string>(preset?.effort ?? '');
  const [needs, setNeeds] = useState(preset?.needs ?? '');
  const [stepDown, setStepDown] = useState(preset?.step_down ?? '');
  const [add, setAdd] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const options = (catalog.data ?? []).map((m) => `${m.provider}:${m.model}`).filter((x) => !lanes.includes(x));
  const move = (i: number, d: number) =>
    setLanes((l) => {
      const n = [...l];
      const j = i + d;
      if (j < 0 || j >= n.length) return n;
      [n[i], n[j]] = [n[j]!, n[i]!];
      return n;
    });
  const needSet = new Set(
    needs
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  );
  const toggleNeed = (n: string) => {
    const s = new Set(needSet);
    if (s.has(n)) s.delete(n);
    else s.add(n);
    setNeeds([...s].join(', '));
  };
  const id =
    preset?.id ??
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      if (!id) throw new Error('Give the preset a name');
      const r = (await rpc.call('presets.upsert', { id, name: name.trim(), description: description.trim(), lanes: lanes.join(', '), effort: effort ? (effort as 'low') : null, needs, step_down: stepDown || null })) as { ok: boolean; error: string | null };
      if (!r.ok) setError(r.error);
      else onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!preset || !confirm(`Delete the ${preset.name} preset? Threads that use it keep the model they have.`)) return;
    setBusy(true);
    const r = (await rpc.call('presets.delete', { id: preset.id })) as { ok: boolean; error: string | null };
    setBusy(false);
    if (!r.ok) setError(r.error);
    else onSaved();
  };

  return (
    <Card className="op-stack-lg">
      <div className="op-between">
        <h2 className="op-h2">{preset ? `Edit ${preset.name}` : 'New preset'}</h2>
        <button type="button" className="op-link" onClick={onClose}>
          Cancel
        </button>
      </div>
      <div className="op-row" style={{ gap: 16 }}>
        <label className="op-field">
          <span className="op-label">Name</span>
          <input className="op-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Smart" />
        </label>
        <label className="op-field">
          <span className="op-label">What it's for</span>
          <input className="op-input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Most coding and reviews" />
        </label>
      </div>
      <div className="op-stack">
        <span className="op-label">Models, best first</span>
        <ol className="op-lanes">
          {lanes.map((l, i) => (
            <li key={l} className="op-lane">
              <span className="op-grow op-ellipsis">{laneLabel(parseLane(l))}</span>
              <span className="op-inline" style={{ flexWrap: 'nowrap', gap: 4 }}>
                <button type="button" className="op-btn op-btn-sm" aria-label={`Move ${l} up`} disabled={i === 0} onClick={() => move(i, -1)}>
                  ↑
                </button>
                <button type="button" className="op-btn op-btn-sm" aria-label={`Move ${l} down`} disabled={i === lanes.length - 1} onClick={() => move(i, 1)}>
                  ↓
                </button>
                <button type="button" className="op-btn op-btn-sm op-btn-danger" aria-label={`Remove ${l}`} onClick={() => setLanes((x) => x.filter((y) => y !== l))}>
                  Remove
                </button>
              </span>
            </li>
          ))}
          {lanes.length === 0 && <li className="op-small">No models yet.</li>}
        </ol>
        <div className="op-inline">
          <select className="op-select" aria-label="Model to add" value={add} onChange={(e) => setAdd(e.target.value)}>
            <option value="">Add a model…</option>
            {options.map((o) => (
              <option key={o} value={o}>
                {laneLabel(parseLane(o))}
              </option>
            ))}
          </select>
          <input className="op-input" aria-label="Or type provider:model" placeholder="or provider:model" value={add && options.includes(add) ? '' : add} onChange={(e) => setAdd(e.target.value.trim())} />
          <button type="button" className="op-btn" disabled={!add || lanes.includes(add)} onClick={() => (setLanes((l) => [...l, add]), setAdd(''))}>
            Add
          </button>
        </div>
        {catalog.data && catalog.data.length === 0 && <p className="op-muted">No model lists read yet. They are read from each provider every few minutes.</p>}
      </div>
      <div className="op-row" style={{ gap: 16 }}>
        <label className="op-field">
          <span className="op-label">Reasoning effort</span>
          <select className="op-select" value={effort} onChange={(e) => setEffort(e.target.value)}>
            <option value="">Leave as it is</option>
            {EFFORTS.map((e) => (
              <option key={e} value={e}>
                {e}
              </option>
            ))}
          </select>
        </label>
        <div className="op-field">
          <span className="op-label">Needs</span>
          <div className="op-inline">
            {['vision', 'long_context'].map((n) => (
              <button key={n} type="button" className="op-chip" aria-pressed={needSet.has(n)} onClick={() => toggleNeed(n)}>
                {n === 'vision' ? 'Reads images' : 'Long context'}
              </button>
            ))}
          </div>
        </div>
        <label className="op-field">
          <span className="op-label">When none has room</span>
          <select className="op-select" value={stepDown} onChange={(e) => setStepDown(e.target.value)}>
            <option value="">Wait for room</option>
            {all
              .filter((p) => p.id !== preset?.id)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  Step down to {p.name}
                </option>
              ))}
          </select>
        </label>
      </div>
      <ErrorNote error={error} />
      <div className="op-inline">
        <button type="button" className="op-btn op-btn-primary" disabled={busy || !name.trim()} onClick={() => void save()}>
          {busy ? 'Saving…' : 'Save preset'}
        </button>
        <button type="button" className="op-btn" onClick={onClose}>
          Cancel
        </button>
        {preset && (
          <button type="button" className="op-btn op-btn-danger" style={{ marginLeft: 'auto' }} disabled={busy} onClick={() => void remove()}>
            Delete preset
          </button>
        )}
      </div>
      <p className="op-muted">Saving shows in History, where you can undo it.</p>
    </Card>
  );
}
