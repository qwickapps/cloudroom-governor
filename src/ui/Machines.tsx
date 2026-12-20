import { useState } from 'react';
import { laneOnMachine, type MachineCatalog } from '../core/machines.js';
import { modelLabel } from '../core/labels.js';
import { at } from './format.js';
import { useAsk } from './OptimusAsk.js';
import { Card, ErrorNote, Loading, Pill, useGov, useLive, type Go } from './shared.js';

export interface MachinesRead {
  readAt: number;
  machines: MachineCatalog[];
}

/** Cloudroom's machines and what each can run, read through Optimus (cached for a minute). */
export function useMachines() {
  const rpc = useGov();
  return useLive(async () => (await rpc.call('machines.catalog', {})) as MachinesRead, [rpc], 60_000);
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
        <p className="op-lead">Which models each of your machines can run, from Cloudroom's own lists. Looking here changes nothing.</p>
      </div>
      <ErrorNote error={error ?? (read.error && read.data ? `Last refresh failed: ${read.error}` : null)} />
      {read.data ? (
        <ModelAvailability read={read.data} selected={selected} onSelect={(id) => go(`machines/${encodeURIComponent(id)}`)} onRefresh={() => void refresh()} refreshing={refreshing} />
      ) : read.error ? (
        <ErrorNote error={`Couldn't load: ${read.error}`} />
      ) : (
        <Loading lines={5} />
      )}
    </main>
  );
}
