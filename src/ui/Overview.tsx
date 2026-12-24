import type { ChangeRecord } from '../core/changes.js';
import { modelLabel, providerLabel, PRIORITY_NAMES, shortTitle } from '../core/labels.js';
import type { PolicyStats, StatusSnapshot, ThreadRow } from '../core/stats.js';
import type { QuotaView, QuotaWindowView } from '../core/quota.js';
import { ChangeCard } from './ChangeCard.js';
import { useAsk } from './OptimusAsk.js';
import { ago, at, count, usedPct, when } from './format.js';
import { isRoute } from '../core/upstreams.js';
import { accountWords, machineNames, type MachineRef } from '../core/machines.js';
import { WhatsNewPanel } from './Adoption.js';
import { Card, ErrorNote, Loading, UsageBar, useDetails, useGov, useLive, useMachineRefs, type Go } from './shared.js';

type Tone = 'ok' | 'warn' | 'bad' | 'quiet';

export interface AccountRow {
  key: string;
  /** The account (or lane) the row belongs to: an account's windows share one. */
  group: string;
  /** Who the account is, in words: "Codex · dev@example.com", "Codex on Studio Mac", or the lane's name. */
  who: string;
  /** The window in words ("this week"), or null for a lane with no account. */
  window: string | null;
  name: string;
  /** The secondary lines, shown under Details; `sub` is them in one line. */
  lines: string[];
  sub: string;
  kind: 'window' | 'slots' | 'tokens' | 'unverified';
  used: number;
  forecast: number | null;
  pace: number | null;
  left: string;
  reset: string;
  state: string;
  tone: Tone;
  /** Busy slots, all slots, and how many free ones only Urgent work may take. */
  slots?: { busy: number; max: number; kept?: number };
  /** False when there is no measured use to draw (unread, out of date, or no use recorded). */
  known: boolean;
  weekly: boolean;
  order: number;
  /** Sentences shown with the bar (not folded into Details): a forecast hold, when it lifts, when it is next checked. */
  notes: string[];
}

