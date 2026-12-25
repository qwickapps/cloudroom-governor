import { useState } from 'react';
import { modelLabel, PRIORITY_HELP, PRIORITY_NAMES, providerLabel } from '../core/labels.js';
import { sourceLabel, sourceOf } from '../core/upstreams.js';
import { ModelPicker, modelName, type CatalogRow, type ProviderRow } from './ModelPicker.js';
import type { Preset } from '../core/presets.js';
import type { GovernorSettings } from '../core/settings.js';
import type { StatusSnapshot } from '../core/stats.js';
import type { Priority } from '../core/types.js';
import { count } from './format.js';
import { availabilityWords, useMachines } from './Machines.js';
import type { MachineCatalog } from '../core/machines.js';
import { sourceOf as laneSource } from '../core/upstreams.js';
import { Card, ErrorNote, Loading, Pill, useGov, useLive } from './shared.js';
import { AutoPresets, CatalogGrades } from './AutoPresets.js';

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

const EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;

function laneState(d: LaneDetail): { text: string; tone: 'ok' | 'warn' | 'bad' | 'accent' } {
  if (!d.usable) {
    if (/was removed/.test(d.why ?? '')) return { text: 'Removed', tone: 'bad' };
    return /not ready/.test(d.why ?? '') ? { text: 'Not ready', tone: 'warn' } : { text: "Can't use", tone: 'bad' };
  }
  if (d.kind === 'local') return { text: d.room ? 'Local, has room' : 'Local, busy', tone: 'accent' };
  if (d.kind === 'free') return { text: d.room ? 'Free, has room' : 'Free, busy', tone: 'accent' };
  return d.room ? { text: 'Has room', tone: 'ok' } : { text: 'Pacing', tone: 'warn' };
}

/**
 * A lane's name from the catalog, and where it runs. The harness is said once, in "where", so a
 * catalog name that repeats it ("OpenCode Flash Free" on OpenCode) drops it.
 */
export function laneWords(lane: { provider: string; model: string | null }, names: Map<string, CatalogRow>): { name: string; where: string } {
  const row = lane.model ? names.get(`${lane.provider}:${lane.model}`) : undefined;
  let name = row ? modelName(row) : lane.model ? modelLabel(lane.model) : `${providerLabel(lane.provider)}'s default model`;
  const harness = providerLabel(lane.provider);
  const brand = harness.split(' ')[0]!;
  if (lane.model && name.toLowerCase().startsWith(`${brand.toLowerCase()} `) && name.length > brand.length + 1) name = name.slice(brand.length + 1);
  name = name.charAt(0).toUpperCase() + name.slice(1);
  const src = sourceOf(lane.provider, lane.model);
  const where = src && src !== lane.provider && !src.startsWith(brand.toLowerCase()) ? `${sourceLabel(src)} · ${harness}` : harness;
  return { name, where };
}

/** Plain words for why a lane can't be used, and the need it lacks, if that is the reason. */
function whyWords(why: string | null): { text: string; need: string | null } {
  if (!why) return { text: '', need: null };
  const need = why.match(/is not known to have (.+)$/)?.[1] ?? null;
  if (need)
    return { text: `Its list doesn't say it has ${need.replace('long_context', 'a long context').replace('vision', 'image input')}.`, need: need.split(' and ')[0]!.trim() };
  if (/was removed/.test(why))
    return { text: `${providerLabel(why.replace(/ was removed.*$/, ''))} isn't in Cloudroom any more. Edit the preset to pick another harness.`, need: null };
  if (/not ready/.test(why)) return { text: `${why.replace(/ is not ready$/, '')} isn't ready on Cloudroom right now.`.replace(/^acp-/, ''), need: null };
  if (/not in .*model list/.test(why)) return { text: "It isn't in its provider's model list any more.", need: null };
  if (/account is unknown/.test(why)) return { text: "Where its models are spent isn't set. Set it in Settings, Model sources.", need: null };
  return { text: why, need: null };
}

function parseLane(s: string): { provider: string; model: string | null } {
  const i = s.indexOf(':');
  return i < 0 ? { provider: s, model: null } : { provider: s.slice(0, i), model: s.slice(i + 1) };
}

