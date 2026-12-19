import { useState, type FormEvent } from 'react';
import type { ChangeRecord } from '../core/changes.js';
import { modelLabel, providerLabel, PRIORITY_NAMES } from '../core/labels.js';
import type { PolicyStats, StatusSnapshot, ThreadRow } from '../core/stats.js';
import { ChangeCard } from './ChangeCard.js';
import { useAsk } from './OptimusAsk.js';
import { ago, at, count, pct0, when } from './format.js';
import { isRoute } from '../core/upstreams.js';
import { Card, ErrorNote, Loading, UsageBar, useGov, useLive, type Go } from './shared.js';

type Tone = 'ok' | 'warn' | 'bad' | 'quiet';

export interface AccountRow {
  key: string;
  name: string;
  sub: string;
  kind: 'window' | 'slots' | 'tokens' | 'unverified';
  used: number;
  forecast: number | null;
  pace: number | null;
  left: string;
  reset: string;
  state: string;
  tone: Tone;
  slots?: { busy: number; max: number };
  weekly: boolean;
  order: number;
}

function windowName(label: string): { name: string; weekly: boolean; order: number } {
  const l = label.toLowerCase();
  if (/^(7d|week|weekly|seven)/.test(l)) return { name: 'this week', weekly: true, order: 0 };
  if (/^5h|five/.test(l)) return { name: '5-hour window', weekly: false, order: 1 };
  if (/^(30d|month)/.test(l)) return { name: 'this month', weekly: false, order: 0.5 };
  if (/^(1d|24h|day)/.test(l)) return { name: 'today', weekly: false, order: 0.8 };
  return { name: `${label} window`, weekly: false, order: 2 };
}

/** One row per account window (counted once however many lanes spend it), then local and token lanes. */
export function accountRows(snap: StatusSnapshot): AccountRow[] {
  const rows: AccountRow[] = [];
  const seen = new Map<string, AccountRow>();
  const lanesOf = new Map<string, string[]>();
  for (const p of snap.policies) {
    if (!p.policy.enabled) continue;
    const q = p.quota;
    if (p.poolKind === 'account' && q && q.state !== 'unavailable' && q.windows.length) {
      const names = lanesOf.get(q.provider) ?? [];
      names.push(p.policy.display_name);
      lanesOf.set(q.provider, names);
      for (const w of q.windows) {
        const wn = windowName(w.label);
        const key = `${q.provider}|${w.label}|${w.model ?? ''}`;
        if (seen.has(key)) continue;
        const pace = w.pace ? Math.max(0, Math.min(1, w.pace.allowance / 100)) : null;
        const projected = w.projected !== null ? Math.min(1.2, w.projected) : null;
        let state = `${pct0(w.used)} used`;
        let tone: Tone = 'quiet';
        if (projected !== null && projected >= 1 && w.limitAt !== null && (w.resetsAt === null || w.limitAt < w.resetsAt)) {
          state = `Runs out ${at(w.limitAt)} at this pace`;
          tone = 'bad';
        } else if (w.pace) {
          if (w.pace.slack >= 0) {
            state = 'On pace';
            tone = 'ok';
          } else {
            state = `Ahead of pace${w.holdsP2 ? ', holding background work' : w.holdsP3 ? ', holding low-priority work' : ''}`;
            tone = 'warn';
          }
        }
        const row: AccountRow = {
          key,
          name: `${providerLabel(q.provider)}${w.model ? ` ${modelLabel(w.model)}` : ''} ${wn.name}`,
          sub: q.state === 'stale' ? 'Reading is out of date; using the token budget' : q.throttled ? `The provider paused usage checks; using the reading from ${q.observedAt ? ago(Date.now() - q.observedAt) : 'earlier'} ago` : '',
          kind: 'window',
          used: w.used,
          forecast: projected,
          pace,
          left: `${pct0(w.used)} used${projected !== null ? `, about ${pct0(Math.min(projected, 1.5))} by the reset` : ''}`,
          reset: w.resetsAt ? `Resets ${at(w.resetsAt)}` : 'Reset time unknown',
          state,
          tone,
          weekly: wn.weekly,
          order: wn.order,
        };
        seen.set(key, row);
        rows.push(row);
      }
    }
  }
  for (const r of rows) {
    const provider = r.key.split('|')[0]!;
    const lanes = lanesOf.get(provider) ?? [];
    r.sub = r.sub || `Account · ${lanes.length > 3 ? `${lanes.slice(0, 3).join(', ')} and ${lanes.length - 3} more` : lanes.join(', ')}`;
  }
  rows.sort((a, b) => a.key.split('|')[0]!.localeCompare(b.key.split('|')[0]!) || a.order - b.order);
  for (const p of snap.policies) {
    if (!p.policy.enabled || (p.poolKind === 'account' && p.quota && p.quota.state !== 'unavailable' && p.quota.windows.length)) continue;
    // A harness's catch-all lane is a route: its models count against their sources, set in Settings.
    if (p.poolKind === 'unverified' && isRoute(p.policy)) continue;
    rows.push(laneRow(p));
  }
  return rows;
}

