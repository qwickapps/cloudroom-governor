import { useState } from 'react';
import type { ChangeOp, ChangeRecord } from '../core/changes.js';
import type { Explanation } from '../core/insight.js';
import { laneLabel, PRIORITY_HELP, PRIORITY_NAMES, shortTitle } from '../core/labels.js';
import type { Preset } from '../core/presets.js';
import type { StatusSnapshot, ThreadRow } from '../core/stats.js';
import type { Priority } from '../core/types.js';
import { at, forWords, inTime } from './format.js';
import { useAsk } from './OptimusAsk.js';
import { Card, ErrorNote, Loading, Pill, useGov, useLive, type Go } from './shared.js';

/** Where a thread runs, in a few words: the model alone ("Claude Opus"), else its harness. */
function whereWords(t: { provider: string | null; model: string | null }): string | null {
  return t.provider ? laneLabel({ provider: t.provider, model: t.model }).split(' (')[0]! : null;
}

/** One plain line on what a thread is doing now. */
export function threadLine(t: ThreadRow, waiting: boolean, snap: StatusSnapshot): string {
  const span = forWords(snap.generatedAt - t.since);
  const where = whereWords(t);
  if (waiting) {
    const account = snap.policies.find((p) => p.policy.id === t.policy_id)?.policy.display_name ?? where;
    return account ? `Waiting ${span} for room on ${account}` : `Waiting ${span} for room`;
  }
  if (t.status === 'preempting') return 'Stopping to make room for more urgent work';
  return where ? `Working on ${where} for ${span}` : `Working for ${span}`;
}

export function Threads({ go, selected }: { go: Go; selected: string | null }) {
  const rpc = useGov();
  const status = useLive(async () => (await rpc.call('status', null)) as StatusSnapshot, [rpc], 10_000);
  const presets = useLive(async () => ((await rpc.call('presets.list', null)) as { presets: Preset[] }).presets, [rpc], 0);
  const snap = status.data;
  if (!snap) return <main className="op-main">{status.error ? <ErrorNote error={`Couldn't load: ${status.error}`} /> : <Loading lines={6} />}</main>;
  const rows = [...snap.waiting.map((t) => ({ t, waiting: true })), ...snap.running.map((t) => ({ t, waiting: false }))];
  const current = selected ?? rows[0]?.t.thread_id ?? null;
  return (
    <main className="op-main" data-testid="optimus-threads">
      <div className="op-split">
        <Card className="op-stack" label="op-th-h">
          <div className="op-between">
            <h1 id="op-th-h" className="op-h2">
              Threads
            </h1>
            <span className="op-muted">
              {snap.totals.running} running · {snap.totals.waiting} waiting
            </span>
          </div>
          {rows.length === 0 && <p className="op-empty">No thread is running or waiting. Threads appear here as soon as they start a turn.</p>}
          <div className="op-stack" style={{ gap: 4 }}>
            {rows.map(({ t, waiting }) => (
              <button key={t.thread_id} type="button" className="op-thread-btn" aria-current={t.thread_id === current ? 'true' : undefined} onClick={() => go(`threads/${encodeURIComponent(t.thread_id)}`)}>
                <span className="op-grow">
                  <span className="op-h3 op-ellipsis" style={{ display: 'block' }} title={t.title ?? undefined}>
                    {shortTitle(t.title) ?? 'Untitled thread'}
                  </span>
                  <span className="op-muted op-ellipsis" style={{ display: 'block' }}>
                    {threadLine(t, waiting, snap)}
                  </span>
                </span>
                {t.priority === 0 && <Pill tone="warn">Urgent</Pill>}
                <Pill tone={waiting ? 'warn' : 'ok'}>{waiting ? 'Waiting' : t.status === 'preempting' ? 'Stopping' : 'Running'}</Pill>
              </button>
            ))}
          </div>
        </Card>
        {current ? <WhyPanel key={current} threadId={current} presets={presets.data ?? []} go={go} /> : <Card><p className="op-empty">Pick a thread to see why it runs where it does.</p></Card>}
      </div>
    </main>
  );
}

