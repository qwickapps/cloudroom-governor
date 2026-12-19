// A replay simulator: a week of agent work against provider accounts with 5-hour and 7-day
// usage windows, run through the real GovernorCore (SQLite, admission, pace line, lanes,
// preemption, hard stops). Cloudroom is played by SimCloud: it keeps the account windows, runs
// turns, refuses work once a window is used up (failing the turns in flight, as a rate limit
// does), and switches a thread's provider when the governor asks.

import Database from 'better-sqlite3';
import { GovernorCore, type CloudroomPort, type TokenCounters } from '../../src/core/governor.js';
import { upsertPolicy } from '../../src/core/policies.js';
import type { QuotaReading } from '../../src/core/quota.js';
import { runMigrations, seedPolicies } from '../../src/core/schema.js';
import type { TurnActivity } from '../../src/core/stall.js';
import { updateSettings } from '../../src/core/settings.js';

export const STEP = 5 * 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface WindowSpec {
  label: string;
  lengthMs: number;
  /** Points of this window one running thread uses per step. */
  perStep: number;
}

export interface ProviderSpec {
  id: string;
  defaultModel: string;
  /** Account windows; none for a lane with no account limit (a local model). */
  windows: WindowSpec[];
  /** Points per step of each window used outside the governor (another machine on the same account). */
  outsidePerStep?: Record<string, number>;
}

export interface ThreadSpec {
  id: string;
  kind: 'agent' | 'loop' | 'director' | 'user';
  provider: string;
  model: string;
  /** Steps per turn. */
  turnSteps: number;
  /** Steps between the end of one turn and wanting the next (0: always busy). */
  idleSteps: number;
}

export interface Scenario {
  providers: ProviderSpec[];
  threads: ThreadSpec[];
  days: number;
}

export type Mode = 'none' | 'static' | 'full';

interface WindowState extends WindowSpec {
  used: number;
  resetsAt: number;
}

interface SimThread extends ThreadSpec {
  state: 'idle' | 'held' | 'running';
  wantAt: number;
  askAt: number;
  left: number;
  done: number;
  tokens: number;
  startedAt: number;
}

export interface Result {
  mode: Mode;
  /** Steps of work in turns that finished: productive throughput. */
  completedSteps: number;
  completedByTier: Record<string, number>;
  completedByProvider: Record<string, number>;
  /** Steps of work in turns cut off by a refusal or a stop. */
  lostSteps: number;
  /** Turns the provider refused or killed because a window was used up. */
  refusals: number;
  /** Steps during which a provider window sat at 100% (work wanted, none allowed). */
  exhaustedSteps: Record<string, number>;
  /** For each 7-day window: day (from its start) it first reached 100%, or null. */
  weekFullOnDay: Record<string, number | null>;
  /** Each provider's 7-day window use just before its reset. */
  weekUsedAtReset: Record<string, number>;
  /** Most and mean wait of the Director's turns, minutes. */
  directorMaxWaitMin: number;
  directorMeanWaitMin: number;
  /** Most use any window reached, per provider. */
  peak: Record<string, number>;
  moves: number;
}

