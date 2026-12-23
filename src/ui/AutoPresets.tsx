import { useState } from 'react';
import { SIGNAL_KINDS, type ModelStats } from '../core/auto.js';
import { GRADES, GRADE_NAMES, type Grade, type GradeView } from '../core/grades.js';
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
    `Quality signals (from ${s.reportingThreads} threads): feedback ${sig.feedbackUp} up / ${sig.feedbackDown} down · tests ${sig.testsPass} passed / ${sig.testsFail} failed · review ${sig.reviewOk} approved / ${sig.reviewChanges} changes asked`,
    s.score === null
      ? `Not enough signals yet (${s.recentSignals} of ${minEvidence} needed, from at least 3 different threads): the configured order is kept`
      : `Score ${Math.round(s.score * 100)}% from ${s.evidence.toFixed(1)} recent signals`,
    s.maxStreak > 0
      ? `Longest run of completed turns on one thread: at least ${s.maxStreak} (a model change or any failed turn ends a run; turns before Optimus first saw a thread are unknown)`
      : 'Longest run of completed turns on one thread: none seen yet',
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


const CONTEXTS: [string, number][] = [['Any context', 0], ['32k or more', 32_000], ['128k or more', 128_000], ['1M or more', 1_000_000]];

/**
 * Every model the catalogs list, graded with the basis for the grade, and an honest "ungraded" when the evidence is not enough.
 * Grading is discovery: a model is routed to only when a preset (or one of your overrides) names it.
 */
export function CatalogGrades() {
  const rpc = useGov();
  const [f, setF] = useState({ grade: '', provider: '', query: '', minContext: 0, sort: 'grade', offset: 0 });
  const [note, setNote] = useState<string | null>(null);
  const view = useLive(
    async () =>
      (await rpc.call('catalog.grades', { grade: (f.grade || null) as never, provider: f.provider || null, query: f.query || null, minContext: f.minContext || null, sort: f.sort as never, offset: f.offset, limit: 25 })) as GradeView,
    [rpc, f.grade, f.provider, f.query, f.minContext, f.sort, f.offset],
    60_000,
  );
  const set = (k: string, v: string | number) => setF({ ...f, [k]: v, offset: 0 });
  const correct = async (provider: string, model: string, grade: string) => {
    const r = (await rpc.call('grades.set', { provider, model, grade: (grade || null) as never })) as { ok: boolean; error: string | null };
    setNote(r.ok ? `Saved the grade of ${model}. Undo it from History.` : r.error);
    if (r.ok) view.reload();
  };
  const d = view.data;
  const providers = [...new Set((d?.rows ?? []).map((r) => r.provider))];
  return (
    <Card className="op-stack" label="op-grades-h">
      <div className="op-stack" style={{ gap: 6 }}>
        <h2 id="op-grades-h" className="op-h2">
          Models by grade
        </h2>
        <p className="op-small">
          Each model in the catalogs is graded from what is known: a model of the same family as one your four grade presets list takes its grade, otherwise an advertised size sets it (never above Smart: size alone does not make a model Super Smart),
          and a small context window caps it. With no such evidence a model is <strong>ungraded</strong>, and says what was missing. Grading only discovers models: one is routed to only when a preset or one of your overrides names it.
          You can correct any grade; that can be undone from History.
        </p>
      </div>
      <ErrorNote error={view.error} />
      {d && (
        <p className="op-small" aria-label="Grade counts">
          {d.counts['super-smart'] + d.counts.smart + d.counts.average + d.counts.lightweight + d.counts.ungraded} models: {GRADES.map((g) => `${d.counts[g]} ${GRADE_NAMES[g]}`).join(' · ')} · {d.counts.ungraded} ungraded
        </p>
      )}
      <form className="op-row" style={{ flexWrap: 'wrap', gap: 8 }} aria-label="Filter models" onSubmit={(e) => e.preventDefault()}>
        <label className="op-field"><span>Grade</span>
          <select className="op-select" value={f.grade} onChange={(e) => set('grade', e.target.value)}>
            <option value="">Every grade</option>
            {GRADES.map((g) => <option key={g} value={g}>{GRADE_NAMES[g]}</option>)}
            <option value="ungraded">Ungraded</option>
          </select>
        </label>
        <label className="op-field"><span>Context</span>
          <select className="op-select" value={f.minContext} onChange={(e) => set('minContext', Number(e.target.value))}>
            {CONTEXTS.map(([label, n]) => <option key={n} value={n}>{label}</option>)}
          </select>
        </label>
        <label className="op-field"><span>Sort by</span>
          <select className="op-select" value={f.sort} onChange={(e) => set('sort', e.target.value)}>
            <option value="grade">Grade</option>
            <option value="context">Context size</option>
            <option value="name">Name</option>
          </select>
        </label>
        <label className="op-field"><span>Search</span>
          <input className="op-input" value={f.query} onChange={(e) => set('query', e.target.value)} />
        </label>
        {providers.length > 1 && (
          <label className="op-field"><span>Harness</span>
            <select className="op-select" value={f.provider} onChange={(e) => set('provider', e.target.value)}>
              <option value="">All</option>
              {providers.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </label>
        )}
      </form>
      {!d && <Loading lines={4} />}
      <ul className="op-small" style={{ margin: 0, paddingInlineStart: 18 }} aria-label="Graded models">
        {d?.rows.map((r) => (
          <li key={`${r.provider}:${r.model}`} style={{ marginBottom: 6 }}>
            <strong>{r.model}</strong> <span className="op-muted">on {r.provider}</span>{' '}
            <Pill tone={r.grade ? 'ok' : 'quiet'}>{r.grade ? GRADE_NAMES[r.grade] : 'Ungraded'}</Pill>{' '}
            <Pill tone="quiet">{r.routedBy.length ? `Used by ${r.routedBy.join(', ')}` : 'Discovered only: never routed to'}</Pill>
            <div className="op-muted">Context {r.context ? `${Math.round(r.context / 1000)}k` : 'unknown'}{r.parameters ? ` · size ${r.parameters}` : ''}{r.vision ? ' · images' : ''}</div>
            <div className="op-muted">Basis: {r.basis.join('; ')}</div>
            <label className="op-field" style={{ display: 'inline-flex', gap: 6 }}>
              <span>Correct the grade of {r.model}</span>
              <select className="op-select" value={r.source === 'operator' ? r.grade ?? '' : ''} onChange={(e) => void correct(r.provider, r.model, e.target.value)}>
                <option value="">{r.source === 'operator' ? 'Back to the catalog\'s evidence' : 'As worked out'}</option>
                {(GRADES as readonly Grade[]).map((g) => <option key={g} value={g}>{GRADE_NAMES[g]}</option>)}
              </select>
            </label>
          </li>
        ))}
      </ul>
      {d && (
        <div className="op-row">
          <span className="op-small">{d.total === 0 ? 'No model matches.' : `${f.offset + 1} to ${Math.min(d.total, f.offset + d.rows.length)} of ${d.total}`}</span>
          <button type="button" className="op-btn op-btn-sm" disabled={f.offset === 0} onClick={() => setF({ ...f, offset: Math.max(0, f.offset - 25) })}>Previous</button>
          <button type="button" className="op-btn op-btn-sm" disabled={f.offset + 25 >= d.total} onClick={() => setF({ ...f, offset: f.offset + 25 })}>Next</button>
        </div>
      )}
      {note && <p className="op-small" role="status">{note}</p>}
    </Card>
  );
}