function laneRow(p: PolicyStats): AccountRow {
  const busy = p.active;
  const max = p.policy.max_concurrent;
  const base = { key: p.policy.id, name: p.policy.display_name, forecast: null, pace: null, weekly: false, order: 9 };
  if (p.poolKind === 'local')
    return { ...base, sub: 'Your own machine · no quota', kind: 'slots', used: max ? busy / max : 0, left: `${busy} of ${max} slots busy`, reset: 'Always available', state: busy >= max ? 'All slots busy' : 'Room to spare', tone: busy >= max ? 'warn' : 'ok', slots: { busy, max } };
  if (p.poolKind === 'unverified')
    return { ...base, sub: "Account unknown · runs only when someone picks it", kind: 'unverified', used: max ? busy / max : 0, left: `${busy} of ${max} slots busy`, reset: 'Never used as a fallback', state: 'Say which account in Settings', tone: 'warn', slots: { busy, max } };
  return {
    ...base,
    sub: p.budgetNote ?? 'Its own token budget',
    kind: 'tokens',
    used: p.utilization,
    left: `${pct0(p.utilization)} of its budget`,
    reset: `${Math.round(p.policy.window_seconds / 3600)}-hour window`,
    state: p.holdReason ? `Holding: ${p.holdReason}` : p.utilization >= p.policy.p2_pause_pct ? 'Busy' : 'Room to spare',
    tone: p.holdReason ? 'warn' : 'ok',
  };
}

function headline(snap: StatusSnapshot, rows: AccountRow[], pending: number): { status: string; tone: Tone; title: string; lead: string } {
  const { running, waiting } = snap.totals;
  const bad = rows.find((r) => r.tone === 'bad');
  const warn = rows.find((r) => r.tone === 'warn' && r.kind === 'window');
  const status = bad ? `${bad.name}: ${bad.state.charAt(0).toLowerCase()}${bad.state.slice(1)}` : warn ? `Ahead of pace on ${warn.name}` : 'On pace';
  const tone: Tone = bad ? 'bad' : warn ? 'warn' : 'ok';
  const title =
    running === 0 && waiting === 0
      ? 'Nothing is running right now.'
      : `${count(running, 'thread')} running.${waiting ? ` ${waiting === 1 ? '1 is' : `${waiting} are`} waiting.` : ' Nothing is waiting.'}`;
  const weekly = rows.filter((r) => r.kind === 'window' && r.weekly).sort((a, b) => b.used - a.used);
  const busiest = weekly[0];
  const parts: string[] = [];
  if (busiest) {
    const acct = busiest.name.replace(/ this week$/, '');
    parts.push(
      `${acct} is the busiest account this week at ${pct0(busiest.used)}${busiest.forecast !== null ? `, and at this pace it ends the week near ${pct0(Math.min(busiest.forecast, 1.5))}` : ''}.`,
    );
  }
  parts.push(pending ? `${count(pending, 'change')} ${pending === 1 ? 'waits' : 'wait'} for your OK.` : bad ? 'Nothing needs you yet, but it may run out early.' : 'Nothing needs you.');
  return { status, tone, title, lead: parts.join(' ') };
}

