import { markUseful } from './star.js';
import { useState } from 'react';
import type { ChangeLine, ChangeRecord, Forecast } from '../core/changes.js';
import { shortTitle } from '../core/labels.js';
import { accountWords, type MachineRef } from '../core/machines.js';
import { usedPct, when } from './format.js';
import { ErrorNote, Pill, useGov, useMachineRefs } from './shared.js';

/** An account pool's key in plain words: claude-code is "Claude Code", codex@<host id> is "Codex on Studio Mac", claude-code:me@x.com is "Claude Code (me@x.com)". */
export function poolName(key: string, machines: readonly MachineRef[] = []): string {
  return accountWords(key, machines);
}

export function whoText(c: Pick<ChangeRecord, 'who' | 'source' | 'status' | 'decidedAt'>): string {
  if (c.who === 'agent') return c.status === 'applied' || c.status === 'undone' ? 'Proposed by an agent, applied by you' : 'Proposed by an agent in a thread';
  if (c.who === 'optimus') return 'Optimus, by itself';
  if (c.source === 'Ask') return 'You, from Ask';
  if (c.source === 'undo') return 'You, with Undo';
  if (c.source === 'the CLI') return 'You, from the terminal';
  return 'You, from the page';
}

export function ChangeLines({ lines }: { lines: ChangeLine[] }) {
  return (
    <>
      {lines.map((l, i) => (
        <div key={i} className="op-change-line">
          <span>{l.label}</span>
          <span className="op-was">{l.before}</span>
          <span aria-hidden="true">→</span>
          <span className="op-now">{l.after}</span>
        </div>
      ))}
    </>
  );
}

export function ForecastView({ forecast }: { forecast: Forecast }) {
  const moved = forecast.pools.filter((p) => p.before !== p.after || p.slackBefore !== p.slackAfter);
  const name = (t: { title: string | null }) => shortTitle(t.title) ?? 'untitled thread';
  const machines = useMachineRefs() ?? [];
  return (
    <div className="op-stack">
      <div className="op-metrics">
        {moved.length === 0 && forecast.starts.length === 0 && forecast.held.length === 0 && forecast.stops.length === 0 && (
          <div className="op-metric">
            <span className="op-muted">Right now</span>
            <span className="op-small">No thread would start, wait or stop differently. It changes what happens from the next start on.</span>
          </div>
        )}
        {moved.map((p) => (
          <div className="op-metric" key={p.key}>
            <span className="op-muted">{poolName(p.key, machines)} use counted now</span>
            <span className="op-metric-v">
              <span className="op-was">{p.before === null ? '–' : usedPct(p.before)}</span>
              <span aria-hidden="true">→</span>
              <span>{p.after === null ? '–' : usedPct(p.after)}</span>
            </span>
          </div>
        ))}
        {forecast.starts.length > 0 && (
          <div className="op-metric">
            <span className="op-muted">Would start now</span>
            <span className="op-small op-tone-ok">{forecast.starts.map(name).join(', ')}</span>
          </div>
        )}
        {forecast.held.length > 0 && (
          <div className="op-metric">
            <span className="op-muted">Would wait instead</span>
            <span className="op-small op-tone-warn">{forecast.held.map(name).join(', ')}</span>
          </div>
        )}
        {forecast.stops.length > 0 && (
          <div className="op-metric">
            <span className="op-muted">Would be stopped</span>
            <span className="op-small op-tone-bad">{forecast.stops.map(name).join(', ')}</span>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * A change: what it sets, what the governor forecasts it would do, and the buttons for its state.
 * A proposal offers Apply and Discard (and Adjust, where the page can take it back to Ask);
 * an applied change offers Undo.
 */
export type Readback = { threadId: string; title: string; priority: string | null; preset: string | null };

export function ChangeCard({ change, onDone, onAdjust, compact = false, readback }: { change: ChangeRecord; onDone?: (c: ChangeRecord | null) => void; onAdjust?: () => void; compact?: boolean; readback?: Readback[] }) {
  const rpc = useGov();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // What Apply saved for each thread, read back from the record.
  const [saved, setSaved] = useState<Readback[]>(readback ?? []);
  const act = async (what: 'apply' | 'discard' | 'undo') => {
    setBusy(what);
    setError(null);
    setSaved([]);
    try {
      const r = (await rpc.call(what === 'apply' ? 'changes.apply' : what === 'discard' ? 'changes.discard' : 'changes.undo', { id: change.id })) as {
        ok: boolean;
        error: string | null;
        change: ChangeRecord | null;
        readback?: { threadId: string; title: string; priority: string | null; preset: string | null }[];
      };
      if (!r.ok) setError(r.error);
      else {
        setSaved(r.readback ?? []);
        if (what === 'apply') markUseful(); // something the person approved worked: the one-time star offer
        onDone?.(r.change);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };
  const n = change.lines.length;
  return (
    <div className="op-stack">
      {saved.length > 0 && (
        <p className="op-note" role="status" data-testid="change-readback">
          Saved: {saved.map((x) => `${shortTitle(x.title) ?? 'the thread'} is ${x.priority ?? 'without a'} priority, ${x.preset ? `preset ${x.preset}` : 'no preset'}`).join('; ')}.
        </p>
      )}
      <div className="op-change">
        <div className="op-change-head">
          <span>
            {change.status === 'proposed' ? 'Proposed change' : change.status === 'applied' ? 'Applied' : change.status === 'undone' ? 'Undone' : 'Discarded'}
            {n > 0 ? ` · ${n} ${n === 1 ? 'setting' : 'settings'}` : ''}
          </span>
          <span>
            {whoText(change)} · {when(change.at)}
          </span>
        </div>
        <div data-redact>
          <ChangeLines lines={change.lines} />
        </div>
      </div>
      {!compact && change.status === 'proposed' && change.forecast && <ForecastView forecast={change.forecast} />}
      {change.note && <p className="op-small">{change.note}</p>}
      <ErrorNote error={error} />
      {change.status === 'proposed' && (
        <div className="op-inline">
          <button type="button" className="op-btn op-btn-primary" disabled={!!busy} onClick={() => void act('apply')}>
            {busy === 'apply' ? 'Applying…' : 'Apply change'}
          </button>
          {onAdjust && (
            <button type="button" className="op-btn" disabled={!!busy} onClick={onAdjust}>
              Adjust
            </button>
          )}
          <button type="button" className="op-btn" disabled={!!busy} onClick={() => void act('discard')}>
            {busy === 'discard' ? 'Discarding…' : 'Discard'}
          </button>
        </div>
      )}
      {change.status === 'applied' && change.canUndo && !compact && (
        <div className="op-inline">
          <Pill tone="ok">Applied</Pill>
          <button type="button" className="op-btn op-btn-sm" disabled={!!busy} onClick={() => void act('undo')}>
            {busy === 'undo' ? 'Undoing…' : 'Undo'}
          </button>
        </div>
      )}
    </div>
  );
}
