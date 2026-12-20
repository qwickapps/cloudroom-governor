// A replay simulator: a week of agent work against provider accounts with 5-hour and 7-day
// usage windows, run through the real GovernorCore (SQLite, admission, pace line, lanes,
// preemption, hard stops). Cloudroom is played by SimCloud: it keeps the account windows, runs
// turns, refuses work once a window is used up (failing the turns in flight, as a rate limit
// does), and switches a thread's provider when the governor asks.

import Database from 'better-sqlite3';
import { GovernorCore, type CloudroomPort, type DispatchInput, type RateLimitWindow, type TokenCounters } from '../../src/core/governor.js';
import { upsertPolicy } from '../../src/core/policies.js';
import type { PolicyInput } from '../../src/core/types.js';
import type { QuotaReading } from '../../src/core/quota.js';
import type { CatalogModel } from '../../src/core/presets.js';
import type { FailedTurn } from '../../src/core/recovery.js';
import { runMigrations, seedPolicies, type DB } from '../../src/core/schema.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';
import type { TurnActivity } from '../../src/core/stall.js';
import { type GovernorSettings, updateSettings } from '../../src/core/settings.js';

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
  /** Its provider and model were picked by hand: the governor never moves it. */
  pinned?: boolean;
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
  /** Moves the governor made, by the provider moved to. */
  routed: Record<string, number>;
  /** Threads the governor moved at least once. */
  routedThreads: string[];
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
    // As Cloudroom does: an idle-session pick needs the harness and the model together.
    if (!model) throw new Error('HTTP 400: An idle-session model pick needs a harness and model and cannot resend.');
    t.provider = providerId;
    t.model = model;
  }
  async models(providerId: string): Promise<CatalogModel[]> {
    const p = this.scenario.providers.find((x) => x.id === providerId);
    return p ? [{ model: p.defaultModel, isDefault: true }] : [];
  }
  /** Every provider's default model is on the (one) machine, with every permission mode. */
  async threadCatalog(_threadId: string, providers: string[]): Promise<Map<string, CatalogModel[]>> {
    const out = new Map<string, CatalogModel[]>();
    for (const id of providers) {
      const p = this.scenario.providers.find((x) => x.id === id);
      if (p) out.set(id, [{ model: p.defaultModel, isDefault: true, permissionModes: ['accept-edits', 'auto', 'full'] }]);
    }
    return out;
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
  opts: { fallbacks?: Record<string, string>; policies?: PolicyInput[]; trace?: (line: string) => void; traceFrom?: number; traceTo?: number; settings?: Record<string, unknown> } = {},
): Promise<Result> {
  const start = Date.UTC(2026, 11, 14, 0, 0, 0);
  const clock = { t: start };
  const cloud = new SimCloud(scenario, clock);
  let core: GovernorCore | null = null;
  if (mode !== 'none') {
    const db = new Database(':memory:');
    runMigrations(db);
    seedPolicies(db, start, TEST_POLICIES);
    core = new GovernorCore(db, cloud, { now: () => clock.t });
    for (const [id, fallbacks] of Object.entries(opts.fallbacks ?? {})) upsertPolicy(db, { id, fallbacks }, start);
    for (const p of opts.policies ?? []) upsertPolicy(db, p, start);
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
    routed: {},
    routedThreads: [],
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
          pinned: t.pinned ?? false,
        });
        if (t.provider !== before) {
          r.moves++;
          r.routed[t.provider] = (r.routed[t.provider] ?? 0) + 1;
          if (!r.routedThreads.includes(t.id)) r.routedThreads.push(t.id);
        }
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