const DAY_MS = 86_400_000;
/** "Thu, Dec 24, 12:05 AM": the date and the local time, for a time that may not be today. */
export function dateTime(t: number): string {
  return new Date(t).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/**
 * What a person needs to read a forecast hold: where use stands against the pace line, what the short-burst forecast is built from, which tiers
 * are held and why, what lifts the hold (and that it is not promised), and when usage is next read.
 */
export function windowNotes(q: QuotaView, w: QuotaWindowView, now: number): string[] {
  const out: string[] = [];
  const rule = q.paceRule;
  const lookbackH = w.resetsAt !== null && w.resetsAt - now > DAY_MS ? rule.lookbackMs / 3_600_000 : rule.lookbackMs / 12 / 3_600_000;
  const burst = w.projected;
  if (w.pace) {
    const gap = Math.round(Math.abs(w.pace.slack));
    out.push(`Use now is ${usedPct(w.used)}; the pace line allows ${usedPct(w.pace.allowance / 100)} by now, so it is ${gap} ${gap === 1 ? 'point' : 'points'} ${w.pace.slack >= 0 ? 'under' : 'over'} it.`);
  }
  if (burst !== null && w.ratePerHour !== null && w.ratePerHour > 0) {
    out.push(
      `Short-burst forecast ${usedPct(burst)}: the last ${Number.isInteger(lookbackH) ? lookbackH : lookbackH.toFixed(1)} hours used ${(w.ratePerHour * 100).toFixed(1)} points an hour, and carried to the reset${w.resetsAt !== null ? ` (${dateTime(w.resetsAt)})` : ''} that reaches ${usedPct(burst)}${w.limitAt !== null && (w.resetsAt === null || w.limitAt < w.resetsAt) ? `, running out ${dateTime(w.limitAt)}` : ''}. A burst can overstate the week; the pace line is the steadier signal.`,
    );
  }
  if (w.holdsP2 || w.holdsP3) {
    const reads = w.holdsP2 ? w.releaseReadsP2 : w.releaseReadsP3;
    const on = w.holdsP2 ? rule.p2At : rule.p3At;
    const release = Number((on * rule.releaseAtFraction).toFixed(1));
    out.push(
      `Optimus is holding ${w.holdsP2 ? 'P2 and P3 (background and low-priority)' : 'P3 (low-priority)'} work on this account. The short-burst forecast reached ${on}%${burst !== null ? ` and is now ${usedPct(burst)}` : ''}. This hold does not touch P0 and P1. It lifts after ${rule.releaseReads} usage readings in a row put the forecast under ${release}% (${reads} of ${rule.releaseReads} so far). New use raises the forecast again, so this is not a promise of when it lifts.`,
    );
    if (q.nextReadAt !== null) out.push(`Usage is read about every ${Math.round((q.nextReadAt - (q.observedAt ?? q.nextReadAt)) / 60_000)} minutes; the next reading is due about ${dateTime(q.nextReadAt)}, and held work is checked again then.`);
  }
  return out;
}

function windowName(label: string): { name: string; weekly: boolean; order: number } {
  const l = label.toLowerCase();
  if (/^(7d|week|weekly|seven)/.test(l)) return { name: 'this week', weekly: true, order: 0 };
  if (/^5h|five/.test(l)) return { name: '5-hour window', weekly: false, order: 1 };
  if (/^(30d|month)/.test(l)) return { name: 'this month', weekly: false, order: 0.5 };
  if (/^(1d|24h|day)/.test(l)) return { name: 'today', weekly: false, order: 0.8 };
  return { name: `${label} window`, weekly: false, order: 2 };
}

/** Where a reading comes from, in short lines: what it is and when it was read, and on which machines (by name). */
function accountWhere(q: NonNullable<PolicyStats['quota']>, machines: readonly MachineRef[]): string[] {
  return [
    `Account quota, ${q.observedAt ? `read ${ago(Date.now() - q.observedAt)} ago` : 'not read yet'}, reported by Cloudroom`,
    q.machines.length ? `Read on ${machineNames(q.machines, machines)}` : null,
  ].filter((x): x is string => !!x);
}

/** One row per account window (counted once however many lanes spend it), then local and token lanes. */
export function accountRows(snap: StatusSnapshot, machines: readonly MachineRef[] = []): AccountRow[] {
  const now = snap.generatedAt; // the snapshot's own time, so a row says what the data said when it was taken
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
        // The words say the true forecast; only the drawn bar is capped.
        const projected = w.projected;
        const drawn = projected !== null ? Math.min(1.2, projected) : null;
        // The use is said once, in `left`: the state says how it stands, not the number again.
        let state = w.used >= 0.9 ? 'Nearly used up' : 'Room left';
        let tone: Tone = w.used >= 0.9 ? 'warn' : 'quiet';
        // The forecast only when it says something new: not the same number again.
        let left = [`${usedPct(w.used)} used`, ...(w.pace ? [`pace line ${usedPct(w.pace.allowance / 100)}`] : []), ...(projected !== null && usedPct(projected) !== usedPct(w.used) ? [`short-burst forecast ${usedPct(projected)} by the reset`] : [])].join(' · ');
        let reset = w.resetsAt ? `Resets ${at(w.resetsAt)}` : 'Reset time unknown';
        let known = true;
        if (q.state === 'stale') {
          // An old reading is not today's use: say how old it is.
          state = 'Reading out of date';
          const read = `${q.observedAt ? ago(Date.now() - q.observedAt) : 'long'} ago`;
          left = w.used > 0 ? `Use now unknown; it was at ${usedPct(w.used)} ${read}` : `Use now unknown; last read ${read}`;
          known = false;
        } else if (w.noUseRecorded) {
          state = 'No use recorded';
          left = 'No use recorded';
          reset = 'Reset moves with each read';
          known = false;
        } else if (w.holdsP2 || w.holdsP3) {
          state = `Holding ${w.holdsP2 ? 'background and low-priority' : 'low-priority'} work (short-burst forecast)`;
          tone = 'warn';
        } else if (projected !== null && projected >= 1 && w.limitAt !== null && (w.resetsAt === null || w.limitAt < w.resetsAt)) {
          state = `Runs out ${dateTime(w.limitAt)} if the last hours' pace continues`;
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
        const who = accountWords(q.provider, machines);
        const row: AccountRow = {
          key,
          group: q.provider,
          who: q.email && !who.includes(q.email) ? `${who} · ${q.email}` : who,
          window: `${w.model ? `${modelLabel(w.model)}, ` : ''}${wn.name}`,
          name: `${who}${w.model ? ` ${modelLabel(w.model)}` : ''} ${wn.name}`,
          lines: [...accountWhere(q, machines), ...(q.state === 'stale' ? ['Using the token budget meanwhile'] : q.throttled ? ['The provider paused usage checks'] : [])],
          sub: '',
          kind: 'window',
          used: known ? w.used : 0,
          forecast: known ? drawn : null,
          pace: known ? pace : null,
          left,
          reset,
          state,
          tone,
          known,
          weekly: wn.weekly,
          order: wn.order,
          notes: known && q.state === 'ok' && (w.holdsP2 || w.holdsP3 || (projected !== null && projected >= 1)) ? windowNotes(q, w, now) : [],
        };
        seen.set(key, row);
        rows.push(row);
      }
    }
  }
  for (const r of rows) {
    const provider = r.key.split('|')[0]!;
    const lanes = lanesOf.get(provider) ?? [];
    if (lanes.length) r.lines.push(`Used by ${lanes.length > 3 ? `${lanes.slice(0, 3).join(', ')} and ${lanes.length - 3} more` : lanes.join(', ')}`);
  }
  rows.sort((a, b) => a.key.split('|')[0]!.localeCompare(b.key.split('|')[0]!) || a.order - b.order);
  for (const p of snap.policies) {
    if (!p.policy.enabled || (p.poolKind === 'account' && p.quota && p.quota.state !== 'unavailable' && p.quota.windows.length)) continue;
    // A harness's catch-all lane is a route: its models count against their sources, set in Settings.
    if (p.poolKind === 'unverified' && isRoute(p.policy)) continue;
    rows.push(laneRow(p, machines));
  }
  for (const r of rows) r.sub = r.lines.join(' · ');
  return rows;
}

