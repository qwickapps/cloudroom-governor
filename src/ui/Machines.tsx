import { useEffect, useState } from 'react';
import { fixWords, laneOnMachine, needsAttention, type MachineCatalog, type MachineProvider } from '../core/machines.js';
import { modelLabel } from '../core/labels.js';
import { at } from './format.js';
import { useAsk } from './OptimusAsk.js';
import { Card, CLOUDROOM_AGENTS_SETTINGS, ErrorNote, Loading, openCloudroomPage, Pill, useGov, useLive, type Go } from './shared.js';

export interface MachinesRead {
  readAt: number;
  machines: MachineCatalog[];
}

/** Cloudroom's machines and what each can run, read through Optimus (cached for a minute). */
export function useMachines() {
  const rpc = useGov();
  return useLive(async () => (await rpc.call('machines.catalog', {})) as MachinesRead, [rpc], 60_000, 'machines.catalog');
}

interface Row {
  provider: string;
  providerName: string;
  model: string;
  name: string;
}

/** Every model any machine lists, once, by provider then name. */
function catalogRows(machines: MachineCatalog[]): Row[] {
  const rows = new Map<string, Row>();
  for (const m of machines)
    for (const p of m.providers)
      for (const x of p.models) {
        const key = `${p.id}:${x.model}`;
        if (!rows.has(key)) rows.set(key, { provider: p.id, providerName: p.name, model: x.model, name: x.displayName ?? modelLabel(x.model) });
      }
  return [...rows.values()].sort((a, b) => a.providerName.localeCompare(b.providerName) || a.name.localeCompare(b.name));
}

/** A model's state on one machine, in words: available, where else, or why it couldn't be checked. */
export function availabilityWords(machines: MachineCatalog[], m: MachineCatalog, lane: { provider: string; model: string | null }): { text: string; tone: 'ok' | 'warn' | 'quiet' } {
  const st = laneOnMachine(m, lane);
  if (st.state === 'available') return { text: 'Available', tone: 'ok' };
  if (st.state === 'selected-only') return { text: 'Only for threads already using it', tone: 'quiet' };
  if (st.state === 'unknown') return { text: `Couldn't check: ${st.why}`, tone: 'warn' };
  const elsewhere = machines.filter((x) => x.id !== m.id && laneOnMachine(x, lane).state === 'available').map((x) => x.name);
  return { text: elsewhere.length ? `Only on ${elsewhere.join(', ')}` : 'Not on this machine', tone: 'quiet' };
}

