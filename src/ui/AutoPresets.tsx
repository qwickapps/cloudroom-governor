import { useState } from 'react';
import { SIGNAL_KINDS, type ModelStats } from '../core/auto.js';
import { Card, ErrorNote, Loading, Pill, useGov, useLive } from './shared.js';

interface AutoLaneView {
  lane: { provider: string; model: string | null };
  usable: boolean;
  why: string | null;
  origin: 'override' | 'base' | 'successor' | 'peer';
  note: string;
  rank: string;
  stats: ModelStats;
}
interface PresetView {
  id: string;
  name: string;
  mode: 'auto' | 'manual';
  order: string;
  exclude: string;
  lanes: AutoLaneView[];
}
interface AutoView {
  presets: PresetView[];
  reads: { provider: string; host: string; at: number; status: 'ok' | 'empty' | 'failed'; models: number }[];
  thresholds: { minEvidence: number; margin: number; halfLifeDays: number };
}
interface PreviewLine {
  label: string;
  before: string;
  after: string;
}

const ORIGIN: Record<AutoLaneView['origin'], string> = { override: 'Your override', base: 'On your list', successor: 'Replaces a retired model', peer: 'Newer peer' };
const READ: Record<'ok' | 'empty' | 'failed', string> = { ok: 'read', empty: 'came back empty', failed: 'could not be read' };
const mins = (ms: number) => (ms < 90_000 ? 'just now' : `${Math.round(ms / 60_000)} min ago`);
const k = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/** What Optimus knows of how a model has done here, in plain words: counts, never a verdict from completion alone. */
export function statsWords(s: ModelStats, minEvidence: number): string[] {
  const sig = s.signals;
  const lines = [
    `${s.completed} turns finished (shown, never scored) · ${s.failedModel} model-fault failures · not scored: ${s.excludedPolicy} policy refusals, ${s.excludedOther} cancellations, outages, quota and other`,
    `Quality signals: feedback ${sig.feedbackUp} up / ${sig.feedbackDown} down · tests ${sig.testsPass} passed / ${sig.testsFail} failed · review ${sig.reviewOk} approved / ${sig.reviewChanges} changes asked`,
    s.score === null
      ? `Not enough signals yet (${s.evidence.toFixed(1)} of ${minEvidence} needed): the configured order is kept`
      : `Score ${Math.round(s.score * 100)}% from ${s.evidence.toFixed(1)} recent signals`,
    s.advertisedContext
      ? s.maxContext
        ? `Deepest successful turn seen: ${k(s.maxContext)} of ${k(s.advertisedContext)} advertised tokens (${Math.round((s.depthShare ?? 0) * 100)}%)`
        : `Context advertised: ${k(s.advertisedContext)} tokens; no turn depth seen yet`
      : 'Context size: unknown (the catalog does not say)',
    'Tool use and maximum output: unknown (the catalog does not report them)',
  ];
  return lines;
}

/**
 * Auto presets: lanes kept up to date from each machine's catalog, ranked by what has actually happened here. Every
 * edit is previewed and can be undone from History. Optimus never adds an account, paid source or permission.
 */