function slotCapacity(p: PolicyStats): { left: string; state: string; tone: Tone } {
  const max = p.policy.max_concurrent;
  if (p.openSlots === 0 && p.urgentOnlySlots === 0) {
    return { left: `${p.active} of ${max} slots busy`, state: 'All slots busy', tone: 'warn' };
  }
  const sharedCap = max - p.policy.reserved_slots;
  const kept = p.urgentOnlySlots;
  const left = `${p.sharedBusy} of ${sharedCap} shared slots busy${kept > 0 ? ` · ${kept} free ${kept === 1 ? 'slot' : 'slots'} kept for Urgent` : ''}`;
  if (p.openSlots === 0) return { left, state: 'Urgent only', tone: 'warn' };
  if (p.holdKind === 'interval') return { left, state: 'Room; next start in a few seconds', tone: 'ok' };
  if (!p.admits[1]) return { left, state: `Holding: ${p.holdReason ?? 'held'}`, tone: 'warn' };
  if (p.admits.every(Boolean)) return { left, state: 'Room to spare', tone: 'ok' };
  // admits[2] is Background, admits[3] Low.
  const held = !p.admits[2] ? ' · Background and Low held' : !p.admits[3] ? ' · Low held' : '';
  return { left, state: 'Room for Normal work' + held, tone: 'ok' };
}

