import { useEffect, useRef, useState, type ReactNode } from 'react';
import { modelLabel, providerLabel } from '../core/labels.js';
import { sourceLabel, sourceOf } from '../core/upstreams.js';
import type { Preset, PresetInput } from '../core/presets.js';
import type { GovernorSettings } from '../core/settings.js';
import { modelName, type CatalogRow } from './ModelPicker.js';
import { ErrorNote, Pill, useGov, useLive } from './shared.js';
import { useDialogContainment } from './dialog.js';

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

interface Detail {
  lane: { provider: string; model: string | null };
  preset?: string; usable: boolean; room: boolean; stepDown: boolean; why: string | null;
}
export type PresetRow = Preset & { lanes_detail: Detail[]; thread_count: number; revision: string; route_names?: string[]; protected_preset: boolean; referenced_by: string[] };
type Catalog = { models: CatalogRow[]; ready: string[] };
const keyOf = (l: Detail['lane']) => `${l.provider}${l.model ? `:${l.model}` : ''}`;
const parse = (s: string): Detail['lane'] => { const i = s.indexOf(':'); return i < 0 ? { provider: s, model: null } : { provider: s.slice(0, i), model: s.slice(i + 1) }; };
const split = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
const TEMPLATES = [
  ['Scientist', 'super-smart', 'Design & hard problems'], ['Engineer', 'smart', 'Coding & review'],
  ['Builder', 'average', 'Build & test'], ['Worker', 'lightweight', 'Docs & routine tasks'],
  ['Leader', 'smart', 'Coordinate projects'], ['Director', 'super-smart', 'Oversee the fleet'], ['Empty', '', ''],
] as const;

/** Shared native dialog: a full screen editor / desktop drawer, or a bottom sheet. */
export function PresetDialog({ title, close, children, footer, panel = false, busy = false, action }: {
  title: string; close: () => void; children: ReactNode; footer?: ReactNode; panel?: boolean; busy?: boolean; action?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const contain = useDialogContainment(ref, true, close, busy);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.showModal();
    return () => { ref.current?.close(); previous?.focus(); };
  }, []);
  return <dialog ref={ref} className={`op-dialog op-preset-dialog ${panel ? 'op-preset-panel' : 'op-preset-sheet'}`} aria-label={title} {...contain}>
    <header className="op-preset-dialog-head">{panel && <button type="button" className="op-link" aria-label="Back" disabled={busy} onClick={close}>‹</button>}<h2>{title}</h2>{action}</header>
    <div className="op-preset-dialog-body">{children}</div>
    {footer && <footer className="op-preset-dialog-foot">{footer}</footer>}
  </dialog>;
}

function Choices({ items, value, choose, label, disabled = false }: { items: { id: string; name: string }[]; value: string; choose: (v: string) => void; label: string; disabled?: boolean }) {
  return <div className="op-preset-choices" role="group" aria-label={label}>{items.map((p) => <label key={p.id} className={value === p.id ? 'selected' : ''}><input type="radio" name={label} disabled={disabled} checked={value === p.id} onChange={() => choose(p.id)} />{p.name}</label>)}</div>;
}