export function Overview({ go }: { go: Go }) {
  const rpc = useGov();
  const status = useLive(async () => (await rpc.call('status', null)) as StatusSnapshot, [rpc], 10_000);
  const pending = useLive(async () => (await rpc.call('changes.list', { status: ['proposed'], limit: 5 })) as { changes: ChangeRecord[] }, [rpc]);
  const sources = useLive(async () => ((await rpc.call('sources.list', null)) as { sources: { source: { kind: string }; routes: unknown[]; label: string }[] }).sources, [rpc], 60_000);
  const [q, setQ] = useState('');
  const ask = useAsk();
  const snap = status.data;
  if (!snap) return <main className="op-main">{status.error ? <ErrorNote error={`Couldn't load: ${status.error}`} /> : <Loading lines={5} />}</main>;
  const rows = accountRows(snap);
  const proposals = pending.data?.changes ?? [];
  const h = headline(snap, rows, proposals.length);
  const firstWaiting = snap.waiting[0];
  const submit = (e: FormEvent) => {
    e.preventDefault();
    ask(q.trim() || `Why is ${firstWaiting?.title ?? 'a thread'} waiting?`);
    setQ('');
  };
  return (
    <main className="op-main" data-testid="optimus-overview">
      <ErrorNote error={status.error ? `Last refresh failed: ${status.error}` : null} />
      <section className="op-hero">
        <div className="op-hero-text">
          <p className={`op-status op-tone-${h.tone}`}>
            <span className="op-dot" style={{ background: h.tone === 'ok' ? 'var(--op-ok-dot)' : h.tone === 'warn' ? 'var(--op-warn)' : 'var(--op-bad)' }} aria-hidden="true" />
            {h.status}
          </p>
          <h1 className="op-h1">{h.title}</h1>
          <p className="op-lead">{h.lead}</p>
        </div>
        <form className="op-card op-hero-ask op-stack" onSubmit={submit}>
          <label htmlFor="op-ask" className="op-label">
            Ask Optimus anything
          </label>
          <div className="op-inline" style={{ flexWrap: 'nowrap' }}>
            <input id="op-ask" className="op-input op-grow" value={q} onChange={(e) => setQ(e.target.value)} placeholder={firstWaiting ? `Why is ${firstWaiting.title ?? 'that thread'} waiting?` : 'Which preset uses the most this week?'} />
            <button type="submit" className="op-btn op-btn-primary">
              Ask
            </button>
          </div>
          <div className="op-inline">
            {firstWaiting && (
              <button type="button" className="op-chip" onClick={() => go(`threads/${encodeURIComponent(firstWaiting.thread_id)}`)}>
                Why is a thread waiting?
              </button>
            )}
            <button type="button" className="op-chip" onClick={() => ask('Keep background work off Claude until the week resets.')}>
              Keep background work off Claude
            </button>
          </div>
        </form>
      </section>

      <Card label="op-acc-h">
        <div className="op-between" style={{ marginBottom: 18 }}>
          <h2 id="op-acc-h" className="op-h2">
            Accounts
          </h2>
          <div className="op-legend">
            <span>
              <i className="op-sw" style={{ background: 'var(--op-accent)' }} />
              Used
            </span>
            <span>
              <i className="op-sw" style={{ background: 'var(--op-accent-soft)' }} />
              Forecast to reset
            </span>
            <span>
              <i className="op-sw" style={{ width: 2, height: 12, background: 'var(--op-pace)' }} />
              Pace line
            </span>
          </div>
        </div>
        <div className="op-stack-lg">
          {rows.length === 0 && <p className="op-empty">No accounts or lanes yet. They appear once a thread runs or Optimus reads an account.</p>}
          {rows.map((r) => (
            <div className="op-pool" key={r.key}>
              <div className="op-pool-name">
                <div className="op-h3">{r.name}</div>
                <div className="op-muted">{r.sub}</div>
              </div>
              <div className="op-pool-bar">
                {r.slots ? (
                  <div className="op-slots" role="img" aria-label={r.left}>
                    {Array.from({ length: Math.max(1, Math.min(r.slots.max, 16)) }, (_, i) => (
                      <span key={i} className={`op-slot${i < r.slots!.busy ? ' op-on' : ''}`} />
                    ))}
                  </div>
                ) : (
                  <UsageBar used={r.used} forecast={r.forecast} pace={r.pace} label={`${r.name}: ${r.left}`} />
                )}
                <div className="op-bar-foot">
                  <span>{r.left}</span>
                  <span>{r.reset}</span>
                </div>
              </div>
              <div className={`op-pool-state op-tone-${r.tone}`}>{r.state}</div>
            </div>
          ))}
        </div>
      </Card>

      {(() => {
        const unset = (sources.data ?? []).filter((x) => x.source.kind === 'unknown' && x.routes.length);
        return unset.length ? (
          <div className="op-note op-between" style={{ alignItems: 'center' }} data-testid="sources-unset">
            <span>
              Where {unset.length === 1 ? `${unset[0]!.label}'s models are` : `${unset.length} model sources are`} spent isn't set yet, so those models run only when someone picks them.
            </span>
            <button type="button" className="op-btn op-btn-sm" onClick={() => go('settings')}>
              Set them
            </button>
          </div>
        ) : null;
      })()}

      {snap.ungoverned.length > 0 && (
        <div className="op-note" data-testid="ungoverned">
          Not governed yet: {snap.ungoverned.map((u) => `${providerLabel(u.provider)}${u.models.length ? ` (${u.models.map(modelLabel).join(', ')})` : ''}`).join('; ')}. Their threads run without limits until a lane covers them.
        </div>
      )}

      <section className="op-row">
        <Card className="op-stack" label="op-ok-h">
          <div className="op-between">
            <h2 id="op-ok-h" className="op-h2">
              Waiting for your OK
            </h2>
            <button type="button" className="op-link" onClick={() => go('history')}>
              History
            </button>
          </div>
          {proposals.length === 0 ? (
            <p className="op-small">
              Nothing waits for you. When you or an agent asks for a change in your own words, it waits here with its forecast, and nothing changes until you apply it. Every change can be undone from History.
            </p>
          ) : (
            proposals.map((c) => (
              <div key={c.id} className="op-stack">
                <p className="op-h3">{c.title}</p>
                <ChangeCard change={c} compact onDone={() => pending.reload()} onAdjust={() => ask(`Change this proposal: ${c.title}`)} />
              </div>
            ))
          )}
        </Card>

        <Card className="op-stack" label="op-wait-h">
          <div className="op-between">
            <h2 id="op-wait-h" className="op-h2">
              Waiting now
            </h2>
            <button type="button" className="op-link" onClick={() => go('threads')}>
              All threads
            </button>
          </div>
          {snap.waiting.length === 0 ? (
            <p className="op-small">No thread is waiting. {snap.running.length ? `${count(snap.running.length, 'thread')} running.` : ''}</p>
          ) : (
            <div>
              {snap.waiting.slice(0, 6).map((w) => (
                <WaitingRow key={w.thread_id} t={w} go={go} />
              ))}
            </div>
          )}
        </Card>
      </section>

      <Card className="op-stack" label="op-act-h">
        <div className="op-between">
          <h2 id="op-act-h" className="op-h2">
            Just now
          </h2>
          <button type="button" className="op-link" onClick={() => go('logs')}>
            Full log
          </button>
        </div>
        <ul>
          {snap.recentEvents.slice(0, 6).map((e) => (
            <li key={e.id} className="op-list-row">
              <span className="op-muted op-nowrap">{when(e.at)}</span>
              <span className="op-grow op-small">
                <span className="op-strong">{eventWords(e.kind)}</span>
                {e.detail ? ` · ${e.detail}` : ''}
              </span>
            </li>
          ))}
          {snap.recentEvents.length === 0 && <li className="op-small">Nothing yet.</li>}
        </ul>
      </Card>
    </main>
  );
}