function WhyPanel({ threadId, presets, go }: { threadId: string; presets: Preset[]; go: Go }) {
  const rpc = useGov();
  const ex = useLive(async () => (await rpc.call('threads.explain', { threadId })) as Explanation, [rpc, threadId], 10_000);
  const ask = useAsk();
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const e = ex.data;
  if (!e) return <Card>{ex.error ? <ErrorNote error={ex.error} /> : <Loading lines={6} />}</Card>;

  const apply = async (key: string, title: string, ops: ChangeOp[], doneText: string) => {
    setBusy(key);
    setError(null);
    setDone(null);
    try {
      const r = (await rpc.call('changes.apply', { title, ops })) as { ok: boolean; error: string | null; change: ChangeRecord | null };
      if (!r.ok) setError(r.error);
      else setDone(doneText);
      ex.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };
  const name = shortTitle(e.title) ?? 'This thread';
  const shortened = !!e.title && name !== e.title.trim();
  const preset = e.preset;
  const okAlts = e.alternatives.filter((a) => a.ok).slice(0, 2);
  const waiting = e.state === 'waiting';
  const held = e.policies.filter((p) => !p.admits);
  const sendAt = e.waiting?.sendAt ?? held.map((p) => p.retryAt).filter((x): x is number => x !== null).sort((a, b) => a - b)[0] ?? null;

  const steps: { ok: boolean | null; title: string; body: string }[] = [];
  if (e.lane)
    steps.push({
      ok: null,
      title: `Model: ${laneLabel(e.lane)}${e.pinned ? ', your pick' : preset ? `, from ${preset.name}` : ''}`,
      body: e.pinned
        ? 'A model someone picked by hand is never swapped for another.'
        : e.home
          ? `Moved here from ${laneLabel(e.home)}. It goes back when that has room.`
          : preset
            ? 'Optimus runs it on the first model in its preset that has room, and never below the preset.'
            : 'It runs on the model it was given. Give it a preset to let Optimus pick.',
    });
  steps.push({
    ok: null,
    title: `Priority: ${e.priority === null ? 'not set yet' : PRIORITY_NAMES[e.priority]}`,
    body: e.priorityReason ? `Set by hand: ${e.priorityReason}` : e.priority === null ? 'It gets one on its first start.' : `${PRIORITY_HELP[e.priority]}${e.prioritySource ? ` (${e.prioritySource})` : ''}`,
  });
  for (const p of e.policies)
    steps.push({
      ok: p.admits,
      title: `${p.name}: ${p.admits ? 'has room' : 'holding'}`,
      body: p.admits ? `Counts against ${p.kind === 'account' ? 'the account' : p.kind === 'local' ? 'your machine' : p.kind === 'unverified' ? 'an unknown account' : 'its token budget'}; it would let this start now.` : `${p.reason ?? 'No room now.'}${p.retryAt ? ` May clear ${inTime(p.retryAt)} (${at(p.retryAt)}).` : ''}`,
    });

  return (
    <Card className="op-stack-lg" label="op-why-h">
      <div className="op-stack">
        <h2 id="op-why-h" className="op-h1-sm" title={e.title ?? undefined}>
          {name}
        </h2>
        <p className="op-lead">{e.summary}</p>
        <p className="op-muted">
          {[preset ? preset.name : null, e.priority === null ? null : `${PRIORITY_NAMES[e.priority]} priority`, e.waiting ? `waiting since ${at(e.waiting.since)}` : null].filter(Boolean).join(' · ')}
        </p>
        {shortened && (
          <details className="op-small">
            <summary>What it was asked</summary>
            <p style={{ whiteSpace: 'pre-wrap', marginTop: 6 }}>{e.title}</p>
          </details>
        )}
      </div>
      <details className="op-why-steps" open={waiting}>
        <summary className="op-h3">How Optimus decided</summary>
        <ol className="op-steps">
          {steps.map((s, i) => (
            <li key={i} className="op-step">
              <span className={`op-step-n${s.ok === true ? ' op-ok' : s.ok === false ? ' op-held' : ''}`} aria-hidden="true">
                {i + 1}
              </span>
              <div>
                <div className="op-h3">{s.title}</div>
                <div className="op-small">{s.body}</div>
              </div>
            </li>
          ))}
        </ol>
      </details>

      <ErrorNote error={error} />
      {done && (
        <div className="op-note" role="status">
          {done}
        </div>
      )}

      {waiting && (
        <div className="op-stack">
          <h3 className="op-h3">What you can do</h3>
          <div className="op-options">
            <div className="op-option">
              <div className="op-h3">Wait</div>
              <div className="op-small">{sendAt ? `It should start ${at(sendAt)}, once there's room. Nothing else changes.` : "It starts as soon as there's room. Nothing else changes."}</div>
              <button type="button" className="op-btn" onClick={() => setDone('It keeps waiting.')}>
                Keep waiting
              </button>
            </div>
            {okAlts.map((a) => (
              <div className="op-option" key={`${a.lane.provider}:${a.lane.model}`}>
                <div className="op-h3">Use {laneLabel(a.lane)} this time</div>
                <div className="op-small">
                  {a.why || 'It has room now.'} It goes back to {e.lane ? laneLabel(e.lane) : 'its own model'} when that has room.
                </div>
                <button
                  type="button"
                  className="op-btn"
                  disabled={!!busy}
                  onClick={() =>
                    void apply('move', `${name}: started on ${laneLabel(a.lane)} this time`, [{ kind: 'threadMove', threadId, provider: a.lane.provider, model: a.lane.model }], `Moved to ${laneLabel(a.lane)}. It starts there when Cloudroom sends its next message. This shows in History.`)
                  }
                >
                  {busy === 'move' ? 'Moving…' : `Start on ${laneLabel(a.lane).split(' (')[0]}`}
                </button>
              </div>
            ))}
            {e.priority !== 0 && (
              <div className="op-option">
                <div className="op-h3">Start now as Urgent</div>
                <div className="op-small">Uses the reserve kept for urgent work. Other threads on the same account may wait longer.</div>
                <button
                  type="button"
                  className="op-btn"
                  disabled={!!busy}
                  onClick={() => void apply('urgent', `${name}: priority Urgent`, [{ kind: 'threadPriority', threadId, priority: 0, reason: 'Started now from the page' }], 'It is Urgent now and starts first. Undo it from History when it is done.')}
                >
                  {busy === 'urgent' ? 'Starting…' : 'Start now'}
                </button>
              </div>
            )}
          </div>
          <p className="op-muted">Each choice applies to this thread only and shows in History.</p>
        </div>
      )}

      <div className="op-stack op-rule-top" style={{ paddingTop: 16 }}>
        <h3 className="op-h3">Change this thread</h3>
        <div className="op-inline" style={{ alignItems: 'flex-end', gap: 16 }}>
          <label className="op-field">
            <span className="op-muted">Preset</span>
            <select
              className="op-select"
              value={preset?.id ?? ''}
              disabled={!!busy}
              onChange={(ev) => {
                const v = ev.target.value || null;
                const pname = v ? (presets.find((p) => p.id === v)?.name ?? v) : 'none';
                void apply('preset', `${name}: preset ${pname}`, [{ kind: 'threadPreset', threadId, preset: v }], v ? `Preset is ${pname} now. Optimus picks its model from it on the next start.` : 'No preset now. It keeps the model it has.');
              }}
            >
              <option value="">No preset (keep its model)</option>
              {presets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="op-field">
            <span className="op-muted">Priority</span>
            <select
              className="op-select"
              value={e.priority ?? ''}
              disabled={!!busy}
              onChange={(ev) => {
                const v = Number(ev.target.value) as Priority;
                void apply('prio', `${name}: priority ${PRIORITY_NAMES[v]}`, [{ kind: 'threadPriority', threadId, priority: v, reason: 'Set from the page' }], `Priority is ${PRIORITY_NAMES[v]} now.`);
              }}
            >
              {e.priority === null && <option value="">Not set yet</option>}
              {([0, 1, 2, 3] as Priority[]).map((p) => (
                <option key={p} value={p}>
                  {PRIORITY_NAMES[p]}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="op-link" onClick={() => go(`logs?thread=${encodeURIComponent(threadId)}`)}>
            This thread's log
          </button>
          <button type="button" className="op-link" onClick={() => ask(`What should I do about ${name}?`)}>
            Ask about this thread
          </button>
        </div>
      </div>
    </Card>
  );
}