export function Presets() {
  const rpc = useGov();
  const rows = useLive(async () => ((await rpc.call('presets.list', null)) as { presets: PresetRow[] }).presets, [rpc], 15_000, 'presets.rows');
  const catalog = useLive(async () => (await rpc.call('models.list', null)) as Catalog, [rpc], 60_000, 'models.lists');
  const settings = useLive(async () => ((await rpc.call('settings.get', null)) as { settings: GovernorSettings }).settings, [rpc], 0, 'settings');
  const [editor, setEditor] = useState<PresetRow | 'new' | null>(null);
  const [defaultOpen, setDefaultOpen] = useState(false);
  const [defaultChoice, setDefaultChoice] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const names = new Map((catalog.data?.models ?? []).map((m) => [`${m.provider}:${m.model}`, m]));
  const defaultId = settings.data?.default_preset ?? '';
  const setDefault = async (id: string) => {
    setDefaultChoice(id);
    setBusy(true); setError(null);
    try {
      const r = await rpc.call('settings.update', { default_preset: id });
      if (!r.ok) throw new Error(r.error ?? 'Try again');
      settings.reload(); setDefaultOpen(false); setNote('Saved. New threads use this choice.');
    } catch (e) {
      setDefaultChoice(defaultId);
      setError(`Not saved: ${e instanceof Error ? e.message : String(e)}`);
    } finally { setBusy(false); }
  };
  return <main className="op-main op-presets-page" data-testid="optimus-presets">
    <div className="op-between"><h1 className="op-h1-sm">Presets</h1><button type="button" className="op-btn op-btn-primary" onClick={() => setEditor('new')}><span aria-hidden="true">+</span> Add preset</button></div>
    <p className="op-small">A preset is a list of models for one kind of work. Optimus uses the first one that is ready.</p>
    <div className="op-preset-default">New threads use: <strong>{rows.data?.find((p) => p.id === defaultId)?.name ?? 'their own model'}</strong><button type="button" className="op-link" disabled={!settings.data} onClick={() => { setDefaultChoice(defaultId); setError(null); setNote(''); setDefaultOpen(true); }}>Change</button></div>
    <ErrorNote error={defaultOpen ? null : error} />
    {note && <p role="status" className="op-preset-saved">{note}</p>}
    {!rows.data ? rows.error ? <div className="op-card"><p>Couldn't load presets.</p><button type="button" className="op-btn" onClick={rows.reload}>Try again</button></div> : <p role="status">Loading presets…</p> : rows.data.length === 0 ? <p className="op-card">No presets yet. Add one to choose models by kind of work.</p> :
      <div className="op-preset-list">{rows.data.map((p) => {
        const ready = p.lanes_detail.find((d) => d.usable && d.room);
        return <button type="button" key={p.id} className="op-preset-summary" onClick={() => { setEditor(p); setNote(''); }}>
          <span className="op-preset-name"><strong>{p.name}</strong><span>{p.description}</span></span>
          <span className={`op-preset-now ${ready ? 'is-ready' : ''}`}>Now: {ready ? laneWords(ready.lane, names).name : 'none ready, work waits'}</span>
          <span className="op-preset-mode"><Pill tone={p.mode === 'auto' ? 'accent' : 'quiet'}>{p.mode === 'auto' ? 'Automatic' : 'Custom'}</Pill></span>
          <span className="op-preset-count">{p.thread_count} threads</span><span className="op-preset-chevron" aria-hidden="true">›</span>
        </button>;
      })}</div>}
    {editor && <PresetEditor preset={editor === 'new' ? null : editor} all={rows.data ?? []} catalog={catalog.data} defaultId={defaultId} close={() => setEditor(null)} saved={(text) => { setEditor(null); setNote(text); rows.reload(); settings.reload(); }} />}
    {defaultOpen && <PresetDialog title="New threads use" close={() => setDefaultOpen(false)} busy={busy} footer={<button type="button" className="op-btn" disabled={busy} onClick={() => setDefaultOpen(false)}>Cancel</button>}>
      <ErrorNote error={error} /><Choices label="New threads use" items={[{ id: '', name: 'Their own model' }, ...(rows.data ?? [])]} value={defaultChoice} disabled={busy} choose={(id) => { if (!busy) void setDefault(id); }} /><p className="op-small">Choose one to apply it to new threads only.</p>
    </PresetDialog>}
  </main>;
}