class SimCloud implements CloudroomPort {
  windows = new Map<string, WindowState[]>();
  threads = new Map<string, SimThread>();
  stopped: string[] = [];
  constructor(
    readonly scenario: Scenario,
    readonly clock: { t: number },
  ) {
    for (const p of scenario.providers) {
      this.windows.set(
        p.id,
        p.windows.map((w) => ({ ...w, used: 0, resetsAt: clock.t + w.lengthMs })),
      );
    }
  }
  full(provider: string): WindowState | undefined {
    return (this.windows.get(provider) ?? []).find((w) => w.used >= 100);
  }
  async stopThread(threadId: string): Promise<void> {
    this.stopped.push(threadId);
  }
  async sendMessage(threadId: string): Promise<void> {
    const t = this.threads.get(threadId);
    if (t && t.state === 'idle') t.wantAt = Math.min(t.wantAt, this.clock.t);
  }
  async threadStatus(threadId: string): Promise<string | null> {
    const t = this.threads.get(threadId);
    return t ? (t.state === 'running' ? 'active' : 'idle') : null;
  }
  async tokenCounters(threadId: string): Promise<TokenCounters | null> {
    const t = this.threads.get(threadId);
    return t ? { total: t.tokens, cached: 0 } : null;
  }
  async usageLimits(): Promise<Record<string, QuotaReading>> {
    const out: Record<string, QuotaReading> = {};
    for (const [id, ws] of this.windows) {
      if (!ws.length) continue;
      out[id] = { status: 'ok', windows: ws.map((w) => ({ label: w.label, usedPercent: Math.min(100, Math.round(w.used * 10) / 10), resetsAt: w.resetsAt })) };
    }
    return out;
  }
  async providers(): Promise<string[]> {
    return this.scenario.providers.map((p) => p.id);
  }
  async updateThread(threadId: string, providerId: string, model: string | null): Promise<void> {
    const t = this.threads.get(threadId)!;
    if (t.state === 'running') throw new Error('thread is busy');
    t.provider = providerId;
    t.model = model ?? this.scenario.providers.find((p) => p.id === providerId)!.defaultModel;
  }
  async recheck(): Promise<void> {}
  async retryTurn(): Promise<void> {}
  async compactThread(): Promise<void> {}
  private progressSeq = 0;
  /** Simulated turns always make progress: the replay measures pacing, not stalls. */
  async turnActivity(): Promise<TurnActivity> {
    return { progressSeq: ++this.progressSeq, progressAt: this.clock.t, watchdog: null };
  }
  async turnWaitingOn(): Promise<string | null> {
    return null;
  }
  async threadGoal(): Promise<string | null> {
    return null;
  }
  async latestTurnRequestId(): Promise<string | null> {
    return null;
  }
  async restartTurn(): Promise<string | null> {
    return null;
  }
}

const TIER: Record<ThreadSpec['kind'], string> = { director: 'P0', user: 'P1', agent: 'P2', loop: 'P3' };