// ---------------------------------------------------------------- recovery replay
//
// RecoveryWorld plays Cloudroom for the recovery replay: threads whose turns make progress, fail,
// stall or wait quietly, step by step on a fake clock, through the real GovernorCore. Its queue
// does what Cloudroom's is documented to do: a message (new, a retry, a restart, a carry-on
// message) is sent through the dispatch checkpoint at its sendAt; a held one is asked again at the
// sendAt the governor gave or when the governor asks for a recheck. Failures arrive as
// `turn.failed` then `thread.failed`, as the plugin hears them; a stop ends the turn at once and
// its events arrive on the next step, after anything Cloudroom dispatched meanwhile. After every
// step the world checks the governor's books against what is really running.

/** One step of the recovery replay. */
export const TICK = 30_000;

const DEFAULT_MODEL: Record<string, string> = { 'claude-code': 'opus', codex: 'gpt-5', opencode: 'qwen3-coder-30b' };

export interface WorldThreadSpec {
  id: string;
  kind: 'agent' | 'director' | 'user' | 'loop';
  provider: string;
  model: string;
  /** The provider and model were picked for this thread: the governor never moves it. */
  pinned?: boolean;
  /** Always has more work: after a turn ends normally the next message is queued at once. */
  busy?: boolean;
  /** Cloudroom's own idle watchdog stops this thread's quiet turns after this long (provider-turn-idle). */
  cloudIdleStopMs?: number;
  /**
   * How a stop of this thread's turn is reported, on the next step: `manual-stop` (the default),
   * `provider-turn-idle` (Cloudroom's idle watchdog stopped the same turn at the same time), or
   * `none` (only the idle).
   */
  stopReport?: 'manual-stop' | 'provider-turn-idle' | 'none';
}

export type Source = 'new' | 'retry' | 'restart' | 'message';

/** What a running turn does in one step. */
export type Outcome =
  | { kind: 'progress' }
  | { kind: 'done' }
  | { kind: 'fail'; category?: string | null; httpStatus?: number | null; resetsAt?: number; copies?: number; lateCopy?: boolean }
  | { kind: 'quiet'; waitingOn?: string; openItem?: string }
  | { kind: 'stuck' };

export interface WorldTurn {
  requestId: string;
  attemptNumber: number;
  startedAt: number;
  provider: string;
  source: Source;
  /** Steps this turn has run. */
  steps: number;
  /** The newest progress (ms). */
  progressAt: number;
  /** What the turn is quietly waiting on now, if anything. */
  waitingOn: string | null;
  openItem: { id: string; kind: string; startedAt: number } | null;
}

interface Queued {
  requestId: string;
  attemptNumber: number;
  sendAt: number;
  source: Source;
  held: boolean;
}

export interface WorldThread extends WorldThreadSpec {
  status: 'idle' | 'active' | 'error';
  turn: WorldTurn | null;
  queue: Queued[];
  seq: number;
  progressAt: number;
  tokens: number;
  lastRequestId: string | null;
  messages: number;
}

export interface StartRecord {
  at: number;
  threadId: string;
  kind: WorldThreadSpec['kind'];
  provider: string;
  requestId: string;
  source: Source;
  /** The governor held the provider as down when this turn started. */
  down: boolean;
  /** This turn is the one try of a provider back from a pause. */
  trial: boolean;
}

export interface FailureRecord {
  at: number;
  threadId: string;
  requestId: string;
  attemptNumber: number;
  category: string | null;
  interruptionReason: string | null;
  provider: string;
}

/** recovery_attempts actions that end the handling of a failure or stall. */
export const TERMINAL_ACTIONS = ['retry', 'restart', 'escalated', 'left', 'gone', 'superseded', 'off'];