export function AutoPresets() {
  const rpc = useGov();
  const view = useLive(async () => (await rpc.call('auto.view', null)) as AutoView, [rpc], 30_000);
  const [draft, setDraft] = useState<{ id: string; mode: 'auto' | 'manual'; order: string; exclude: string } | null>(null);
  const [preview, setPreview] = useState<PreviewLine[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [fb, setFb] = useState({ thread: '', kind: SIGNAL_KINDS[0] as string });
  const data = view.data;

  const ops = (d: NonNullable<typeof draft>) => [{ kind: 'preset', input: { id: d.id, mode: d.mode, auto_order: d.order, auto_exclude: d.exclude } }];
  const showPreview = async () => {
    if (!draft) return;
    const r = (await rpc.call('changes.preview', { ops: ops(draft) as never })) as { lines?: PreviewLine[]; error?: string };
    setPreview(r.lines ?? []);
    setNote(r.error ?? (r.lines?.length ? null : 'Nothing would change.'));
  };
  const apply = async () => {
    if (!draft) return;
    const r = (await rpc.call('presets.upsert', { id: draft.id, mode: draft.mode, auto_order: draft.order, auto_exclude: draft.exclude })) as { ok: boolean; error: string | null };
    setNote(r.ok ? 'Saved. Undo it from History.' : r.error);
    if (r.ok) {
      setDraft(null);
      setPreview(null);
      view.reload();
    }
  };
  const record = async () => {
    const r = (await rpc.call('outcomes.record', { threadId: fb.thread.trim(), kind: fb.kind as never })) as { ok: boolean; error: string | null };
    setNote(r.ok ? 'Recorded: one count for the model that thread ran on. No text is kept.' : r.error);
    if (r.ok) view.reload();
  };

  return (
    <Card className="op-stack" label="op-auto-h">
      <div className="op-stack" style={{ gap: 6 }}>
        <h2 id="op-auto-h" className="op-h2">
          Auto presets
        </h2>
        <p className="op-small">
          An auto preset keeps your list as written and keeps it up to date from each machine's catalog: a model that left a successful read is replaced by its newest same-family model, and newer ones join after it.
          A catalog that failed or came back empty retires nothing. It only uses the accounts and sources the preset already names, so it never widens a project, account, privacy, paid or budget permission.
          Peers are ordered by what happened here: quality signals only (your feedback, verified tests and review). Finished turns, policy refusals, cancellations, outages and quota are shown but never scored.
          Signals fade with a {data?.thresholds.halfLifeDays ?? 14}-day half-life, so a demoted model recovers. Only counts are stored: no prompts, titles or secrets.
        </p>
      </div>
      <ErrorNote error={view.error} />
      {!data && <Loading lines={4} />}
      {data && (
        <p className="op-small" aria-label="Catalog reads">
          Catalog reads:{' '}
          {data.reads.length === 0
            ? 'none recorded yet'
            : data.reads.map((r) => `${r.provider}${r.host ? ` on ${r.host}` : ''} ${READ[r.status]}${r.status === 'ok' ? ` (${r.models} models)` : ''} ${mins(Date.now() - r.at)}`).join(' · ')}
        </p>
      )}
      {data?.presets.map((p) => (
        <section key={p.id} className="op-stack" style={{ gap: 6 }} aria-label={`Auto view of ${p.name}`} data-testid={`auto-${p.id}`}>
          <div className="op-h3">
            {p.name} <Pill tone={p.mode === 'auto' ? 'ok' : 'quiet'}>{p.mode === 'auto' ? 'Auto' : 'Manual'}</Pill>
            <button type="button" className="op-btn op-btn-sm" style={{ marginInlineStart: 8 }} onClick={() => { setDraft({ id: p.id, mode: p.mode, order: p.order, exclude: p.exclude }); setPreview(null); setNote(null); }}>
              Edit {p.name}
            </button>
          </div>
          <ol className="op-small" style={{ margin: 0, paddingInlineStart: 20 }}>
            {p.lanes.map((l) => (
              <li key={`${l.lane.provider}:${l.lane.model}`} style={{ marginBottom: 6 }}>
                <strong>{l.lane.provider}{l.lane.model ? ` · ${l.lane.model}` : ''}</strong> <Pill tone={l.usable ? 'ok' : 'warn'}>{l.usable ? 'Can use' : "Can't use here"}</Pill>{' '}
                <Pill tone="quiet">{ORIGIN[l.origin]}</Pill>
                {!l.usable && l.why ? <span> · {l.why}</span> : null}
                {p.mode === 'auto' && l.note ? <div className="op-muted">Why it is here: {l.note}</div> : null}
                {l.rank ? <div className="op-muted">Why it sits here: {l.rank}</div> : null}
                <ul style={{ margin: '2px 0 0', paddingInlineStart: 18 }}>
                  {statsWords(l.stats, data.thresholds.minEvidence).map((line) => (
                    <li key={line} className="op-muted">{line}</li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>
        </section>
      ))}
      {draft && (
        <form className="op-stack" style={{ gap: 8 }} aria-label={`Edit ${draft.id}`} onSubmit={(e) => e.preventDefault()}>
          <label className="op-field">
            <span>Mode of {draft.id}</span>
            <select className="op-select" value={draft.mode} onChange={(e) => setDraft({ ...draft, mode: e.target.value as 'auto' | 'manual' })}>
              <option value="auto">Auto: keep it up to date from the catalogs</option>
              <option value="manual">Manual: use the list exactly as written</option>
            </select>
          </label>
          <label className="op-field">
            <span>Ordered overrides (tried first, in this order, as provider:model, comma-separated)</span>
            <input className="op-input" value={draft.order} onChange={(e) => setDraft({ ...draft, order: e.target.value })} />
          </label>
          <label className="op-field">
            <span>Never use (provider:model, comma-separated)</span>
            <input className="op-input" value={draft.exclude} onChange={(e) => setDraft({ ...draft, exclude: e.target.value })} />
          </label>
          <div className="op-row">
            <button type="button" className="op-btn" onClick={() => void showPreview()}>Preview the change</button>
            <button type="button" className="op-btn op-btn-primary" disabled={!preview?.length} onClick={() => void apply()}>Apply</button>
            <button type="button" className="op-btn" onClick={() => { setDraft(null); setPreview(null); }}>Cancel</button>
          </div>
          {preview && preview.length > 0 && (
            <ul className="op-small" aria-label="What would change">
              {preview.map((l) => (
                <li key={l.label}>{l.label}: {l.before} → {l.after}</li>
              ))}
            </ul>
          )}
        </form>
      )}
      <form className="op-row" style={{ flexWrap: 'wrap', gap: 8 }} aria-label="Record feedback or a verified result" onSubmit={(e) => e.preventDefault()}>
        <label className="op-field">
          <span>Thread id the result is about</span>
          <input className="op-input" value={fb.thread} onChange={(e) => setFb({ ...fb, thread: e.target.value })} />
        </label>
        <label className="op-field">
          <span>What happened</span>
          <select className="op-select" value={fb.kind} onChange={(e) => setFb({ ...fb, kind: e.target.value })}>
            {SIGNAL_KINDS.map((s) => (
              <option key={s} value={s}>{s.replace('-', ' ')}</option>
            ))}
          </select>
        </label>
        <button type="button" className="op-btn" disabled={!fb.thread.trim()} onClick={() => void record()}>Record</button>
      </form>
      {note && <p className="op-small" role="status">{note}</p>}
    </Card>
  );
}