export async function replay(
  scenario: Scenario,
  mode: Mode,
  opts: { fallbacks?: Record<string, string>; trace?: (line: string) => void; traceFrom?: number; traceTo?: number; settings?: Record<string, unknown> } = {},
): Promise<Result> {
  const start = Date.UTC(2026, 11, 14, 0, 0, 0);
  const clock = { t: start };
  const cloud = new SimCloud(scenario, clock);
  let core: GovernorCore | null = null;
  if (mode !== 'none') {
    const db = new Database(':memory:');
    runMigrations(db);
    seedPolicies(db, start);
    core = new GovernorCore(db, cloud, { now: () => clock.t });
    for (const [id, fallbacks] of Object.entries(opts.fallbacks ?? {})) upsertPolicy(db, { id, fallbacks }, start);
    updateSettings(db, { quota_poll_ms: STEP, missing_grace_ms: 0 });
    if (mode === 'static') {
      // The governor without this change's pacing: slots, tiers, budget thresholds and the hard
      // stop on account usage, but no pace line, projection holds, daily caps or lanes.
      updateSettings(db, {
        pace_line_enabled: false,
        pace_p3_at_pct: 1000,
        pace_p2_at_pct: 1000,
        account_day_cap_pct: 100,
        thread_day_cap_pct: 100,
        reroute_enabled: false,
      });
    }
    if (opts.settings) updateSettings(db, opts.settings);
  }
  for (const spec of scenario.threads) {
    cloud.threads.set(spec.id, { ...spec, state: 'idle', wantAt: start, askAt: start, left: 0, done: 0, tokens: 0, startedAt: 0 });
  }

  const r: Result = {
    mode,
    completedSteps: 0,
    completedByTier: {},
    completedByProvider: {},
    lostSteps: 0,
    refusals: 0,
    exhaustedSteps: {},
    weekFullOnDay: {},
    weekUsedAtReset: {},
    directorMaxWaitMin: 0,
    directorMeanWaitMin: 0,
    peak: {},
    moves: 0,
  };
  const directorWaits: number[] = [];
  const end = start + scenario.days * DAY;

  const fail = async (t: SimThread, w: WindowState) => {
    r.refusals++;
    r.lostSteps += t.done;
    t.state = 'idle';
    t.done = 0;
    t.left = 0;
    // The work is still wanted since it was first asked for (the wait keeps counting).
    if (core) {
      core.rateLimited(t.id, [{ status: 'blocked', resetsAtMs: w.resetsAt }]);
      await core.threadEnded(t.id, 'thread failed');
    }
  };

  while (clock.t < end) {
    clock.t += STEP;
    // Windows reset on time.
    for (const [id, ws] of cloud.windows) {
      for (const w of ws) {
        if (clock.t >= w.resetsAt) {
          if (w.lengthMs >= 2 * DAY) r.weekUsedAtReset[id] = w.used;
          w.used = 0;
          w.resetsAt += w.lengthMs;
        }
      }
    }
    // Use from outside the governor (it shows only in the account's readings).
    for (const p of scenario.providers) {
      for (const w of cloud.windows.get(p.id) ?? []) w.used = Math.min(100, w.used + (p.outsidePerStep?.[w.label] ?? 0));
    }
    // Turns in flight.
    for (const t of cloud.threads.values()) {
      if (t.state !== 'running') continue;
      // A stop the governor asked for (preemption or hard stop) ends the turn early.
      const si = cloud.stopped.indexOf(t.id);
      if (si >= 0) {
        cloud.stopped.splice(si, 1);
        r.lostSteps += t.done;
        t.state = 'idle';
        t.done = 0;
        t.wantAt = clock.t;
        if (core) await core.threadEnded(t.id, 'thread idle');
        continue;
      }
      const full = cloud.full(t.provider);
      if (full) {
        await fail(t, full);
        continue;
      }
      for (const w of cloud.windows.get(t.provider) ?? []) w.used = Math.min(100, w.used + w.perStep);
      t.tokens += 20_000;
      t.done++;
      t.left--;
      if (t.left <= 0) {
        r.completedSteps += t.done;
        r.completedByTier[TIER[t.kind]] = (r.completedByTier[TIER[t.kind]] ?? 0) + t.done;
        r.completedByProvider[t.provider] = (r.completedByProvider[t.provider] ?? 0) + t.done;
        if (t.kind === 'director') directorWaits.push((t.startedAt - t.wantAt) / 60_000);
        t.state = 'idle';
        t.done = 0;
        t.wantAt = clock.t + t.idleSteps * STEP;
        if (core) await core.threadEnded(t.id, 'thread idle');
      }
    }
    cloud.stopped.length = 0;
    if (core) await core.tick();
    // New turns, and held ones asking again.
    for (const t of cloud.threads.values()) {
      if (t.state === 'running') continue;
      if (t.state === 'idle' && clock.t < t.wantAt) continue;
      if (t.state === 'held' && clock.t < t.askAt) continue;
      if (t.state === 'idle') t.state = 'held';
      let go = true;
      if (core) {
        const before = t.provider;
        const d = await core.decide({
          threadId: t.id,
          attempt: 'start-turn',
          providerId: t.provider,
          model: t.model,
          fromComposer: t.kind === 'user',
          initiator: t.kind === 'user' ? 'user' : 'agent',
          title: t.id,
          projectId: 'sim',
          parentThreadId: t.kind === 'agent' ? 'lead' : null,
          originPluginId: t.kind === 'director' ? 'director' : t.kind === 'loop' ? 'automations' : null,
          metadata: null,
        });
        if (t.provider !== before) r.moves++;
        if (d.action === 'wait') {
          go = false;
          t.askAt = Math.max(clock.t + STEP, d.sendAt ?? 0);
        }
      }
      if (!go) continue;
      t.state = 'running';
      t.startedAt = clock.t;
      t.left = t.turnSteps;
      t.done = 0;
      const full = cloud.full(t.provider);
      if (full) await fail(t, full);
    }
    if (opts.trace && ((clock.t - start) % (6 * HOUR) === 0 || (opts.traceFrom !== undefined && clock.t - start >= opts.traceFrom * DAY && clock.t - start <= (opts.traceTo ?? 0) * DAY))) {
      const run = (p: string) => [...cloud.threads.values()].filter((t) => t.state === 'running' && t.provider === p).length;
      const held = [...cloud.threads.values()].filter((t) => t.state === 'held').map((t) => t.id).join(',');
      const ws = [...cloud.windows].map(([id, w]) => `${id}:${w.map((x) => `${x.label}=${x.used.toFixed(1)}`).join('/')} run=${run(id)}`).join(' | ');
      const reasons = core ? (core.db.prepare(`SELECT thread_id, reason FROM waiters`).all() as { thread_id: string; reason: string }[]).map((w) => `${w.thread_id}:${w.reason.slice(0, 70)}`).join(' ; ') : '';
      opts.trace(`d${((clock.t - start) / DAY).toFixed(2)} ${ws} local=${run('acp-hermes-lead')} held=[${held}] ${reasons}`);
    }
    // Bookkeeping.
    for (const [id, ws] of cloud.windows) {
      for (const w of ws) {
        r.peak[id] = Math.max(r.peak[id] ?? 0, w.used);
        if (w.used >= 100) {
          const key = `${id} ${w.label}`;
          opts.trace?.(`FULL d${((clock.t - start) / DAY).toFixed(3)} ${key} running=${[...cloud.threads.values()].filter((t) => t.state === 'running' && t.provider === id).map((t) => `${t.id}(${t.left})`).join(',')}`);
          r.exhaustedSteps[key] = (r.exhaustedSteps[key] ?? 0) + 1;
          if (w.lengthMs >= 2 * DAY && r.weekFullOnDay[id] === undefined) {
            r.weekFullOnDay[id] = Math.round(((clock.t - (w.resetsAt - w.lengthMs)) / DAY) * 10) / 10;
          }
        }
      }
    }
  }
  for (const [id, ws] of cloud.windows) {
    for (const w of ws) if (w.lengthMs >= 2 * DAY && r.weekUsedAtReset[id] === undefined) r.weekUsedAtReset[id] = w.used;
    if (r.weekFullOnDay[id] === undefined && ws.some((w) => w.lengthMs >= 2 * DAY)) r.weekFullOnDay[id] = null;
  }
  // A Director turn still waiting at the end counts with its wait so far.
  for (const t of cloud.threads.values()) {
    if (t.kind !== 'director') continue;
    if (t.state === 'running') directorWaits.push((t.startedAt - t.wantAt) / 60_000);
    else if (clock.t >= t.wantAt) directorWaits.push((clock.t - t.wantAt) / 60_000);
  }
  r.directorMaxWaitMin = directorWaits.length ? Math.max(...directorWaits) : Infinity;
  r.directorMeanWaitMin = directorWaits.length ? directorWaits.reduce((a, b) => a + b, 0) / directorWaits.length : Infinity;
  return r;
}