/** A small seeded PRNG, so the governor's jitter varies but every run is the same. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class RecoveryWorld implements CloudroomPort {
  readonly start = Date.UTC(2026, 11, 14, 9, 0, 0);
  readonly clock = { t: this.start };
  readonly db: DB;
  readonly core: GovernorCore;
  readonly threads = new Map<string, WorldThread>();
  /** What a running turn does this step (called once a step per running turn). */
  behave: (t: WorldThread, turn: WorldTurn, w: RecoveryWorld) => Outcome = (_t, turn) => (turn.steps >= 4 ? { kind: 'done' } : { kind: 'progress' });

  readonly starts: StartRecord[] = [];
  readonly failures: FailureRecord[] = [];
  readonly retries: { at: number; threadId: string; turnRequestId: string; sendAt: number; queuedAs: string }[] = [];
  readonly restarts: { at: number; threadId: string; turnRequestId: string | null; queuedAs: string }[] = [];
  readonly stops: { at: number; threadId: string; requestId: string }[] = [];
  readonly sent: { at: number; threadId: string; text: string }[] = [];
  readonly turnFailedCalls: { at: number; requestId: string }[] = [];
  /** Starts per step: [step time, provider, count]. */
  readonly startsPerTick = new Map<number, Map<string, number>>();
  readonly violations: string[] = [];
  steps = 0;

  private pending: { at: number; run: () => Promise<void> }[] = [];
  private rechecked = false;
  private reqAttempt = new Map<string, number>();
  readonly providerIds: string[];

  constructor(specs: WorldThreadSpec[], opts: { settings?: Partial<GovernorSettings>; seed?: number; providers?: string[] } = {}) {
    this.db = new Database(':memory:');
    runMigrations(this.db);
    seedPolicies(this.db, this.start, TEST_POLICIES);
    this.core = new GovernorCore(this.db, this, { now: () => this.clock.t }, () => undefined, seeded(opts.seed ?? 7));
    this.providerIds = opts.providers ?? ['claude-code', 'codex', 'opencode'];
    // Only the seeded policies: a policy added for the opencode provider would cap the local lane too.
    updateSettings(this.db, { auto_policies: false, ...opts.settings });
    for (const spec of specs) {
      this.threads.set(spec.id, { ...spec, status: 'idle', turn: null, queue: [], seq: 0, progressAt: this.start, tokens: 0, lastRequestId: null, messages: 0 });
      if (spec.busy) this.want(spec.id);
    }
  }

  get now(): number {
    return this.clock.t;
  }

  thread(id: string): WorldThread {
    const t = this.threads.get(id);
    if (!t) throw new Error(`no thread ${id}`);
    return t;
  }

  /** Queue a new message on the thread (work for it to do). */
  want(id: string): void {
    const t = this.thread(id);
    this.enqueue(t, { requestId: `${id}-m${++t.messages}`, attemptNumber: 1, sendAt: this.now, source: 'new', held: false });
  }

  /** A person stops the thread's running turn (Cloudroom reports a manual stop). */
  async personStops(id: string): Promise<void> {
    const t = this.thread(id);
    const turn = t.turn;
    if (!turn) return;
    this.endTurnNow(t, 'idle');
    await this.failedEvents(t, turn, { category: null, interruptionReason: 'manual-stop' }, 1);
    await this.core.threadEnded(id, 'thread idle');
  }

  /** Run `n` steps. */
  async run(n: number): Promise<void> {
    for (let i = 0; i < n; i++) await this.step();
  }

  async runMinutes(min: number): Promise<void> {
    await this.run(Math.round((min * 60_000) / TICK));
  }

  /** One step: late events, running turns, the governor's control loop, the queue, then the checks. */
  async step(): Promise<void> {
    this.clock.t += TICK;
    this.steps++;
    const due = this.pending.filter((e) => e.at <= this.now);
    this.pending = this.pending.filter((e) => e.at > this.now);
    for (const e of due) await e.run();

    for (const t of this.threads.values()) {
      const turn = t.turn;
      if (!turn) continue;
      turn.steps++;
      const o = this.behave(t, turn, this);
      turn.waitingOn = null;
      if (o.kind === 'progress' || o.kind === 'done') {
        this.progress(t, turn);
        turn.openItem = null;
        if (o.kind === 'done') {
          this.endTurnNow(t, 'idle');
          await this.core.threadEnded(t.id, 'thread idle');
          if (t.busy) this.want(t.id);
        }
      } else if (o.kind === 'fail') {
        this.endTurnNow(t, 'error');
        await this.failedEvents(t, turn, o, o.copies ?? 1, o.resetsAt);
        await this.core.threadEnded(t.id, 'thread failed');
        if (o.lateCopy) this.later(() => this.failedEvents(t, turn, o, 1, o.resetsAt));
      } else if (o.kind === 'quiet') {
        turn.waitingOn = o.waitingOn ?? null;
        if (o.openItem && !turn.openItem) {
          // The step starts with a progress event of its own, then nothing until it completes.
          this.progress(t, turn);
          turn.openItem = { id: `${turn.requestId}-item`, kind: o.openItem, startedAt: this.now };
        }
      } else if (t.cloudIdleStopMs !== undefined && this.now - turn.progressAt >= t.cloudIdleStopMs) {
        // Cloudroom's own idle watchdog stops the quiet turn.
        this.endTurnNow(t, 'error');
        await this.failedEvents(t, turn, { category: null, interruptionReason: 'provider-turn-idle' }, 1);
        await this.core.threadEnded(t.id, 'thread failed');
      }
    }

    await this.core.tick();
    await this.drain();
    this.check();
  }

  private progress(t: WorldThread, turn: WorldTurn): void {
    t.seq++;
    t.progressAt = this.now;
    turn.progressAt = this.now;
    t.tokens += 1000;
  }

  private later(run: () => Promise<void>): void {
    this.pending.push({ at: this.now + TICK, run });
  }

  private endTurnNow(t: WorldThread, status: 'idle' | 'error'): void {
    if (t.turn) t.lastRequestId = t.turn.requestId;
    t.turn = null;
    t.status = status;
  }

  private async failedEvents(
    t: WorldThread,
    turn: WorldTurn,
    o: { category?: string | null; httpStatus?: number | null; interruptionReason?: string | null },
    copies: number,
    resetsAt?: number,
  ): Promise<void> {
    const f: FailedTurn = {
      threadId: t.id,
      requestId: turn.requestId,
      category: o.category ?? null,
      httpStatus: o.httpStatus ?? null,
      inputAccepted: false,
      attemptNumber: turn.attemptNumber,
      interruptionReason: o.interruptionReason ?? null,
      turnStartedBeforeBoot: false,
    };
    if (!this.failures.some((x) => x.requestId === f.requestId)) {
      this.failures.push({ at: this.now, threadId: t.id, requestId: f.requestId, attemptNumber: f.attemptNumber, category: f.category, interruptionReason: f.interruptionReason, provider: turn.provider });
    }
    const windows: RateLimitWindow[] = resetsAt !== undefined ? [{ status: 'blocked', resetsAtMs: resetsAt }] : [];
    for (let i = 0; i < copies; i++) {
      this.turnFailedCalls.push({ at: this.now, requestId: f.requestId });
      await this.core.turnFailed(f, windows);
    }
  }

  private enqueue(t: WorldThread, q: Queued): void {
    this.reqAttempt.set(q.requestId, q.attemptNumber);
    t.queue.push(q);
  }

  private input(t: WorldThread, q: Queued): DispatchInput {
    const person = t.kind === 'user';
    return {
      threadId: t.id,
      attempt: 'start-turn',
      providerId: t.provider,
      model: t.model,
      fromComposer: person && q.source === 'new',
      initiator: person && q.source === 'new' ? 'user' : 'agent',
      title: t.id,
      projectId: 'sim',
      parentThreadId: t.kind === 'agent' ? 'lead' : null,
      originPluginId: t.kind === 'director' ? 'director' : t.kind === 'loop' ? 'automations' : null,
      metadata: null,
      pinned: t.pinned ?? false,
    };
  }

  /** Send due messages through the checkpoint; held ones are asked again on a recheck. */
  private async drain(): Promise<void> {
    const recheck = this.rechecked;
    this.rechecked = false;
    for (const t of this.threads.values()) {
      if (t.turn) continue;
      const q = t.queue[0];
      if (!q) continue;
      if (q.sendAt > this.now && !(q.held && recheck)) continue;
      const d = await this.core.decide(this.input(t, q));
      if (d.action === 'wait') {
        q.held = true;
        q.sendAt = d.sendAt ?? Number.POSITIVE_INFINITY;
        continue;
      }
      t.queue.shift();
      this.startTurn(t, q);
    }
  }

  private startTurn(t: WorldThread, q: Queued): void {
    const agentWork = !(t.kind === 'user' && q.source === 'new');
    const down = this.core.providerOutage(t.provider, this.now) !== null;
    const h = this.db.prepare(`SELECT opened, trial_thread, trial_until FROM provider_health WHERE provider = ?`).get(t.provider) as
      | { opened: number; trial_thread: string | null; trial_until: number }
      | undefined;
    const trial = !!h && h.opened > 0 && h.trial_thread === t.id && h.trial_until > this.now;
    if (agentWork && down) this.violation(`${t.id}: agent turn started on ${t.provider} while it is down`);
    if (agentWork && h && h.opened > 0 && h.trial_thread !== null && h.trial_thread !== t.id && h.trial_until > this.now) {
      this.violation(`${t.id}: agent turn started on ${t.provider} while ${h.trial_thread} is its one try`);
    }
    this.starts.push({ at: this.now, threadId: t.id, kind: t.kind, provider: t.provider, requestId: q.requestId, source: q.source, down, trial });
    const per = this.startsPerTick.get(this.now) ?? new Map<string, number>();
    per.set(t.provider, (per.get(t.provider) ?? 0) + 1);
    this.startsPerTick.set(this.now, per);
    t.seq++; // the turn's own start event
    t.progressAt = this.now;
    t.status = 'active';
    t.turn = { requestId: q.requestId, attemptNumber: q.attemptNumber, startedAt: this.now, provider: t.provider, source: q.source, steps: 0, progressAt: this.now, waitingOn: null, openItem: null };
  }

  private violation(m: string): void {
    this.violations.push(`step ${this.steps} (+${(this.now - this.start) / 60_000} min): ${m}`);
  }

  /** The invariants, after every step. */
  check(): void {
    // Slots never exceed a policy's cap.
    for (const r of this.db
      .prepare(`SELECT p.id, p.max_concurrent AS cap, COUNT(lp.thread_id) AS n FROM policies p LEFT JOIN lease_policies lp ON lp.policy_id = p.id GROUP BY p.id`)
      .all() as { id: string; cap: number; n: number }[]) {
      if (r.n > r.cap) this.violation(`${r.id}: ${r.n} slots taken, cap ${r.cap}`);
    }
    const leases = this.db.prepare(`SELECT thread_id, status FROM leases`).all() as { thread_id: string; status: string }[];
    const byThread = new Map<string, number>();
    for (const l of leases) byThread.set(l.thread_id, (byThread.get(l.thread_id) ?? 0) + 1);
    for (const [id, n] of byThread) if (n > 1) this.violation(`${id} holds ${n} leases`);
    // No lease without a running turn (a thread being preempted keeps its slot until it stops).
    for (const l of leases) {
      const t = this.threads.get(l.thread_id);
      if (l.status !== 'preempting' && !t?.turn) this.violation(`lease of ${l.thread_id} with no running turn`);
    }
    // Every running turn holds a lease of its own.
    for (const t of this.threads.values()) {
      if (t.turn && byThread.get(t.id) !== 1) this.violation(`${t.id} runs without a lease`);
    }
    const orphans = (this.db.prepare(`SELECT COUNT(*) AS n FROM lease_policies WHERE thread_id NOT IN (SELECT thread_id FROM leases)`).get() as { n: number }).n;
    if (orphans) this.violation(`${orphans} lease_policies rows without a lease`);
    // Each failed request is retried at most once.
    const seen = new Set<string>();
    for (const r of this.retries) {
      if (seen.has(r.turnRequestId)) this.violation(`${r.turnRequestId} retried twice`);
      seen.add(r.turnRequestId);
    }
    // Retries per policy within any hour stay under the storm limit.
    const s = this.core.settings();
    for (const r of this.db
      .prepare(`SELECT policy_id, COUNT(*) AS n FROM recovery_attempts WHERE action IN ('retry', 'restart') AND at > ? GROUP BY policy_id`)
      .all(this.now - 3_600_000) as { policy_id: string; n: number }[]) {
      if (r.n > s.recovery_storm_limit) this.violation(`${r.n} retries and restarts on ${r.policy_id} in an hour (limit ${s.recovery_storm_limit})`);
    }
    for (const m of this.bookMismatches()) this.violation(m);
  }

  /** Events and recovery_attempts rows that disagree. */
  bookMismatches(): string[] {
    const count = (sql: string) => (this.db.prepare(sql).get() as { n: number }).n;
    const ev = (kind: string) => count(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = '${kind}'`);
    const failures = `request_id NOT LIKE 'stall:%'`;
    const stalls = `request_id LIKE 'stall:%'`;
    const pairs: [string, number, number][] = [
      ['retry_scheduled', ev('retry_scheduled'), count(`SELECT COUNT(*) AS n FROM recovery_attempts WHERE ${failures} AND action = 'retry'`)],
      ['recovery_escalated', ev('recovery_escalated'), count(`SELECT COUNT(*) AS n FROM recovery_attempts WHERE ${failures} AND action = 'escalated'`)],
      ['stall_restarted', ev('stall_restarted'), count(`SELECT COUNT(*) AS n FROM recovery_attempts WHERE ${stalls} AND action = 'restart'`)],
      ['stall_escalated', ev('stall_escalated'), count(`SELECT COUNT(*) AS n FROM recovery_attempts WHERE ${stalls} AND action = 'escalated'`)],
      ['stall_left', ev('stall_left'), count(`SELECT COUNT(*) AS n FROM recovery_attempts WHERE ${stalls} AND action = 'left'`)],
      [
        'director_stalled',
        ev('director_stalled'),
        count(`SELECT COUNT(*) AS n FROM recovery_attempts r JOIN thread_class c ON c.thread_id = r.thread_id WHERE r.${stalls} AND c.role = 'director'`),
      ],
      ['retryTurn calls', this.retries.length, count(`SELECT COUNT(*) AS n FROM recovery_attempts WHERE ${failures} AND action = 'retry'`)],
    ];
    return pairs.filter(([, a, b]) => a !== b).map(([k, a, b]) => `${k}: ${a} events or calls, ${b} recovery_attempts rows`);
  }

  /** recovery_attempts rows left in a state that isn't an outcome. */
  unfinished(): { request_id: string; action: string }[] {
    const marks = TERMINAL_ACTIONS.map(() => '?').join(',');
    return this.db.prepare(`SELECT request_id, action FROM recovery_attempts WHERE action NOT IN (${marks})`).all(...TERMINAL_ACTIONS) as { request_id: string; action: string }[];
  }

  attempts(where = '1 = 1'): { request_id: string; thread_id: string; policy_id: string | null; attempt: number; failure: string; action: string; due_at: number | null; at: number; detail: string }[] {
    return this.db.prepare(`SELECT * FROM recovery_attempts WHERE ${where} ORDER BY at, request_id`).all() as never;
  }

  events(kind: string): { thread_id: string | null; priority: number | null; detail: string | null; at: number }[] {
    return this.db.prepare(`SELECT thread_id, priority, detail, at FROM governor_events WHERE kind = ? ORDER BY id`).all(kind) as never;
  }

  lease(id: string): { acquired_at: number; status: string } | undefined {
    return this.db.prepare(`SELECT acquired_at, status FROM leases WHERE thread_id = ?`).get(id) as never;
  }

  // ------------------------------------------------------------ CloudroomPort

  async stopThread(threadId: string): Promise<void> {
    const t = this.thread(threadId);
    const turn = t.turn;
    if (!turn) return;
    this.stops.push({ at: this.now, threadId, requestId: turn.requestId });
    // The turn stops now; its events reach the plugin on the next step, after anything queued
    // meanwhile (a restart) was dispatched.
    this.endTurnNow(t, 'idle');
    const report = t.stopReport ?? 'manual-stop';
    this.later(async () => {
      if (report !== 'none') await this.failedEvents(t, turn, { category: null, interruptionReason: report }, 1);
      await this.core.threadEnded(threadId, 'thread idle');
    });
  }
  async sendMessage(threadId: string, text: string): Promise<void> {
    const t = this.thread(threadId);
    this.sent.push({ at: this.now, threadId, text });
    this.enqueue(t, { requestId: `${threadId}-m${++t.messages}`, attemptNumber: 1, sendAt: this.now, source: 'message', held: false });
  }
  async threadStatus(threadId: string): Promise<string | null> {
    return this.threads.get(threadId)?.status ?? null;
  }
  async tokenCounters(threadId: string): Promise<TokenCounters | null> {
    const t = this.threads.get(threadId);
    return t ? { total: t.tokens, cached: 0 } : null;
  }
  async usageLimits(): Promise<Record<string, QuotaReading>> {
    return {};
  }
  async providers(): Promise<string[]> {
    return this.providerIds;
  }
  async updateThread(threadId: string, providerId: string, model: string | null): Promise<void> {
    const t = this.thread(threadId);
    if (t.turn) throw new Error('thread is busy');
    // As Cloudroom does: an idle-session pick needs the harness and the model together.
    if (!model) throw new Error('HTTP 400: An idle-session model pick needs a harness and model and cannot resend.');
    t.provider = providerId;
    t.model = model;
  }
  async models(providerId: string): Promise<CatalogModel[]> {
    const m = DEFAULT_MODEL[providerId];
    return m ? [{ model: m, isDefault: true }] : [];
  }
  async recheck(): Promise<void> {
    this.rechecked = true;
  }
  async retryTurn(threadId: string, turnRequestId: string, sendAt: number): Promise<void> {
    const t = this.thread(threadId);
    const attempt = (this.reqAttempt.get(turnRequestId) ?? 1) + 1;
    const queuedAs = `${turnRequestId.replace(/#\d+$/, '')}#${attempt}`;
    this.retries.push({ at: this.now, threadId, turnRequestId, sendAt, queuedAs });
    this.enqueue(t, { requestId: queuedAs, attemptNumber: attempt, sendAt, source: 'retry', held: false });
  }
  async compactThread(): Promise<void> {}
  async turnActivity(threadId: string): Promise<TurnActivity> {
    const t = this.thread(threadId);
    return { progressSeq: t.seq, progressAt: t.progressAt, watchdog: null, openItem: t.turn?.openItem ?? null };
  }
  async turnWaitingOn(threadId: string): Promise<string | null> {
    return this.threads.get(threadId)?.turn?.waitingOn ?? null;
  }
  async threadGoal(threadId: string): Promise<string | null> {
    return `finish the work of ${threadId}`;
  }
  async latestTurnRequestId(threadId: string): Promise<string | null> {
    const t = this.thread(threadId);
    return t.turn?.requestId ?? t.lastRequestId;
  }
  async restartTurn(threadId: string, turnRequestId: string | null, sendAt: number): Promise<string | null> {
    const t = this.thread(threadId);
    const base = turnRequestId ?? `${threadId}-picked`;
    const attempt = (this.reqAttempt.get(base) ?? 1) + 1;
    const queuedAs = `${base.replace(/#\d+$/, '')}#${attempt}`;
    this.restarts.push({ at: this.now, threadId, turnRequestId, queuedAs });
    this.enqueue(t, { requestId: queuedAs, attemptNumber: attempt, sendAt, source: 'restart', held: false });
    return queuedAs;
  }
}