function PresetEditor({ preset, all, catalog, defaultId, close, saved }: { preset: PresetRow | null; all: PresetRow[]; catalog: Catalog | null; defaultId: string; close: () => void; saved: (s: string) => void }) {
  const rpc = useGov();
  const initial = preset?.mode === 'auto' ? preset.lanes_detail.filter((d) => !d.stepDown).map((d) => keyOf(d.lane)) : split(preset?.lanes ?? '');
  const [lanes, setLanes] = useState(initial);
  const [mode, setMode] = useState<'auto' | 'manual'>(preset?.mode ?? 'auto');
  const [name, setName] = useState(preset?.name ?? '');
  const [template, setTemplate] = useState('Engineer');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sheet, setSheet] = useState<'discard' | 'replace' | 'mine' | 'delete' | 'rename' | 'why' | 'actions' | null>(null);
  const [selected, setSelected] = useState(0);
  const [whyKey, setWhyKey] = useState('');
  const [replacement, setReplacement] = useState('');
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState('');
  const pending = useRef<(() => void) | null>(null);
  const names = new Map((catalog?.models ?? []).map((m) => [`${m.provider}:${m.model}`, m]));
  const words = (key: string) => laneWords(parse(key), names);
  const requestClose = () => { if (busy) return; if (dirty) setSheet('discard'); else close(); };
  useEffect(() => {
    if (!dirty) return;
    const prevent = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', prevent);
    return () => window.removeEventListener('beforeunload', prevent);
  }, [dirty]);
  const edit = (fn: () => void) => {
    if (mode === 'auto') { pending.current = fn; setSheet('mine'); }
    else { fn(); setDirty(true); }
  };
  const move = (direction: number) => edit(() => setLanes((old) => { const next = [...old]; const to = selected + direction; [next[selected], next[to]] = [next[to]!, next[selected]!]; return next; }));
  const stateOf = (key: string) => {
    const detail = preset?.lanes_detail.find((d) => keyOf(d.lane) === key);
    if (detail) return detail.usable ? detail.room ? 'Ready' : 'Busy, work waits' : /not ready|signed/i.test(detail.why ?? '') ? 'Not signed in' : 'Not available';
    return catalog?.ready.includes(parse(key).provider) ? 'Ready' : 'Not signed in';
  };
  const save = async () => {
    setBusy(true); setError(null);
    try {
      let input: PresetInput;
      if (!preset) {
        const spec = TEMPLATES.find(([label]) => label === template)!;
        const base = all.find((p) => p.id === template.toLowerCase()) ?? all.find((p) => p.id === spec[1]);
        if (template !== 'Empty' && !base) throw new Error('This template is not available. Try another.');
        const id = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64);
        if (!id) throw new Error('Give the preset a name.');
        if (all.some((p) => p.id === id || p.name.toLowerCase() === name.trim().toLowerCase())) throw new Error('A preset with this name already exists.');
        input = { id, name: name.trim(), description: spec[2], lanes: base?.lanes ?? '', mode: template === 'Empty' ? 'manual' : 'auto', effort: base?.effort ?? null, needs: base?.needs ?? '', step_down: base?.step_down ?? null };
      } else input = { id: preset.id, name: name.trim(), mode, ...(mode === 'manual' ? { lanes: lanes.join(', ') } : {}) };
      const r = await rpc.call('presets.upsert', { ...input, expected: preset?.revision ?? null });
      if (!r.ok) throw new Error(r.error ?? 'Try again');
      saved('Saved. Threads use it from their next message.');
    } catch (e) { setError(`Not saved: ${e instanceof Error ? e.message : String(e)} Your changes are still here.`); } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!preset) return;
    setBusy(true); setError(null);
    try {
      const r = await rpc.call('presets.delete', { id: preset.id, replacement: replacement || undefined, expectedThreads: preset.thread_count, expectedDefault: defaultId === preset.id });
      if (!r.ok) throw new Error(r.error ?? 'Try again');
      saved(`Deleted ${preset.name}. Threads use their replacement from their next message.`);
    } catch (e) { setError(`Not saved: ${e instanceof Error ? e.message : String(e)} Your changes are still here.`); } finally { setBusy(false); }
  };
  const inherited = preset?.lanes_detail.filter((d) => d.stepDown && !lanes.includes(keyOf(d.lane))) ?? [];
  const routeNames = preset?.route_names ?? [];
  const whyDetail = preset?.lanes_detail.find((d) => keyOf(d.lane) === whyKey);
  const affected = preset?.thread_count ?? 0;
  const inUse = affected > 0 || defaultId === preset?.id || !!preset?.referenced_by.length;
  return <>
    <PresetDialog title={preset ? name : 'Add preset'} close={requestClose} busy={busy} panel action={preset && !preset.protected_preset ? <button type="button" className="op-link" onClick={() => setSheet('rename')}>Rename</button> : undefined} footer={<><button type="button" className="op-btn" disabled={busy} onClick={requestClose}>Cancel</button><button type="button" className="op-btn op-btn-primary" disabled={busy || !name.trim() || (!!preset && !dirty)} onClick={() => void save()}>{busy ? 'Saving…' : preset ? 'Save' : 'Create'}</button></>}>
      <ErrorNote error={error} />
      {!preset ? <><h3 className="op-h3">Start from</h3><p className="op-small">Templates start in Automatic. Empty starts in Custom.</p><Choices label="Start from" items={TEMPLATES.map(([label]) => ({ id: label, name: label }))} value={template} choose={(v) => { setTemplate(v); setDirty(true); }} /><label className="op-field"><span className="op-label">Name</span><input className="op-input" value={name} onChange={(e) => { setName(e.target.value); setDirty(true); }} /></label><p className="op-small">Existing threads won’t change.</p></> : <>
        <div className="op-preset-switch" role="group" aria-label="Preset mode"><button type="button" aria-pressed={mode === 'auto'} onClick={() => { if (mode !== 'auto') setSheet('replace'); }}>Automatic</button><button type="button" aria-pressed={mode === 'manual'} onClick={() => { if (mode !== 'manual') edit(() => {}); }}>Custom</button></div>
        <p className="op-small">{mode === 'auto' ? <>Optimus keeps this list up to date.<br />We ask before switching to Custom.</> : 'You choose the models and their order.'}</p>
        <div className="op-between op-preset-order-head"><h3 className="op-h3">Model order</h3><button type="button" className="op-link" onClick={() => edit(() => setPicking(true))}>+ Add model</button></div>
        {lanes.length ? <ol className="op-preset-models" aria-label="Model order">{lanes.map((key, i) => <li key={key}><span className="op-preset-number">{i + 1}</span><span className="op-grow"><strong>{words(key).name}</strong><span className={`op-preset-state ${stateOf(key) === 'Ready' ? 'is-ready' : ''}`}>{stateOf(key)}</span></span><button type="button" className="op-link" onClick={() => { setWhyKey(key); setSheet('why'); }}>Why this model?</button><button type="button" className="op-link op-preset-more" aria-label={`Actions for ${words(key).name}`} onClick={() => { setSelected(i); setSheet('actions'); }}>•••</button></li>)}</ol> : <p className="op-card">No models yet. Add one, or switch to Automatic.</p>}
        {inherited.length > 0 && <section className="op-stack"><h3 className="op-h3">Fallback models</h3><p className="op-small">From the fallback preset. Edit that preset to change these models.</p><ul className="op-preset-models" aria-label="Fallback models">{inherited.map((d) => {
          const key = keyOf(d.lane);
          return <li key={key}><span className="op-grow"><strong>{words(key).name}</strong><span className={`op-preset-state ${stateOf(key) === 'Ready' ? 'is-ready' : ''}`}>{stateOf(key)}</span></span><button type="button" className="op-link" onClick={() => { setWhyKey(key); setSheet('why'); }}>Why this model?</button></li>;
        })}</ul></section>}
        <div className="op-preset-impact">{preset.protected_preset ? <p className="op-small op-preset-protected"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><rect x="4" y="10" width="16" height="11" rx="2" /><path d="M8 10V6a4 4 0 0 1 8 0v4" /></svg><span>Jarvis uses this preset, so it can't be deleted.</span></p> : <><span className="op-small">{affected ? `${affected} threads affected${defaultId === preset.id ? ', and new threads' : ''}` : defaultId === preset.id ? 'New threads affected' : 'No threads affected'}</span><button type="button" className="op-link op-tone-bad" onClick={() => { setError(null); setSheet('delete'); }}>Delete preset</button></>}</div>
      </>}
    </PresetDialog>
    {picking && <PresetDialog title="Add model" panel close={() => setPicking(false)} footer={<button type="button" className="op-btn" onClick={() => setPicking(false)}>Cancel</button>}>
      <label className="op-field"><span className="op-h3">Search by name</span><input className="op-input" autoFocus value={query} onChange={(e) => setQuery(e.target.value)} /></label>
      {!catalog ? <p role="status">Loading models…</p> : <><p className="op-small">{catalog.models.filter((m) => !lanes.includes(`${m.provider}:${m.model}`) && `${modelName(m)} ${providerLabel(m.provider)}`.toLowerCase().includes(query.toLowerCase())).length} matches</p><ul className="op-preset-models">{catalog.models.filter((m) => !lanes.includes(`${m.provider}:${m.model}`) && `${modelName(m)} ${providerLabel(m.provider)}`.toLowerCase().includes(query.toLowerCase())).map((m) => <li key={`${m.provider}:${m.model}`}><span className="op-grow"><strong>{modelName(m)}</strong><span className="op-small">{providerLabel(m.provider)}</span></span><span className="op-small">{m.in_catalog && catalog.ready.includes(m.provider) ? 'Ready' : 'Not available'}</span><button type="button" className="op-btn op-btn-primary" aria-label={`Add ${modelName(m)}`} onClick={() => { setLanes((old) => [...old, `${m.provider}:${m.model}`]); setDirty(true); setPicking(false); setQuery(''); }}>Add</button></li>)}</ul></>}
      <p className="op-small">Added models go at the end of your list.</p>
    </PresetDialog>}
    {sheet === 'discard' && <PresetDialog title="Discard your changes?" close={() => setSheet(null)} footer={<><button type="button" className="op-btn" onClick={() => setSheet(null)}>Keep editing</button><button type="button" className="op-btn op-btn-primary" onClick={close}>Discard</button></>}><p className="op-small">Your changes have not been saved.</p></PresetDialog>}
    {sheet === 'mine' && <PresetDialog title="Make this your own list?" close={() => setSheet(null)} footer={<><button type="button" className="op-btn" onClick={() => setSheet(null)}>Keep automatic</button><button type="button" className="op-btn op-btn-primary" onClick={() => { setMode('manual'); setDirty(true); setSheet(null); pending.current?.(); pending.current = null; }}>Make it mine</button></>}><p className="op-small">Switch to Custom to choose the models and their order.</p></PresetDialog>}
    {sheet === 'replace' && <PresetDialog title="Replace your list with Optimus's list?" busy={busy} close={() => setSheet(null)} footer={<><button type="button" className="op-btn" onClick={() => setSheet(null)}>Keep mine</button><button type="button" className="op-btn op-btn-primary" onClick={async () => {
      setBusy(true); setError(null);
      try { const r = await rpc.call('presets.upsert', { id: preset!.id, expected: preset!.revision, mode: 'auto' }); if (!r.ok) throw new Error(r.error ?? 'Try again'); saved('Saved. Threads use it from their next message.'); }
      catch (e) { setError(`Not saved: ${e instanceof Error ? e.message : String(e)} Your changes are still here.`); setSheet(null); }
      finally { setBusy(false); }
    }} disabled={busy}>Replace</button></>}><p className="op-small">Your own list will be replaced. {affected ? `${affected} threads use it from their next message.` : 'No threads affected.'}</p></PresetDialog>}
    {sheet === 'rename' && <PresetDialog title="Rename preset" close={() => setSheet(null)} footer={<button type="button" className="op-btn op-btn-primary" onClick={() => setSheet(null)}>Done</button>}><label className="op-field">Name<input className="op-input" value={name} onChange={(e) => { setName(e.target.value); setDirty(true); }} /></label></PresetDialog>}
    {sheet === 'actions' && <PresetDialog title={words(lanes[selected]!).name} close={() => setSheet(null)} footer={<button type="button" className="op-btn" onClick={() => setSheet(null)}>Cancel</button>}><div className="op-preset-actions"><button type="button" disabled={selected === 0} onClick={() => { setSheet(null); move(-1); }}>Move up</button><button type="button" disabled={selected === lanes.length - 1} onClick={() => { setSheet(null); move(1); }}>Move down</button><button type="button" className="op-tone-bad" onClick={() => { setSheet(null); edit(() => setLanes((old) => old.filter((_, i) => i !== selected))); }}>Remove</button></div></PresetDialog>}
    {sheet === 'why' && <ModelWhy name={words(whyKey).name} presetId={whyDetail?.preset ?? preset!.id} purpose={preset!.description} lane={parse(whyKey)} state={stateOf(whyKey)} close={() => setSheet(null)} />}
    {sheet === 'delete' && <PresetDialog title={`Delete ${preset!.name}?`} close={() => setSheet(null)} busy={busy} footer={<><button type="button" className="op-btn" disabled={busy} onClick={() => setSheet(null)}>Cancel</button><button type="button" className="op-btn op-btn-danger-fill" disabled={busy || routeNames.length > 0 || (inUse && !replacement)} onClick={() => void remove()}>{busy ? 'Deleting…' : inUse ? 'Delete and move them' : 'Delete'}</button></>}>
      <ErrorNote error={error} /><p className="op-small">{routeNames.length ? `Change the preset on these routes before deleting: ${routeNames.join(', ')}.` : inUse ? `${preset!.name} is used by ${affected} threads${defaultId === preset!.id ? ', and new threads' : ''}. What should they use instead?` : `Delete ${preset!.name}? Nothing uses it.`}</p>
      {!!preset!.referenced_by.length && <p className="op-small">Also used as a fallback by {preset!.referenced_by.join(', ')}.</p>}
      {inUse && !routeNames.length && <><Choices label="Use instead" items={all.filter((p) => p.id !== preset!.id)} value={replacement} choose={setReplacement} /><p className="op-small">Existing threads switch on their next message.</p></>}
    </PresetDialog>}
  </>;
}