function laneRow(p: PolicyStats, machines: readonly MachineRef[]): AccountRow {
  const busy = p.active;
  const max = p.policy.max_concurrent;
  const base = { key: p.policy.id, group: p.policy.id, who: p.policy.display_name, window: null, name: p.policy.display_name, forecast: null, pace: null, weekly: false, order: 9, known: true, notes: [] as string[] };
  // An account it could not read: no measured use to show, and no token-budget 0% in its place.
  if (p.poolKind === 'account' && p.quota)
    return {
      ...base,
      lines: accountWhere(p.quota, machines),
      sub: '',
      kind: 'window',
      used: 0,
      known: false,
      left: 'Usage unknown',
      reset: 'Reset time unknown',
      state: p.quota.state === 'stale' ? 'Reading out of date' : `Not read${p.quota.error ? `: ${p.quota.error}` : ''}`,
      tone: 'warn',
    };
  if (p.poolKind === 'unverified')
    return { ...base, lines: ['Account unknown, so it runs only when someone picks it'], sub: '', kind: 'unverified', used: max ? busy / max : 0, left: `${busy} of ${max} slots busy`, reset: 'Never used as a fallback', state: 'Say which account in Settings', tone: 'warn', slots: { busy, max } };
  const cap = slotCapacity(p);
  if (p.poolKind === 'local')
    return { ...base, lines: ['Your own machine · starts counted by Optimus, not account quota'], sub: '', kind: 'slots', used: max ? busy / max : 0, left: cap.left, reset: 'Always available', state: cap.state, tone: cap.tone, slots: { busy, max, kept: p.urgentOnlySlots } };
  return {
    ...base,
    // The bar shows the budget; the slot sentence goes under the name, so a budget with room is not
    // read as a slot open to every tier.
    lines: [p.budgetNote ?? 'Its own token budget', cap.left],
    sub: '',
    kind: 'tokens',
    used: p.utilization,
    left: `${usedPct(p.utilization)} of its budget`,
    reset: `${Math.round(p.policy.window_seconds / 3600)}-hour window`,
    state: cap.state,
    tone: cap.tone,
  };
}

const TONE_RANK: Record<Tone, number> = { bad: 3, warn: 2, ok: 1, quiet: 0 };

/** One account (or lane) as one row: its windows together, the one that binds first drawn. */
export interface AccountCard {
  key: string;
  who: string;
  /** The row drawn as the bar: the window in the worst state, then the fullest. */
  main: AccountRow;
  /** Its use, said once: each window's use, in one line. */
  usage: string;
  reset: string;
  state: string;
  tone: Tone;
  /** The secondary lines, shown under Details. */
  details: string[];
  /** Forecast and hold sentences, shown with the bar. */
  notes: string[];
}

export function accountCards(rows: AccountRow[]): AccountCard[] {
  const groups = new Map<string, AccountRow[]>();
  for (const r of rows) groups.set(r.group, [...(groups.get(r.group) ?? []), r]);
  return [...groups.entries()].map(([key, rs]) => {
    const main = [...rs].sort((a, b) => TONE_RANK[b.tone] - TONE_RANK[a.tone] || Number(b.known) - Number(a.known) || b.used - a.used)[0]!;
    const usage = rs.length === 1 || !rs[0]!.window ? main.left : rs.map((r) => `${r.window!.charAt(0).toUpperCase()}${r.window!.slice(1)}: ${r === main || !r.known ? r.left : `${usedPct(r.used)} used`}`).join(' · ');
    const details = [...new Set(rs.flatMap((r) => r.lines))];
    const notes = [...new Set(rs.flatMap((r) => r.notes))];
    return { key, who: main.who, main, usage, reset: main.reset, state: main.state, tone: main.tone, details, notes };
  });
}

function AccountCardRow({ c }: { c: AccountCard }) {
  const r = c.main;
  const details = useDetails(c.who, c.details);
  return (
    <li className="op-pool">
      <div className="op-pool-name">
        <div className="op-h3 op-acc-who">{c.who}</div>
      </div>
      <div className="op-pool-bar">
        {r.slots ? (
          <div className="op-slots" role="img" aria-label={r.left}>
            {Array.from({ length: Math.max(1, Math.min(r.slots.max, 16)) }, (_, i) => (
              <span key={i} className={`op-slot${i < r.slots!.busy ? ' op-on' : i >= r.slots!.max - (r.slots!.kept ?? 0) ? ' op-kept' : ''}`} />
            ))}
          </div>
        ) : r.known ? (
          <UsageBar used={r.used} forecast={r.forecast} pace={r.pace} label={`${r.name}: ${r.left}`} />
        ) : (
          <div className="op-bar op-bar-unknown" role="img" aria-label={`${r.name}: ${r.left}`} />
        )}
        <div className="op-bar-foot">
          <span>{c.usage}</span>
          <span>{c.reset}</span>
        </div>
        {c.notes.length ? (
          <div className="op-pool-notes">
            {c.notes.map((n) => (
              <p key={n} className="op-small">
                {n}
              </p>
            ))}
          </div>
        ) : null}
      </div>
      <div className="op-pool-side">
        <div className={`op-pool-state op-tone-${c.tone}`}>{c.state}</div>
        {details.button}
      </div>
      {details.panel}
    </li>
  );
}