/**
 * The fleet in miniature: six agent leads on Claude Code, two automation loops on Codex, the
 * Director on Claude Code and a person chatting now and then. Demand is about four times what
 * the Claude Code account can carry in a week.
 */
export function fleetWeek(opts: { local?: boolean; outside?: boolean } = {}): Scenario {
  const providers: ProviderSpec[] = [
    {
      id: 'claude-code',
      defaultModel: 'opus',
      windows: [
        { label: '5h', lengthMs: 5 * HOUR, perStep: 1.2 }, // 14.4 points an hour per running thread
        { label: '7d', lengthMs: 7 * DAY, perStep: 0.06 }, // 17 points a day per running thread
      ],
      // Another machine on the same Claude account: 3 points of the week a day, 1 of each 5h an hour.
      ...(opts.outside ? { outsidePerStep: { '5h': 1 / 12, '7d': 3 / 288 } } : {}),
    },
    {
      id: 'codex',
      defaultModel: 'gpt-5',
      windows: [
        { label: '5h', lengthMs: 5 * HOUR, perStep: 0.8 },
        { label: '7d', lengthMs: 7 * DAY, perStep: 0.04 },
      ],
    },
  ];
  if (opts.local) providers.push({ id: 'acp-hermes-lead', defaultModel: 'qwen4-think', windows: [] });
  const threads: ThreadSpec[] = [];
  for (let i = 1; i <= 6; i++) threads.push({ id: `lead-${i}`, kind: 'agent', provider: 'claude-code', model: 'opus', turnSteps: 6, idleSteps: 0 });
  for (let i = 1; i <= 2; i++) threads.push({ id: `loop-${i}`, kind: 'loop', provider: 'codex', model: 'gpt-5', turnSteps: 4, idleSteps: 2 });
  threads.push({ id: 'director', kind: 'director', provider: 'claude-code', model: 'opus', turnSteps: 2, idleSteps: 10 });
  threads.push({ id: 'raaj', kind: 'user', provider: 'claude-code', model: 'opus', turnSteps: 2, idleSteps: 46 });
  return { providers, threads, days: 7 };
}