function WaitingRow({ t, go }: { t: ThreadRow; go: Go }) {
  return (
    <div className="op-list-row">
      <div className="op-grow">
        <div className="op-h3 op-ellipsis">{t.title ?? 'Untitled thread'}</div>
        <div className="op-small">
          {t.preset ? `${t.preset} preset · ` : ''}
          {PRIORITY_NAMES[t.priority as 0]} priority{t.reason ? ` · ${t.reason}` : ''}
        </div>
      </div>
      <button type="button" className="op-btn" onClick={() => go(`threads/${encodeURIComponent(t.thread_id)}`)}>
        Explain
      </button>
    </div>
  );
}

const EVENT_WORDS: Record<string, string> = {
  admitted: 'Started',
  held: 'Waiting',
  preempted: 'Stopped for urgent work',
  resumed: 'Resumed',
  released: 'Finished',
  rate_limited: 'Rate limited',
  policy_updated: 'Lane changed',
  policy_deleted: 'Lane deleted',
  settings_updated: 'Settings changed',
  priority_set: 'Priority set',
  stop_failed: "Couldn't stop",
  resume_failed: "Couldn't resume",
  hard_stop: 'Hard stop',
  quota_unavailable: "Couldn't read usage",
  rerouted: 'Moved to another model',
  returned: 'Back on its own model',
  reroute_failed: "Couldn't move",
  auto_policy: 'New lane found',
  lane_manual: 'Lane picked by hand',
  preset_set: 'Preset set',
  preset_updated: 'Preset changed',
  reserved: 'Reserved',
  reserve_released: 'Reservation released',
  retry_scheduled: 'Retry planned',
  recovery_escalated: 'Left for you',
  quota_paused: 'Usage check paused',
  stall_restarted: 'Restarted a stalled turn',
  stall_escalated: 'Stall left for you',
  stall_left: 'Stall left for you',
  director_stalled: 'Director stalled',
  provider_down: 'Provider down',
  provider_up: 'Provider back',
  change_proposed: 'Change proposed',
  change_applied: 'Change applied',
  change_undone: 'Change undone',
  change_discarded: 'Change discarded',
  moved_by_hand: 'Moved by hand',
};

export function eventWords(kind: string): string {
  return EVENT_WORDS[kind] ?? kind.replace(/_/g, ' ');
}