/** One machine's models as the picker's rows, from that machine's own catalog. */
function machineModels(m: MachineCatalog): { models: CatalogRow[]; providers: ProviderRow[]; ready: string[] } {
  const models: CatalogRow[] = m.providers.flatMap((p) =>
    p.models
      .filter((x) => !x.selectedOnly)
      .map((x) => ({ provider: p.id, model: x.model, in_catalog: 1, vision: null, context_window: null, tags: '', display_name: x.displayName, is_default: x.isDefault ? 1 : 0, source: laneSource(p.id, x.model) })),
  );
  const providers: ProviderRow[] = m.providers.map((p) => ({ id: p.id, name: p.name, logoUrl: null, pluginId: null }));
  return { models, providers, ready: m.providers.filter((p) => p.available && !p.error).map((p) => p.id) };
}

/** Which machine the page checks lanes against: null is every machine, as before. */
function MachineChoice({ machines, value, onChange }: { machines: MachineCatalog[]; value: string | null; onChange: (id: string | null) => void }) {
  if (!machines.length) return null;
  return (
    <div className="op-inline" style={{ alignItems: 'center' }}>
      <span className="op-label" id="op-preset-machine">
        Check models on
      </span>
      <div className="op-machines" role="group" aria-labelledby="op-preset-machine">
        <button type="button" aria-pressed={value === null} onClick={() => onChange(null)}>
          All machines
        </button>
        {machines.map((m) => (
          <button key={m.id} type="button" aria-pressed={value === m.id} onClick={() => onChange(m.id)}>
            {m.name}
          </button>
        ))}
      </div>
    </div>
  );
}

