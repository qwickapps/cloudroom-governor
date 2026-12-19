import { useBbNavigate, useRealtime, useRpc } from '@cloudroom-dev/plugin-sdk/app';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { rpcContract } from '../../server.js';
import type { HeartbeatView } from '../core/heartbeat.js';
import type { PolicyStats, StatusSnapshot, ThreadRow } from '../core/stats.js';
import { ago, clock, fmtTokens, P_BG, P_LABEL, P_TEXT, pct } from './format.js';

/** Live stats: one card per model policy, then running threads, held threads and recent activity. */
export function Dashboard() {
  const rpc = useRpc<typeof rpcContract>();
  const [snap, setSnap] = useState<StatusSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);

  const load = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    try {
      setSnap((await rpc.call('status', null)) as StatusSnapshot);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      pending.current = false;
    }
  }, [rpc]);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [load]);
  useRealtime('changed', () => void load());

  if (!snap) return <div className="p-6 text-sm text-muted-foreground">{error ? `Couldn't load: ${error}` : 'Loading…'}</div>;
  const t = snap.totals;
  return (
    <div className="flex flex-col gap-5 p-5" data-testid="governor-dashboard">
      {error && <div className="text-sm text-destructive">Last refresh failed: {error}</div>}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <Kpi value={t.running} label="Running threads" />
        <Kpi value={t.waiting} label="Held by the governor" />
        <Kpi value={t.admitted24h} label="Started (24h)" />
        <Kpi value={t.preempted24h} label="Preempted (24h)" />
        <Kpi value={t.rateLimited24h} label="Rate limited (24h)" />
      </div>
      <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
        {P_LABEL.map((l, i) => (
          <span key={l} className="inline-flex items-center gap-1">
            <i className={`inline-block h-2.5 w-2.5 rounded-sm ${P_BG[i]}`} />
            {['P0 director/emergency', 'P1 interactive', 'P2 subagent', 'P3 automation'][i]}
          </span>
        ))}
        <span className="inline-flex items-center gap-1">
          <i className="inline-block h-2.5 w-2.5 rounded-sm border border-dashed border-orange-500" />
          kept for P0
        </span>
      </div>
      {snap.heartbeat && <HeartbeatLine h={snap.heartbeat} />}
      <p className="text-xs text-muted-foreground">
        The governor decides when a turn may start. A turn that is already running is not cut short, except that at a hard stop running P2 and P3
        threads are stopped and asked to carry on later.
      </p>
      {snap.ungoverned.length > 0 && (
        <div className="rounded-lg border border-amber-500/50 p-3 text-xs text-foreground" data-testid="ungoverned">
          <span className="font-semibold">Not governed:</span>{' '}
          {snap.ungoverned.map((u) => `${u.provider}${u.models.length ? ` (${u.models.join(', ')})` : ''}`).join(' · ')}. No policy covers every model of
          these providers, so their threads run without limits. The governor adds a policy for each by itself unless that is turned off in Settings or you deleted its policy; you can also add one in Settings.
        </div>
      )}
      {snap.lanes.length > 0 && (
        <section data-testid="lanes">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Moved to another model</h3>
          <table className="w-full border-collapse text-sm">
            <tbody>
              {snap.lanes.map((l) => (
                <tr key={l.thread_id} className="border-b border-border last:border-0">
                  <td className="py-1.5 pr-3 text-foreground">{l.title ?? l.thread_id}</td>
                  <td className="py-1.5 pr-3 text-muted-foreground">
                    {l.home} → {l.current}
                  </td>
                  <td className="py-1.5 pr-3 text-muted-foreground">since {clock(l.since)}</td>
                  <td className="py-1.5 text-muted-foreground">{l.returnTicks > 0 ? `home has room (${l.returnTicks} checks)` : 'home has no room yet'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {snap.policies.map((p) => (
          <PolicyCard key={p.policy.id} s={p} />
        ))}
        {snap.policies.length === 0 && <div className="text-sm text-muted-foreground">No model policies yet. Add one in Settings.</div>}
      </div>
      <Threads title="Running" rows={snap.running} now={snap.generatedAt} empty="Nothing governed is running." />
      <Threads title="Held" rows={snap.waiting} now={snap.generatedAt} empty="Nothing is waiting." />
      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Recent activity</h3>
        {snap.recentEvents.length === 0 ? (
          <div className="text-sm text-muted-foreground">No activity yet.</div>
        ) : (
          <table className="w-full border-collapse text-sm" data-testid="governor-events">
            <tbody>
              {snap.recentEvents.map((e) => (
                <tr key={e.id} className="border-b border-border last:border-0">
                  <td className="py-1.5 pr-3 text-muted-foreground">{clock(e.at)}</td>
                  <td className="py-1.5 pr-3">{e.kind.replace('_', ' ')}</td>
                  <td className="py-1.5 pr-3">{e.policy_id ?? ''}</td>
                  <td className={`py-1.5 pr-3 font-medium ${e.priority === null ? '' : P_TEXT[e.priority as 0]}`}>{e.priority === null ? '' : P_LABEL[e.priority as 0]}</td>
                  <td className="py-1.5 text-muted-foreground">{e.detail ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

/** Off, or when the last ping went out and the last error. Never shows the URL. */
function HeartbeatLine({ h }: { h: HeartbeatView }) {
  if (!h.configured)
    return (
      <div className="text-xs text-muted-foreground" data-testid="heartbeat">
        <span className="font-semibold">Heartbeat:</span> off. Set an Uptime Kuma push URL in Settings to be told when the governor stops.
      </div>
    );
  return (
    <div className={`text-xs ${h.failing ? 'text-destructive' : 'text-muted-foreground'}`} data-testid="heartbeat">
      <span className="font-semibold">Heartbeat:</span> every {Math.round(h.intervalMs / 1000)} s ·{' '}
      {h.lastSent ? `last sent ${clock(h.lastSent.at)} (${h.lastSent.status}: ${h.lastSent.msg})` : 'nothing sent yet'}
      {h.lastError ? ` · ${h.failing ? 'failing' : 'last error'} ${clock(h.lastError.at)}: ${h.lastError.error}` : ''}
    </div>
  );
}

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}

function Kpi({ value, label }: { value: number; label: string }) {
  return (
    <div className="rounded-lg border border-border bg-card p-3">
      <div className="text-2xl font-semibold tabular-nums text-foreground">{value}</div>
      <div className="text-xs text-muted-foreground">{label}</div>
    </div>
  );
}

function PolicyCard({ s }: { s: PolicyStats }) {
  const p = s.policy;
  // Shared-slot work fills from the left; P0 fills from the right, where the reserved slots are.
  const slots: (number | undefined)[] = [];
  for (const pr of [1, 2, 3] as const) for (let i = 0; i < s.activeByPriority[pr]; i++) slots.push(pr);
  const p0At = p.max_concurrent - s.activeByPriority[0];
  for (let i = 0; i < s.activeByPriority[0]; i++) slots[p0At + i] = 0;
  const u = Math.min(1, s.utilization);
  const barClass = s.utilization >= 1 - p.reserved_budget_pct ? 'bg-destructive' : s.utilization >= p.p3_pause_pct ? 'bg-amber-500' : 'bg-emerald-500';
  const marks: [number, string][] = [
    [p.p3_pause_pct, 'P3 held'],
    [p.p2_pause_pct, 'P2 held'],
    [1 - p.reserved_budget_pct, 'P0 only'],
    [p.hard_stop_pct, 'hard stop'],
  ];
  const max = Math.max(1, ...s.usageSeries.map((b) => b.tokens));
  const w = 100 / Math.max(1, s.usageSeries.length);
  const waiting = s.waitingByPriority.reduce((a, b) => a + b, 0);
  return (
    <div className="rounded-lg border border-border bg-card p-4" data-testid={`policy-card-${p.id}`}>
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">{p.display_name}</h2>
        {!p.enabled && <span className="rounded bg-muted px-1.5 text-xs text-muted-foreground">disabled</span>}
        {s.auto && p.enabled ? <span className="rounded bg-muted px-1.5 text-xs text-muted-foreground">added automatically</span> : null}
        {s.poolKind === 'unverified' && p.enabled ? (
          <span className="rounded bg-muted px-1.5 text-xs text-muted-foreground" title="The account this lane spends is unknown: it runs only when picked and is never a fallback. Set its account (quota_provider) or mark it local in Settings.">
            account unknown
          </span>
        ) : null}
        {s.poolKind === 'local' && p.enabled ? <span className="rounded bg-muted px-1.5 text-xs text-muted-foreground">local</span> : null}
      </div>
      <div className="mb-3 text-xs text-muted-foreground">
        {p.provider} / {p.model_pattern} · window {ago(p.window_seconds * 1000)} · pacing {p.min_launch_interval_ms} ms
      </div>
      <Row label="Slots" value={`${s.active} / ${p.max_concurrent} (${s.sharedCap} shared, ${p.reserved_slots} for P0)`} />
      <div className="flex gap-1">
        {Array.from({ length: p.max_concurrent }, (_, i) => {
          const pr = slots[i];
          const reserved = i >= p.max_concurrent - p.reserved_slots;
          return (
            <div
              key={i}
              data-slot={pr === undefined ? 'free' : `p${pr}`}
              data-reserved={reserved ? 'yes' : 'no'}
              title={pr === undefined ? (reserved ? 'free, kept for P0' : 'free') : `${P_LABEL[pr as 0]} running`}
              className={`h-4 flex-1 rounded ${pr === undefined ? 'bg-muted' : P_BG[pr as 0]} ${reserved ? 'border border-dashed border-orange-500' : ''}`}
            />
          );
        })}
      </div>
      <Row label="Held" value={`${waiting}${s.oldestWaitingMs !== null ? ` · longest ${ago(s.oldestWaitingMs)}` : ''}`} />
      <div className="flex gap-1.5">
        {s.waitingByPriority.map((n, i) => (
          <span key={i} className="rounded-full bg-muted px-2 text-xs tabular-nums text-foreground">
            <i className={`mr-1 inline-block h-2 w-2 rounded-sm ${P_BG[i]}`} />
            {P_LABEL[i]} {n}
          </span>
        ))}
      </div>
      {s.budgetSource === 'account' ? (
        <Row label="Account usage (stricter window)" value={pct(s.utilization)} />
      ) : (
        <Row label="Token budget use" value={`${fmtTokens(s.windowTokens)} / ${fmtTokens(p.window_token_budget)} · ${pct(s.utilization)}`} />
      )}
      <div className="relative h-2.5 rounded-full bg-muted">
        <div className={`h-full rounded-full ${barClass}`} style={{ width: `${(u * 100).toFixed(2)}%` }} />
        {marks.map(([x, label]) => (
          <div key={label} title={`${label} at ${pct(x)}`} className="absolute -top-1 h-4 w-px bg-muted-foreground" style={{ left: `${(x * 100).toFixed(2)}%` }} />
        ))}
      </div>
      {s.quota && s.quota.windows.length > 0 && (
        <div className="mt-2 flex flex-col gap-1" data-testid="quota-windows">
          {s.quota.windows.map((qw) => (
            <div key={qw.label} className="flex justify-between gap-2 text-xs text-muted-foreground" data-window={qw.label}>
              <span className={qw.applies ? '' : 'opacity-60'} title={qw.applies ? undefined : 'limits one model only; does not hold this policy'}>
                {qw.label}
                {qw.model && !qw.label.toLowerCase().includes(qw.model.toLowerCase()) ? ` (${qw.model})` : ''}: {pct(qw.used)}
                {qw.applies ? '' : ' · one model only'}
                {qw.resetsAt !== null ? ` · resets ${clock(qw.resetsAt)}` : ''}
              </span>
              <span className={qw.holdsP3 || qw.holdsP2 ? 'text-amber-600' : ''}>
                {qw.ratePerHour !== null ? `${pct(qw.ratePerHour)}/h` : 'pace not known yet'}
                {qw.projected !== null ? ` · ${pct(qw.projected)} at reset` : ''}
                {qw.holdsP2 ? ' · holding P2 and P3' : qw.holdsP3 ? ' · holding P3' : ''}
                {qw.unconfirmedDrop !== null ? ` · drop to ${pct(qw.unconfirmedDrop)} not confirmed yet` : ''}
              </span>
            </div>
          ))}
        </div>
      )}
      {s.pace && (
        <div className="mt-2 text-xs text-muted-foreground" data-testid="pace-line">
          <span className={s.pace.slack < s.pace.minSlack ? 'text-amber-600' : ''}>
            Pace line ({s.pace.label}): {round1(s.pace.used)}% used of {round1(s.pace.allowance)}% allowed by now
            {s.pace.committed > 0 ? ` · ${round1(s.pace.committed)} more forecast for running work` : ''}
            {s.pace.slack < s.pace.minSlack && s.pace.opensAt !== null ? ` · P2/P3 start again at ${clock(s.pace.opensAt)}` : ''}
            {s.pace.intervalFactor > 1 ? ` · starts ${round1(s.pace.intervalFactor)}x slower` : ''}
          </span>
        </div>
      )}
      {s.today && (
        <div className="text-xs text-muted-foreground" data-testid="today">
          Today: {round1(s.today.pct)} of {s.today.cap} points of the {s.quotaProvider} account
        </div>
      )}
      {s.budgetNote && (
        <div className="mt-1 text-xs text-amber-600" data-testid="budget-note">
          {s.budgetNote}
        </div>
      )}
      <svg viewBox="0 0 100 32" preserveAspectRatio="none" className="mt-2 block h-8 w-full" aria-label="Token use across the window">
        {s.usageSeries.map((b, i) => (
          <rect key={i} x={i * w + 0.4} width={Math.max(0, w - 0.8)} y={32 - (30 * b.tokens) / max} height={(30 * b.tokens) / max} className="fill-blue-500/70">
            <title>{`${clock(b.at)}: ${fmtTokens(b.tokens)} tokens`}</title>
          </rect>
        ))}
      </svg>
      <Row
        label={s.budgetSource === 'account' ? 'Governed tokens (15 min)' : 'Burn rate (15 min)'}
        value={`${fmtTokens(s.burnRatePerHour)}/h${s.projectedHardStopMs !== null ? ` · ${s.budgetSource === 'account' ? 'limit' : 'hard stop'} in ~${ago(s.projectedHardStopMs)}` : ''}`}
      />
      <Row label="Last 24h" value={`${s.admitted24h} started · ${s.preempted24h} preempted · ${s.rateLimited24h} rate limited`} />
      <div className={`mt-2 text-xs ${s.holdReason ? 'text-amber-600' : 'text-emerald-600'}`} data-testid="hold-reason">
        {s.holdReason ? `Holding: ${s.holdReason}` : 'Admitting work'}
      </div>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="mb-1 mt-2.5 flex justify-between gap-2 text-xs text-muted-foreground">
      <span>{label}</span>
      <b className="font-semibold tabular-nums text-foreground">{value}</b>
    </div>
  );
}

function Threads({ title, rows, now, empty }: { title: string; rows: ThreadRow[]; now: number; empty: string }) {
  const nav = useBbNavigate();
  const rpc = useRpc<typeof rpcContract>();
  return (
    <section>
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
      {rows.length === 0 ? (
        <div className="text-sm text-muted-foreground">{empty}</div>
      ) : (
        <table className="w-full border-collapse text-sm" data-testid={`governor-${title.toLowerCase()}`}>
          <thead>
            <tr className="border-b border-border text-left text-xs text-muted-foreground">
              <th className="py-1.5 pr-3 font-medium">Tier</th>
              <th className="py-1.5 pr-3 font-medium">Thread</th>
              <th className="py-1.5 pr-3 font-medium">Policy</th>
              <th className="py-1.5 pr-3 font-medium">{title === 'Held' ? 'Waiting' : 'Running'}</th>
              <th className="py-1.5 pr-3 font-medium">{title === 'Held' ? 'Why' : 'Tokens'}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.thread_id} className="border-b border-border last:border-0">
                <td className="py-1.5 pr-3">
                  <select
                    aria-label={`Tier for ${r.title ?? r.thread_id}`}
                    className={`rounded border border-border bg-transparent text-xs font-semibold ${P_TEXT[r.priority as 0]}`}
                    value={r.priority}
                    onChange={(e) => void rpc.call('threads.setPriority', { threadId: r.thread_id, priority: Number(e.target.value) })}
                  >
                    {P_LABEL.map((l, i) => (
                      <option key={l} value={i}>
                        {l}
                      </option>
                    ))}
                  </select>
                </td>
                <td className="py-1.5 pr-3">
                  <button type="button" className="text-left text-foreground underline-offset-2 hover:underline" onClick={() => nav.toThread(r.thread_id)}>
                    {r.title ?? r.thread_id}
                  </button>
                  {r.status === 'preempting' && <span className="ml-2 rounded bg-muted px-1 text-xs text-muted-foreground">stopping</span>}
                </td>
                <td className="py-1.5 pr-3 text-muted-foreground">{r.policy_id}</td>
                <td className="py-1.5 pr-3 tabular-nums">{ago(now - r.since)}</td>
                <td className="py-1.5 pr-3 text-muted-foreground">{title === 'Held' ? r.reason : fmtTokens(r.tokens)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