export function headline(snap: StatusSnapshot, rows: AccountRow[], pending: number): { status: string; tone: Tone; title: string; lead: string } {
  const { running, waiting } = snap.totals;
  const bad = rows.find((r) => r.tone === 'bad');
  // An account it couldn't read isn't ahead of pace: only measured use is.
  const warn = rows.find((r) => r.tone === 'warn' && r.kind === 'window' && r.known);
  const status = bad ? `${bad.name}: ${bad.state.charAt(0).toLowerCase()}${bad.state.slice(1)}` : warn ? `Ahead of pace on ${warn.name}` : 'On pace';
  const tone: Tone = bad ? 'bad' : warn ? 'warn' : 'ok';
  const title =
    running === 0 && waiting === 0
      ? 'Nothing is running right now.'
      : `${count(running, 'thread')} running.${waiting ? ` ${waiting === 1 ? '1 is' : `${waiting} are`} waiting.` : ' Nothing is waiting.'}`;
  const weekly = rows.filter((r) => r.kind === 'window' && r.weekly && r.known).sort((a, b) => b.used - a.used);
  const busiest = weekly[0];
  const parts: string[] = [];
  if (busiest) {
    const acct = busiest.name.replace(/ this week$/, '');
    parts.push(
      `${acct} is the busiest account this week at ${usedPct(busiest.used)}${busiest.forecast !== null ? `, and at this pace it ends the week near ${usedPct(Math.min(busiest.forecast, 1.5))}` : ''}.`,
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
  const ask = useAsk();
  const machines = useMachineRefs();
  const snap = status.data;
  if (!snap) return <main className="op-main">{status.error ? <ErrorNote error={`Couldn't load: ${status.error}`} /> : <Loading lines={5} />}</main>;
  const rows = accountRows(snap, machines ?? []);
  const proposals = pending.data?.changes ?? [];
  const h = headline(snap, rows, proposals.length);
  return (
    <main className="op-main" data-testid="optimus-overview">
      <ErrorNote error={status.error ? `Last refresh failed: ${status.error}` : null} />
      <WhatsNewPanel />
      <section className="op-hero">
        <div className="op-hero-text">
          <p className={`op-status op-tone-${h.tone}`}>
            <span className="op-dot" style={{ background: h.tone === 'ok' ? 'var(--op-ok-dot)' : h.tone === 'warn' ? 'var(--op-warn)' : 'var(--op-bad)' }} aria-hidden="true" />
            {h.status}
          </p>
          <h1 className="op-h1">{h.title}</h1>
          <p className="op-lead">{h.lead}</p>
        </div>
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
        {rows.length === 0 ? (
          <p className="op-empty">No accounts or lanes yet. They appear once a thread runs or Optimus reads an account.</p>
        ) : (
          <ul className="op-acc-list" aria-labelledby="op-acc-h">
            {accountCards(rows).map((c) => (
              <AccountCardRow key={c.key} c={c} />
            ))}
          </ul>
        )}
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
        <div className="op-h3 op-ellipsis">{shortTitle(t.title) ?? 'Untitled thread'}</div>
        <div className="op-small">
          {t.preset ? `${t.preset} preset · ` : ''}
          {t.stuck ? 'Stuck, not waiting for capacity · ' : t.retry ? 'Switch refused, asking again · ' : ''}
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
  no_lane: 'No model to move to',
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