function ModelWhy({ name, presetId, purpose, lane, state, close }: { name: string; presetId: string; purpose: string; lane: Detail['lane']; state: string; close: () => void }) {
  const rpc = useGov();
  const data = useLive(async () => (await rpc.call('auto.view', null)) as { presets: { id: string; lanes: { lane: Detail['lane']; origin: string; stats: { completed: number; failedModel: number; advertisedContext: number | null } }[] }[] }, [rpc], 0);
  const model = data.data?.presets.find((p) => p.id === presetId)?.lanes.find((m) => keyOf(m.lane) === keyOf(lane));
  return <PresetDialog title={name} close={close} footer={<button type="button" className="op-btn op-btn-primary" onClick={close}>Done</button>}>
    {data.error ? <ErrorNote error={data.error} /> : !data.data ? <p role="status">Loading…</p> : <><p className="op-small">{model && (model.stats.advertisedContext ?? 0) >= 200000 && /design/i.test(purpose) ? 'Can review long design briefs at once.' : model?.origin === 'successor' ? 'Replaces a model that is no longer available.' : model?.origin === 'peer' ? 'A newer model in the same family.' : 'Included in this preset’s model list.'}</p><p className="op-small">{model ? `${model.stats.completed} tasks finished, ${model.stats.failedModel} failed.` : 'No results recorded for this list yet.'}</p><p className={`op-small${state === 'Ready' ? ' op-tone-ok' : ''}`}>{state === 'Ready' ? 'Ready now.' : `${state}.`}</p></>}
  </PresetDialog>;
}