export function Presets() {
  const rpc = useGov();
  const presets = useLive(async () => ((await rpc.call('presets.list', null)) as { presets: PresetRow[] }).presets, [rpc], 15_000, 'presets.rows');
  const catalog = useLive(async () => ((await rpc.call('models.list', null)) as { models: CatalogRow[] }).models, [rpc], 60_000, 'models.rows');
  const names = new Map((catalog.data ?? []).map((m) => [`${m.provider}:${m.model}`, m]));
  const tag = async (d: LaneDetail, need: string) => {
    if (!d.lane.model) return;
    const row = names.get(`${d.lane.provider}:${d.lane.model}`);
    const tags = [
      ...new Set([
        ...(row?.tags ?? '')
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        need,
      ]),
    ];
    await rpc.call('models.tag', { provider: d.lane.provider, model: d.lane.model, tags });
    presets.reload();
    catalog.reload();
  };
  const status = useLive(async () => (await rpc.call('status', null)) as StatusSnapshot, [rpc], 30_000, 'status');
  const settings = useLive(async () => ((await rpc.call('settings.get', null)) as { settings: GovernorSettings }).settings, [rpc], 0, 'settings');
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const machines = useMachines();
  const [machineId, setMachineId] = useState<string | null>(null);
  const machineList = machines.data?.machines ?? [];
  const machine = machineList.find((m) => m.id === machineId) ?? null;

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
          <p className="op-lead">
            A preset says how capable a thread's model must be. Optimus runs it on the first model in the list that has room, and never drops below the preset. A model someone
            picks by hand always wins.
          </p>
        </div>
        <button type="button" className="op-btn op-btn-primary" onClick={() => setEditing('+new')}>
          Add a preset
        </button>
      </div>
      <ErrorNote error={error} />
      <MachineChoice machines={machineList} value={machine?.id ?? null} onChange={setMachineId} />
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

      {editing === '+new' && <PresetEditor preset={null} all={presets.data} machine={machine} onClose={() => setEditing(null)} onSaved={() => (setEditing(null), presets.reload())} />}

      <div className="op-preset-grid">
        {presets.data.map((p) =>
          editing === p.id ? (
            <div key={p.id} style={{ gridColumn: '1 / -1' }}>
              <PresetEditor preset={p} all={presets.data!} machine={machine} onClose={() => setEditing(null)} onSaved={() => (setEditing(null), presets.reload())} />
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
                    const w = laneWords(d.lane, names);
                    const why = d.usable ? null : whyWords(d.why);
                    return (
                      <li key={`${d.lane.provider}:${d.lane.model}`} className="op-lane op-lane-card">
                        <span className="op-lane-title">{w.name}</span>
                        <span className="op-lane-foot">
                          <span className="op-lane-where">{w.where}</span>
                          <Pill tone={st.tone}>{st.text}</Pill>
                        </span>
                        {why?.text && <span className="op-lane-why op-tone-bad">{why.text}</span>}
                        {machine && <span className="op-lane-why">On {machine.name}: {availabilityWords(machineList, machine, d.lane).text}</span>}
                        {why?.need && (
                          <button type="button" className="op-link op-lane-fix" onClick={() => void tag(d, why.need!)}>
                            Mark it as having {why.need === 'long_context' ? 'a long context' : why.need === 'vision' ? 'image input' : why.need}
                          </button>
                        )}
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
          Priority decides who starts first when an account is busy. The preset decides which models a thread may use. A Lightweight thread can be urgent, and a Super Smart one can
          wait its turn.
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
      <AutoPresets />
      <CatalogGrades />
    </main>
  );
}

function PresetEditor({ preset, all, machine, onClose, onSaved }: { preset: PresetRow | null; all: PresetRow[]; machine: MachineCatalog | null; onClose: () => void; onSaved: () => void }) {
  const rpc = useGov();
  const lists = useLive(async () => (await rpc.call('models.list', null)) as { models: CatalogRow[]; ready: string[]; providers?: ProviderRow[] }, [rpc], 0, 'models.lists');
  // With a machine chosen, the picker lists that machine's own models (a gateway registered only there included).
  const onMachine = machine ? machineModels(machine) : null;
  const catalog = { data: onMachine ? [...onMachine.models, ...(lists.data?.models ?? []).filter((x) => !onMachine.models.some((y) => y.provider === x.provider && y.model === x.model))] : lists.data?.models };
  const names = new Map((catalog.data ?? []).map((m) => [`${m.provider}:${m.model}`, m]));
  const [picking, setPicking] = useState(false);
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
      const r = (await rpc.call('presets.upsert', {
        id,
        name: name.trim(),
        description: description.trim(),
        lanes: lanes.join(', '),
        effort: effort ? (effort as 'low') : null,
        needs,
        step_down: stepDown || null,
      })) as { ok: boolean; error: string | null };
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
          {lanes.map((l, i) => {
            const w = laneWords(parseLane(l), names);
            return (
              <li key={l} className="op-lane">
                <span className="op-lane-name">
                  <span className="op-strong">{w.name}</span>
                  <span className="op-lane-why">{w.where}</span>
                  {machine && <span className="op-lane-why">On {machine.name}: {availabilityWords([machine], machine, parseLane(l)).text}</span>}
                </span>
                <span className="op-inline" style={{ flexWrap: 'nowrap', gap: 4 }}>
                  <button type="button" className="op-btn op-btn-sm" aria-label={`Move ${w.name} up`} disabled={i === 0} onClick={() => move(i, -1)}>
                    ↑
                  </button>
                  <button type="button" className="op-btn op-btn-sm" aria-label={`Move ${w.name} down`} disabled={i === lanes.length - 1} onClick={() => move(i, 1)}>
                    ↓
                  </button>
                  <button type="button" className="op-btn op-btn-sm op-btn-danger" aria-label={`Remove ${w.name}`} onClick={() => setLanes((x) => x.filter((y) => y !== l))}>
                    Remove
                  </button>
                </span>
              </li>
            );
          })}
          {lanes.length === 0 && <li className="op-small">No models yet.</li>}
        </ol>
        <div className="op-picker-wrap">
          <button type="button" className="op-btn" aria-expanded={picking} onClick={() => setPicking((v) => !v)}>
            + Add models
          </button>
          {picking && (
            <ModelPicker
              models={onMachine ? onMachine.models : (catalog.data ?? [])}
              providers={onMachine ? [...onMachine.providers, ...(lists.data?.providers ?? []).filter((x) => !onMachine.providers.some((y) => y.id === x.id))] : (lists.data?.providers ?? [])}
              ready={onMachine ? onMachine.ready : lists.data && lists.data.ready.length ? lists.data.ready : null}
              selected={lanes}
              onToggle={(l) => setLanes((x) => (x.includes(l) ? x.filter((y) => y !== l) : [...x, l]))}
              onClose={() => setPicking(false)}
            />
          )}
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