/** The model catalog of one machine, with a switch between machines. Switching only changes the view. */
export function ModelAvailability({
  read,
  selected,
  onSelect,
  onRefresh,
  refreshing = false,
  heading = 'Model availability',
  noDefault = false,
  prompt,
}: {
  read: MachinesRead;
  selected: string | null;
  onSelect: (id: string) => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  heading?: string;
  /** Show no machine until one is picked, rather than the first online one. */
  noDefault?: boolean;
  /** What to say while no machine is picked (with noDefault). */
  prompt?: string;
}) {
  const ask = useAsk();
  const { machines } = read;
  if (!machines.length)
    return (
      <Card className="op-stack" label="op-models-h">
        <h2 id="op-models-h" className="op-h2">
          {heading}
        </h2>
        <p className="op-empty">Cloudroom reports no machines yet.</p>
      </Card>
    );
  const m = machines.find((x) => x.id === selected) ?? (noDefault ? null : (machines.find((x) => x.online) ?? machines[0]!));
  const rows = catalogRows(machines);
  const unread = m ? m.providers.filter((p) => p.error) : [];
  const perProject = m ? m.providers.filter((p) => p.scope === 'workspace' && !p.error).map((p) => p.name) : [];
  return (
    <Card className="op-stack op-catalog" label="op-models-h">
      <h2 id="op-models-h" className="op-h2">
        {heading}
      </h2>
      <div className="op-machines" role="group" aria-label="Choose a machine">
        {machines.map((x) => (
          <button key={x.id} type="button" aria-pressed={x.id === m?.id} onClick={() => onSelect(x.id)}>
            {x.name}
            {!x.online && <span className="op-sr-only"> (offline)</span>}
          </button>
        ))}
      </div>
      {m?.reason && <p className="op-note">{m.reason}. Its models can't be checked until it is back.</p>}
      {!m ? (
        <p className="op-empty">{prompt ?? 'Pick a machine to see what it can run.'}</p>
      ) : rows.length === 0 ? (
        <p className="op-empty">No machine lists any models yet.</p>
      ) : (
        <ul className="op-catalog-list" aria-label={`Models on ${m.name}`}>
          {rows.map((r) => {
            const w = availabilityWords(machines, m, r);
            return (
              <li key={`${r.provider}:${r.model}`} className="op-catalog-row">
                <span className="op-grow">
                  <span className="op-strong">{r.name}</span>
                  <span className="op-muted op-small" style={{ display: 'block' }}>
                    {r.providerName}
                  </span>
                </span>
                <Pill tone={w.tone}>{w.text}</Pill>
              </li>
            );
          })}
        </ul>
      )}
      {unread.map((p) => (
        <p key={p.id} className="op-small op-tone-warn">
          {p.name}: couldn't check, {p.error}.
        </p>
      ))}
      {perProject.length > 0 && <p className="op-small op-muted">The lists for {perProject.join(', ')} can differ per project.</p>}
      <div className="op-between">
        <span className="op-muted op-small">Read {at(read.readAt)}</span>
        {m && (
        <span className="op-inline">
          {onRefresh && (
            <button type="button" className="op-link" disabled={refreshing} onClick={onRefresh}>
              {refreshing ? 'Checking…' : 'Check again'}
            </button>
          )}
          <button type="button" className="op-link" onClick={() => ask(`Which models are available on ${m.name}?`, { draft: true, machineId: m.id })}>
            Ask about {m.name}
          </button>
        </span>
        )}
      </div>
    </Card>
  );
}

export function Machines({ go, selected }: { go: Go; selected: string | null }) {
  const rpc = useGov();
  // A pick shows at once, in place: the page doesn't wait for Cloudroom's navigation to come back.
  const [picked, setPicked] = useState<string | null>(selected);
  useEffect(() => setPicked(selected), [selected]);
  const pick = (id: string) => {
    setPicked(id);
    go(`machines/${encodeURIComponent(id)}`);
  };
  const read = useMachines();
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = async () => {
    setRefreshing(true);
    setError(null);
    try {
      await rpc.call('machines.catalog', { refresh: true });
      read.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  };
  return (
    <main className="op-main" data-testid="optimus-machines">
      <div className="op-stack" style={{ maxWidth: 720 }}>
        <h1 className="op-h1-sm">Machines</h1>
        <p className="op-lead">Find capacity that can take work now, see why something can't, and how to fix it. From Cloudroom's own lists; looking here changes nothing, and Optimus installs and signs in nothing.</p>
      </div>
      <ErrorNote error={error ?? (read.error && read.data && read.cachedAt === null ? `Last refresh failed: ${read.error}` : null)} />
      {read.data ? (
        <>
          <FindCapacity machines={read.data.machines} />
          <StatusTable machines={read.data.machines} onSelect={pick} />
          <MachineGroups read={read.data} selected={picked} onSelect={pick} onRefresh={() => void refresh()} refreshing={refreshing} />
        </>
      ) : read.error ? (
        <ErrorNote error={`Couldn't load: ${read.error}`} />
      ) : (
        <Loading lines={5} />
      )}
    </main>
  );
}

const HARNESSES = ['All', 'Claude', 'Codex', 'Hermes', 'Pi', 'Others'] as const;
type Harness = (typeof HARNESSES)[number];
const AVAILABILITY = [
  ['all', 'All'],
  ['available', 'Available'],
  ['attention', 'Needs attention'],
] as const;
type Availability = (typeof AVAILABILITY)[number][0];

/** Which harness filter a provider falls under. */
export function harnessOf(id: string): Exclude<Harness, 'All'> {
  const l = id.toLowerCase();
  return l.includes('claude') ? 'Claude' : l.includes('codex') ? 'Codex' : l.includes('hermes') ? 'Hermes' : /^(acp-)?pi$/.test(l) ? 'Pi' : 'Others';
}

/** "it isn't installed on this machine" as "it isn't installed there", for a question. */
const there = (words: string | null) => (words ?? "its model list couldn't be read").replace(/ on this machine$/, ' there');

function askFor(m: MachineCatalog, p: MachineProvider): string {
  if (p.fix === 'setup') return `How do I set up ${p.name} on ${m.name}? Its model list says ${there(p.error)}.`;
  if (p.fix === 'sign-in') return `How do I sign in to ${p.name} on ${m.name}? Its model list says ${there(p.error)}.`;
  return `Why can't Optimus read ${p.name}'s models on ${m.name}? It says ${there(p.error)}.`;
}

/** One failed harness, once: what is wrong, and what the person can do on that machine. */
function Attention({ m, p, onRefresh, refreshing }: { m: MachineCatalog; p: MachineProvider; onRefresh?: () => void; refreshing: boolean }) {
  const ask = useAsk();
  const [guide, setGuide] = useState(false);
  const how = p.fix === 'setup' ? `How to set up ${p.name} on ${m.name}` : p.fix === 'sign-in' ? `How to sign in to ${p.name} on ${m.name}` : null;
  return (
    <li className="op-attention">
      <div className="op-small op-tone-warn">
        <span className="op-strong">{p.name}</span>: {p.error}
      </div>
      <div className="op-inline">
        {how && (
          <button type="button" className="op-link" aria-expanded={guide} onClick={() => setGuide(!guide)}>
            {how}
          </button>
        )}
        {onRefresh && (
          <button type="button" className="op-link" disabled={refreshing} onClick={onRefresh} aria-label={`Check again for ${p.name} on ${m.name}`}>
            {refreshing ? 'Checking…' : 'Check again'}
          </button>
        )}
        <button type="button" className="op-link" onClick={() => ask(askFor(m, p), { draft: true, machineId: m.id })} aria-label={`Ask about ${p.name} on ${m.name}`}>
          Ask
        </button>
      </div>
      {(guide || !how) && (
        <div className="op-small op-stack">
          <p>{fixWords(m, p)}</p>
          {how && (
            <p>
              <button type="button" className="op-link" onClick={() => openCloudroomPage(CLOUDROOM_AGENTS_SETTINGS)}>
                Open Cloudroom's Agents settings
              </button>
            </p>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * The Machines page: one machine at a time, its models grouped by harness, with harness and
 * availability filters and a search that combine and clear. A harness whose list failed shows
 * once, in "needs attention", never as a "couldn't check" on each of its models. Nothing here
 * changes anything: set up and sign in are guidance, Check again is a read.
 */
export function MachineGroups({
  read,
  selected,
  onSelect,
  onRefresh,
  refreshing = false,
}: {
  read: MachinesRead;
  selected: string | null;
  onSelect: (id: string) => void;
  onRefresh?: () => void;
  refreshing?: boolean;
}) {
  const ask = useAsk();
  const [harness, setHarness] = useState<Harness>('All');
  const [availability, setAvailability] = useState<Availability>('all');
  const [query, setQuery] = useState('');
  const { machines } = read;
  if (!machines.length)
    return (
      <Card className="op-stack" label="op-models-h">
        <h2 id="op-models-h" className="op-h2">
          Model availability
        </h2>
        <p className="op-empty">Cloudroom reports no machines yet.</p>
      </Card>
    );
  const m = machines.find((x) => x.id === selected) ?? machines.find((x) => x.online) ?? machines[0]!;
  const q = query.trim().toLowerCase();
  const inHarness = (p: MachineProvider) => harness === 'All' || harnessOf(p.id) === harness;
  const providers = [...m.providers].sort((a, b) => a.name.localeCompare(b.name));
  const groups =
    availability === 'attention'
      ? []
      : providers
          .filter((p) => !needsAttention(p) && inHarness(p))
          .map((p) => ({
            p,
            models: p.models.filter((x) => !q || `${x.displayName ?? ''} ${x.model} ${p.name}`.toLowerCase().includes(q)),
          }))
          .filter((g) => g.models.length);
  const attention = availability === 'available' ? [] : providers.flatMap((p) => needsAttention(p) ?? []).filter((p) => inHarness(p) && (!q || p.name.toLowerCase().includes(q)));
  const perProject = providers.filter((p) => p.scope === 'workspace' && !p.error).map((p) => p.name);
  const filtered = harness !== 'All' || availability !== 'all' || q !== '';
  return (
    <Card className="op-stack op-catalog" label="op-models-h">
      <h2 id="op-models-h" className="op-h2">
        Model availability
      </h2>
      <div className="op-machines" role="group" aria-label="Choose a machine">
        {machines.map((x) => (
          <button key={x.id} type="button" aria-pressed={x.id === m.id} onClick={() => onSelect(x.id)}>
            {x.name}
            {!x.online && <span className="op-sr-only"> (offline)</span>}
          </button>
        ))}
      </div>
      {m.reason ? (
        <p className="op-note">{m.reason}. Its models can't be checked until it is back.</p>
      ) : (
        <>
          <div className="op-filters">
            <fieldset className="op-filter">
              <legend className="op-label">Harness</legend>
              {HARNESSES.map((h) => (
                <label key={h} className="op-chip-radio">
                  <input type="radio" name="op-harness" checked={harness === h} onChange={() => setHarness(h)} />
                  {h}
                </label>
              ))}
            </fieldset>
            <fieldset className="op-filter">
              <legend className="op-label">Availability</legend>
              {AVAILABILITY.map(([v, label]) => (
                <label key={v} className="op-chip-radio">
                  <input type="radio" name="op-availability" checked={availability === v} onChange={() => setAvailability(v)} />
                  {label}
                </label>
              ))}
            </fieldset>
            <div className="op-inline op-filter-search">
              <label className="op-sr-only" htmlFor="op-machine-search">
                Search models
              </label>
              <input id="op-machine-search" className="op-input" type="search" placeholder="Search models" value={query} onChange={(e) => setQuery(e.target.value)} />
              <button
                type="button"
                className="op-btn op-btn-sm"
                onClick={() => {
                  setHarness('All');
                  setAvailability('all');
                  setQuery('');
                }}
              >
                Clear filters
              </button>
            </div>
          </div>
          {attention.length > 0 && (
            <div className="op-stack">
              <h3 className="op-h3">Needs attention</h3>
              <ul className="op-attention-list" aria-label={`Harnesses that need attention on ${m.name}`}>
                {attention.map((p) => (
                  <Attention key={p.id} m={m} p={p} onRefresh={onRefresh} refreshing={refreshing} />
                ))}
              </ul>
            </div>
          )}
          {groups.map(({ p, models }) => (
            <details key={p.id} className="op-harness" open>
              <summary className="op-h3">
                {p.name} <span className="op-small op-muted">({models.length})</span>
              </summary>
              <ul className="op-catalog-list" aria-label={`${p.name} on ${m.name}`}>
                {models.map((x) => (
                  <li key={x.model} className="op-catalog-row">
                    <span className="op-grow">
                      <span className="op-strong">{x.displayName ?? modelLabel(x.model)}</span>
                      <span className="op-muted op-small" style={{ display: 'block' }}>
                        {x.model}
                      </span>
                    </span>
                    {x.selectedOnly && <Pill tone="quiet">Only for threads already using it</Pill>}
                  </li>
                ))}
              </ul>
            </details>
          ))}
          {!groups.length && !attention.length && <p className="op-empty">{filtered ? 'No models match these filters.' : `${m.name} lists no models yet.`}</p>}
          {perProject.length > 0 && <p className="op-small op-muted">The lists for {perProject.join(', ')} can differ per project.</p>}
        </>
      )}
      <div className="op-between">
        <span className="op-muted op-small">Read {at(read.readAt)}</span>
        <span className="op-inline">
          {onRefresh && (
            <button type="button" className="op-link" disabled={refreshing} onClick={onRefresh}>
              {refreshing ? 'Checking…' : 'Check again'}
            </button>
          )}
          <button type="button" className="op-link" onClick={() => ask(`Which models are available on ${m.name}?`, { draft: true, machineId: m.id })}>
            Ask about {m.name}
          </button>
        </span>
      </div>
    </Card>
  );
}

const MODES = ['accept-edits', 'auto', 'full'] as const;
const NEEDS = [
  ['', 'Nothing special'],
  ['vision', 'Reads images'],
  ['long_context', 'Long context'],
] as const;

interface CapacityRow {
  provider: string;
  name: string;
  ok: boolean;
  model: string | null;
  why: string;
}

/** Which harnesses on one machine can take a task now, in a permission mode, with needs. Read only. */
function FindCapacity({ machines }: { machines: MachineCatalog[] }) {
  const rpc = useGov();
  const first = machines.find((m) => m.online) ?? machines[0];
  const [hostId, setHostId] = useState(first?.id ?? '');
  const [mode, setMode] = useState<(typeof MODES)[number]>('accept-edits');
  const [need, setNeed] = useState('');
  const key = `${hostId}|${mode}|${need}`;
  const read = useLive(
    async () => (hostId ? { key, ...((await rpc.call('machines.findCapacity', { hostId, mode, needs: need ? [need as 'vision' | 'long_context'] : [] })) as { machine: { name: string } | null; harnesses: CapacityRow[] }) } : null),
    [rpc, key],
    60_000,
  );
  // Only the answer to what is asked now: never the last machine's or mode's while the new one loads.
  const fit = { ...read, data: read.data?.key === key ? read.data : null };
  const name = machines.find((m) => m.id === hostId)?.name ?? 'this machine';
  if (!machines.length) return null;
  return (
    <section className="op-card op-stack" aria-labelledby="op-find-h">
      <h2 id="op-find-h" className="op-h2">
        Find capacity for a task
      </h2>
      <div className="op-inline" style={{ alignItems: 'flex-end', gap: 16 }}>
        <div className="op-field">
          <label className="op-muted" htmlFor="op-cap-machine">
            Machine
          </label>
          <select id="op-cap-machine" className="op-select" value={hostId} onChange={(e) => setHostId(e.target.value)}>
            {machines.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
                {m.online ? '' : ' (offline)'}
              </option>
            ))}
          </select>
        </div>
        <div className="op-field">
          <label className="op-muted" htmlFor="op-cap-mode">
            Permission mode
          </label>
          <select id="op-cap-mode" className="op-select" value={mode} onChange={(e) => setMode(e.target.value as (typeof MODES)[number])}>
            {MODES.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </div>
        <div className="op-field">
          <label className="op-muted" htmlFor="op-cap-needs">
            Needs
          </label>
          <select id="op-cap-needs" className="op-select" value={need} onChange={(e) => setNeed(e.target.value)}>
            {NEEDS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </div>
      </div>
      {!fit.data ? (
        fit.error ? <ErrorNote error={`Couldn't check: ${fit.error}`} /> : <Loading lines={2} />
      ) : !fit.data.harnesses.length ? (
        <p className="op-muted">No harness is listed on {name}.</p>
      ) : (
        <ul className="op-stack op-fit-list" aria-label={`${name}: who can take it`} aria-live="polite">
          {fit.data.harnesses.map((h) => (
            <li key={h.provider} className="op-fit-row">
              <span className={h.ok ? 'op-tone-ok op-strong' : 'op-tone-warn op-strong'} style={{ minWidth: 120 }}>
                <span aria-hidden="true">{h.ok ? '✓ ' : '✕ '}</span>
                {h.ok ? 'Can take it' : "Can't take it"}
              </span>
              <span className="op-grow">
                <span className="op-strong">{h.name}</span>
                <span className="op-muted"> · {h.why}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="op-small op-muted">Checks Cloudroom's lists and Optimus's room for Normal work. Nothing starts, moves or installs.</p>
    </section>
  );
}

/** One harness on one machine, in a word: what a cell of the status table says. */
function cellWords(m: MachineCatalog, p: MachineProvider | undefined): { text: string; tone: string } {
  if (!m.online) return { text: '– Offline', tone: '' };
  if (m.reason) return { text: '? Unknown', tone: '' };
  if (!p) return { text: '– Not set up', tone: '' };
  const bad = needsAttention(p);
  if (!bad) return { text: '✓ Ready', tone: 'op-tone-ok' };
  if (bad.fix === 'setup') return { text: "✕ Can't run", tone: 'op-tone-bad' };
  if (bad.fix === 'sign-in') return { text: '! Sign in', tone: 'op-tone-warn' };
  return { text: '? Unknown', tone: '' };
}

/** Every machine against every harness, to see at a glance what needs fixing; a cell opens that machine's diagnosis. */
function StatusTable({ machines, onSelect }: { machines: MachineCatalog[]; onSelect: (id: string) => void }) {
  const harnesses = [...new Map(machines.flatMap((m) => m.providers.map((p) => [p.id, p.name] as const))).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  if (!machines.length || !harnesses.length) return null;
  return (
    <section className="op-card op-stack" aria-labelledby="op-status-h">
      <h2 id="op-status-h" className="op-h2">
        Harnesses and machines
      </h2>
      <div className="op-table-scroll" tabIndex={0} role="region" aria-label="Harnesses and machines, scrolls sideways">
        <table className="op-status-table" aria-labelledby="op-status-h">
          <thead>
            <tr>
              <th scope="col">Machine</th>
              {harnesses.map(([id, name]) => (
                <th key={id} scope="col">
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {machines.map((m) => (
              <tr key={m.id}>
                <th scope="row">{m.name}</th>
                {harnesses.map(([id, name]) => {
                  const c = cellWords(m, m.providers.find((p) => p.id === id));
                  return (
                    <td key={id}>
                      <button type="button" className={`op-cell ${c.tone}`} aria-label={`${m.name}, ${name}: ${c.text.replace(/^\S+ /, '')}`} onClick={() => onSelect(m.id)}>
                        {c.text}
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="op-small op-muted">Pick a cell to see why, and how to fix it, on that machine.</p>
    </section>
  );
}
