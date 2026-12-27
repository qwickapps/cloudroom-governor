import { keepPromptSize, keepSize, sizeFact, promptSize, recordRefusal, refusedTokens, sizeWhyNot } from './context.js';
import { VERSION } from '../version.js';
import { admit, allows, CAPACITY_HOLDS, holdKindFor, type Admission, type ModelLoad } from './admission.js';
import { laneOpen } from './insight.js';
import { classify, type ClassifyInput, ORIGIN_PRESETS } from './classify.js';
import { stepOpens, launchIntervalFactor } from './pace.js';
import { backoffMs, classifyFailure, countsAsOutage, type FailedTurn } from './recovery.js';
import {
  newWatch,
  observe,
  restartReason,
  resumeMessage,
  STALL_PROBE_MS,
  STALL_RECENT_MS,
  STALL_RESTART_WINDOW_MS,
  stallKey,
  isSilent, stallReason,
  type StallWatch,
  type TurnActivity,
} from './stall.js';
import { globMatch, listPolicies, matchPolicies, parseLanes, upsertPolicy, type Lane } from './policies.js';
import {
  accountDayBurn,
  levelFloor,
  quotaView,
  recordQuota,
  stepBudgetLevel,
  threadDayBurn,
  THROTTLED,
  type QuotaReading,
  type QuotaView,
} from './quota.js';
import type { DB } from './schema.js';
import { catalogKnown, defaultModel, getPreset, listPresets, laneFits, presetLanes, presetNeeds, recordCatalog, type CatalogModel, type Preset } from './presets.js';
import { effective, failureKind, HALF_LIFE_DAYS, MARGIN, MIN_EVIDENCE, recordCompleted, recordFailure, recordReport, statsFor, type ReportResult, type AutoLane, type SignalKind } from './auto.js';
import { accountPace, getSettings, updateSettings, type GovernorSettings } from './settings.js';
import { markUsed, openReset } from './resets.js';
import { accountWords, machineName, type MachineRef } from './machines.js';
import { providerLabel } from './labels.js';
import { blockWords, claimLane, closeLane, laneBlock, laneBlocks, monthlyReset, openLane, type BlockKind, type LaneBlock } from './blocks.js';
import { repointRemovedHarnesses } from './repoint.js';
import { getSource, isAcpProvider, noteSource, noteSourcesFor, sourceOf } from './upstreams.js';
import { effectiveReading, endKeyTurn, expireKeyTurns, getKey, keyStatus, keyTurns, listKeys, recordEstimatedSpend, startKeyTurn, type PaidKey } from './keys.js';
import { evaluateRoute, listRoutes, routeFor, stepMatches, type LaneRef, type Route, type RouteStep } from './routes.js';
import { judgeRoom, type HostPressure } from './hostload.js';
import type { EventKind, GovernorEvent, LeaseRow, ModelPolicy, Priority, Role, ThreadClassRow, WaiterRow } from './types.js';

export interface Clock {
  now(): number;
}
export const systemClock: Clock = { now: () => Date.now() };

/** What the governor needs from Cloudroom. The plugin server implements it with `bb.sdk`. */
/** A provider as Cloudroom shows it. */
/** One thread as Cloudroom's `threads.list` returns it (the fields Optimus reads). */
export interface ListedThread {
  id: string;
  title: string | null;
  titleFallback?: string | null;
  status: string;
  providerId: string;
  model?: string | null;
  projectId?: string | null;
  parentThreadId?: string | null;
  updatedAt?: number;
  archivedAt?: number | null;
  deletedAt?: number | null;
  queuedMessageCount?: number;
  dispatchingMessageCount?: number;
  lastActivityAt?: number | null;
  /** The machine its environment is on (Cloudroom's threads.list). */
  environmentHostId?: string | null;
}

export interface ProviderInfo {
  id: string;
  name: string;
  logoUrl: string | null;
  pluginId: string | null;
  /** Cloudroom's glyph for a provider without a logo. */
  glyph?: string | null;
  /** The logo's colour in light and dark mode, when the provider sets one. */
  tint?: { light: string; dark: string } | null;
  /** The permission modes the harness supports, when Cloudroom reports them. */
  modes?: string[] | null;
}

export interface CloudroomPort {
  /** Stop a thread's running turn (it keeps its history and can resume). */
  stopThread(threadId: string): Promise<void>;
  /** Send a thread a message; it goes through the dispatch checkpoint like any other. */
  sendMessage(threadId: string, text: string): Promise<void>;
  /** The thread's status (`active`, `idle`, `error`, ...), or null when it no longer exists. */
  threadStatus(threadId: string): Promise<string | null>;
  /** Only a thread GET counts messages claimed for dispatch separately from the queue. */
  waiterState?(threadId: string): Promise<{ queuedMessageCount: number; dispatchingMessageCount?: number }>;
  /**
   * The thread's cumulative token counters from its latest usage report (total, and the cached
   * input part of it), or null when the provider hasn't reported any.
   */
  tokenCounters(threadId: string): Promise<TokenCounters | null>;
  /**
   * Every provider account's usage windows (5h, weekly, model-only ...), keyed by provider id.
   * A provider that reports no usage is absent or unavailable.
   */
  usageLimits(hostId?: string | null, providerId?: string): Promise<Record<string, QuotaReading>>;
  /** Providers configured on the host and ready to run. */
  /** The ready providers of one machine, or Cloudroom's own answer when no machine is named. */
  providers(hostId?: string): Promise<string[]>;
  /** The connected machines, so each is read by itself. */
  providerHosts?(): Promise<{ id: string; name: string }[]>;
  /** Every provider the host knows, ready or not. A harness missing here was removed. */
  fleetProviders?(): Promise<Set<string> | null>;
  allProviders?(): Promise<string[]>;
  /** How Cloudroom shows each provider: its name, logo and the plugin that adds it. */
  providerInfo?(): Promise<ProviderInfo[]>;
  /** The thread that started this one, or null. */
  threadParent?(threadId: string): Promise<string | null>;
  /**
   * Switch an idle thread to another provider and model (Cloudroom's `threads.update` with
   * idleSessionOnly), so its next turn runs there. Throws when the thread is busy.
   */
  updateThread(threadId: string, providerId: string, model: string | null, effort?: string | null): Promise<void>;
  /** A provider's model catalog (models, vision, context window, efforts). Optional: without it, presets can't check needs. */
  threadCatalog?(threadId: string, providers: string[], hostId?: string | null): Promise<Map<string, CatalogModel[]>>;
  models?(providerId: string): Promise<CatalogModel[]>;
  /** Every thread that isn't archived, newest activity first (Cloudroom's `threads.list`). */
  listThreads?(status?: 'error'): Promise<ListedThread[]>;
  /** Re-read the thread and check for a live retry (by any plugin), a manual stop or a changed status. */
  recoveryPending?(threadId: string): Promise<boolean>;
  /** Ask Cloudroom to re-ask the dispatch checkpoint about every held message. */
  recheck(): Promise<void>;
  /**
   * Queue a failed turn to run again at `sendAt` (Cloudroom's `threads.retry`, by the failed
   * request's id). The retry goes through the dispatch checkpoint like any start. Cloudroom
   * continues a turn whose input the provider already took instead of re-sending it.
   */
  retryTurn(threadId: string, turnRequestId: string, sendAt: number, reason: string): Promise<void>;
  /** Compact a thread's context (Cloudroom's `threads.compact`). */
  compactThread(threadId: string): Promise<void>;
  /**
   * What a running turn has done lately, for the stall check: the thread's newest progress event
   * (items, output, token use, turn events), the newest time Cloudroom's own idle watchdog
   * (`system/provider-turn-watchdog`) fired on it, and its newest item that started without
   * completing (a tool call or command still running).
   */
  turnActivity(threadId: string): Promise<TurnActivity>;
  /**
   * How much room a machine has (memory, swap, load), or null when it can't be read. Null host:
   * the server's own machine. Optional: without it, no machine is ever held for room.
   */
  hostPressure?(hostId: string | null): Promise<HostPressure | null>;
  /** Tokens of context the thread's newest turn used (from Cloudroom's context-window usage events), or null when unknown. */
  contextUsage?(threadId: string): Promise<number | null>;
  /**
   * The request id (`client/turn/requested`) of the thread's newest turn, what `threads.retry`
   * takes as `turnRequestId`, or null when it can't be told.
   */
  latestTurnRequestId(threadId: string): Promise<string | null>;
  /**
   * Why a quiet turn may be waiting rather than stuck (a question or approval waiting for a
   * person, background agents, commands or workflows, its machine reconnecting), or null.
   */
  turnWaitingOn(threadId: string): Promise<string | null>;
  /** The thread's goal (its objective) while it has one that isn't complete, else null. */
  threadGoal(threadId: string): Promise<string | null>;
  /**
   * Queue a stopped turn to run again at `sendAt` (Cloudroom's `threads.retry`): the turn with
   * request id `turnRequestId`, or the one Cloudroom picks when it is null. It goes through the
   * dispatch checkpoint like any start. Answers the request id of the turn Cloudroom queued.
   */
  restartTurn(threadId: string, turnRequestId: string | null, sendAt: number, reason: string): Promise<string | null>;
}

export interface TokenCounters {
  total: number;
  /** Cached (cache-read) input tokens included in `total`. */
  cached: number;
}

/** One window of a rate-limited turn's report. */
export interface RateLimitWindow {
  status: string | null;
  resetsAtMs: number | null;
}

/** Where a policy's budget comes from right now, and how full it is. */
export interface BudgetState {
  source: 'account' | 'tokens';
  /** Why the token budget is used although the policy names a quota provider. */
  fallbackReason: string | null;
  utilization: number;
  /** Part of `utilization` reserved for threads started since the last account reading. */
  inflight?: number;
  /** The fullest window (in-flight reserve included), for the hard stop; `utilization` when not from the account. */
  peak?: number;
  quota: QuotaView | null;
  paceMaxPriority: Priority;
  paceReason: string | null;
  /** The account the budget is read from (the policy's own, or its provider when that reports usage). */
  quotaProvider?: string | null;
  /** A window at p0_stop_pct: nothing starts until it resets. */
  exhausted?: { reason: string; until: number | null } | null;
}

export interface DispatchInput extends ClassifyInput {
  threadId: string;
  attempt: 'start-turn' | 'join-turn';
  providerId: string;
  model: string | null;
  fromComposer: boolean;
  title: string | null;
  projectId: string | null;
  /** The provider or model was chosen explicitly for this message: never move it to another lane. */
  pinned?: boolean;
  /** Who sent the messages: a person (`user`), an agent, the system, or a mix. */
  initiator?: 'user' | 'agent' | 'system' | 'mixed' | null;
  /** The machine the thread runs on (Cloudroom's host id), for the account its usage is read from. */
  hostId?: string | null;
  /** The thread's permission mode (accept-edits, auto, full): a lane must support it to take the thread. */
  permissionMode?: string | null;
  /** New input only, estimated as characters / 4 at the dispatch boundary. */
  messageTokens?: number;
}

export type Decision = { action: 'proceed' } | { action: 'wait'; reason: string; sendAt?: number | null };

/** Tries of a signed-out thread, one each time the pause on its lane ends. */
const SIGN_IN_TRIES = 24;
/** Prefix on every reason the queued-message card shows. */
export const REASON_PREFIX = 'Optimus';

/** The longest wait reason Cloudroom takes: a longer one fails the message. */
export const MAX_WAIT_REASON = 200;

/**
 * A wait reason cut to fit Cloudroom (a string length of at most MAX_WAIT_REASON, counted as
 * JavaScript counts it, so a character outside the basic plane counts 2), at a word where it can,
 * ending in "…", never splitting a character. The full reason stays in the waiter row, the log
 * and threads.explain.
 */
export function clipReason(text: string, max = MAX_WAIT_REASON): string {
  if (text.length <= max) return text;
  let cut = '';
  for (const ch of text) {
    if (cut.length + ch.length > max - 1) break;
    cut += ch;
  }
  const space = cut.lastIndexOf(' ');
  return `${(space >= max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const TERMINAL = new Set(['idle', 'error']);

/** thread_class.source of a row made by giving a thread a preset before the governor saw it start. */
const UNCLASSIFIED = 'not seen yet';

/**
 * A policy's own token cap in words, for when its account can't be read: Optimus's own limit, its
 * size and window, and that it isn't the provider's: "Optimus's own token cap of 20.00M per 5 h,
 * not GitHub Copilot's".
 */
function tokenCapWords(policy: ModelPolicy, account: string): string {
  const n = policy.window_token_budget;
  const size = n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
  const h = policy.window_seconds / 3600;
  const per = Number.isInteger(h) ? `${h} h` : `${Math.round(policy.window_seconds / 60)} min`;
  return `Optimus's own token cap of ${size} per ${per}, not ${providerLabel(account.split(/[@:]/)[0]!)}'s`;
}

/** A thread's pin and home lane, as a move by hand found them. */
export interface HandState {
  pinned: boolean;
  home: Lane | null;
}

export type PoolKind = 'account' | 'local' | 'tokens' | 'unverified';

const PERMISSION_MODES = ['accept-edits', 'auto', 'full'];

/**
 * Why a harness can't take a thread for its permission mode, or null when it can. Cloudroom narrows
 * a mode the new harness lacks to a narrower one, or refuses the move, so a lane must offer the
 * thread's own mode. A thread whose mode isn't known takes only a harness offering every mode.
 * Modes the machine didn't report are not checked.
 */
/** What a move refused because the thread's first turn hasn't run yet says (Cloudroom can't switch it until then). */
export const PENDING_SWITCH = "the thread hasn't started its first turn, and Cloudroom switches a thread only once it has";

/** A move Cloudroom refuses because the thread is busy or hasn't started: asking again soon changes nothing. */
function switchBusy(err: unknown): boolean {
  return /\b409\b|until the agent finishes|hasn't started its first turn/i.test(msg(err));
}

export function permissionWhy(modes: readonly string[] | null | undefined, mode: string | null): string | null {
  if (!modes?.length) return null;
  if (mode) return modes.includes(mode) ? null : `its harness does not support ${mode} permission`;
  return PERMISSION_MODES.every((m) => modes.includes(m)) ? null : `its harness supports only ${modes.join(' and ')} permission, and this thread’s mode isn’t known`;
}

/** An ACP runtime (Hermes, OpenCode, ...) or Pi: Cloudroom doesn't say which account it spends. */
export function isAcp(provider: string): boolean {
  return isAcpProvider(provider);
}

/** A running turn's reservation never drops below this share of a turn: turns often run long. */
export const RESERVATION_FLOOR = 0.25;

/** How long a moved thread may stay unasked and still hold its place; the replay checks every five minutes. */
const MOVED_GRACE_MS = 6 * 60_000;

/** How often a machine's room is read, and when a held thread asks again. */
export const ROOM_CHECK_MS = 30_000;
/** Where the last good provider read is kept, so a restart followed by a slow read is not "no providers". */
const PROVIDER_SNAPSHOT = 'provider_snapshot';
/** How long one control pass waits for the provider refresh before going on without it. */
const PROVIDER_WAIT_MS = 5_000;
const ROOM_WAIT = 'new work there starts once it has room';
const PACE_WAIT = 'threads there start one at a time, a minute apart';
/** While a machine is short of room, and for a while after, its starts go one at a time this far apart. */
export const ROOM_PACE_MS = 60_000;
const ROOM_DRAIN_MS = 15 * 60_000;
/** A failed turn still without an outcome after this long is reported: whatever was handling it was cut off. */
const UNFINISHED_MS = 3 * 60_000;
/** Two silent stalls of one model within this long close it, for this long at first, doubling to at most the last. */
const SILENT_WINDOW_MS = 2 * 3_600_000;
const SILENT_CLOSED_MS = 2 * 3_600_000;
const SILENT_CLOSED_MAX_MS = 8 * 3_600_000;
const silentPause = (strikes: number) => Math.min(SILENT_CLOSED_MAX_MS, SILENT_CLOSED_MS * 2 ** Math.max(0, strikes - 1));

export class GovernorCore {
  /** Machines short of room, by host id ('' for the server's own), and since when. */
  readonly busyHosts = new Map<string, { why: string; since: number }>();
  /** Machines whose room has been read since this start; when each last got room back; when each last started a turn while pacing. */
  private roomRead = new Set<string>();
  private roomBackAt = new Map<string, number>();
  private slowHosts = new Map<string, string>();
  private pacedStartAt = new Map<string, number>();
  private lastRoomCheck = 0;
  private lastPrune = 0;
  private waiterCursor = 0;
  private readonly startedAt: number;
  private readonly manualStops = new Set<string>();

  constructor(
    readonly db: DB,
    readonly port: CloudroomPort,
    readonly clock: Clock = systemClock,
    private readonly log: (level: 'info' | 'warn', msg: string) => void = () => undefined,
    /** Jitter source for retry waits (tests pass a fixed one). */
    private readonly rand: () => number = Math.random,
  ) {
    // A reload of this same build must not strand errors that were waiting for the ten-minute check.
    const key = `recovery_since:${VERSION}`;
    db.prepare('INSERT OR IGNORE INTO governor_settings (key, value) VALUES (?, ?)').run(key, String(clock.now()));
    this.startedAt = Number((db.prepare('SELECT value FROM governor_settings WHERE key = ?').get(key) as { value: string }).value);
    this.restoreProviders();
  }

  settings(): GovernorSettings {
    return getSettings(this.db);
  }

  // ---------------------------------------------------------------- dispatch checkpoint

  /**
   * Answer Cloudroom's `message.dispatch` checkpoint for one attempt.
   * Messages joining a running turn keep their slot, subject to prompt size.
   * Threads no policy governs still take the size and route checks.
   */
  async decide(input: DispatchInput): Promise<Decision> {
    // One decision at a time: the check of every matching policy and the taking of its slots are
    // one step, so starts arriving together (with awaits in between, such as a lane switch) can
    // never both pass a cap.
    const run = this.decisions.then(() => this.decideNow(input));
    this.decisions = run.catch(() => undefined);
    return run;
  }

  private decisions: Promise<unknown> = Promise.resolve();

  // ---------------------------------------------------------------- project routes and paid keys

  private routeOf(input: DispatchInput): Route | undefined {
    return routeFor(this.db, input.projectId ?? null, this.threadPreset(input.threadId));
  }

  private laneRef(lane: Lane, host: string | null): LaneRef {
    return { provider: lane.provider, model: lane.model, machine: host, source: this.laneSource(lane.provider, lane.model) === lane.provider && !sourceOf(lane.provider, lane.model) ? null : this.laneSource(lane.provider, lane.model) };
  }

  /** Whether routing may pick this lane for the thread: always outside a route, only a named lane inside an exclusive one. */
  routeAllows(input: DispatchInput, lane: Lane): boolean {
    const route = this.routeOf(input);
    if (!route || !route.exclusive) return true;
    const ref = this.laneRef(lane, input.hostId ?? null);
    return route.steps.some((s) => stepMatches(s, ref));
  }

  /** Fingerprints of the secret each slot holds right now (set by the plugin; Optimus never keeps the secret). */
  private keyFps = new Map<string, string | null>();
  setKeyFingerprints(fps: Map<string, string | null>): void {
    this.keyFps = fps;
  }

  /** The reading admission trusts for a key: live estimate, or the provider's reading plus spend since, for the secret that is set now. */
  readingOf(key: PaidKey, now: number) {
    return effectiveReading(this.db, key, now, this.keyFps);
  }

  /**
   * A harness (Pi, an ACP agent) sent no model runs whichever default it resolves next, and an earlier model proves nothing
   * about it. While a paid key or a pay-per-use source exists, what it would spend cannot be told, so it is held.
   */
  private modelUnknown(input: DispatchInput): boolean {
    if (input.model?.trim() || !(isAcpProvider(input.providerId) || input.providerId === 'pi')) return false;
    return listKeys(this.db).length > 0 || !!this.db.prepare(`SELECT 1 FROM upstreams WHERE kind = 'api' LIMIT 1`).get();
  }

  /** Whether a route or a paid key can decide this message: when that cannot be checked, the message must wait. */
  eligibilityGoverned(input: DispatchInput): boolean {
    if (this.harnessHold(input.providerId, input.hostId ?? null, this.clock.now(), this.settings())) return true;
    if (this.routeOf(input)) return true;
    if (this.modelUnknown(input)) return true;
    const src = this.laneSource(input.providerId, input.model);
    if (src && listKeys(this.db).some((k) => k.source === src)) return true;
    return !!src && getSource(this.db, src)?.kind === 'api';
  }

  /** Turns running now on a key (every lane it pays for, leased or not), other than the thread being admitted: each holds a reserve against its caps. */
  keyInflight(key: PaidKey, except?: string | null): number {
    return keyTurns(this.db, key.id, except);
  }

  private routeState(input: DispatchInput, step: RouteStep, priority: Priority, now: number, settings: GovernorSettings, presetLanesList: Lane[] | null): { capable: boolean; room: boolean; unknown: boolean; why: string | null } {
    const host = step.machine ?? input.hostId ?? null;
    const provider = step.provider;
    const modelBase = step.model === null ? null : step.model.replace(/\*$/, '');
    const prefix = step.model?.endsWith('*') ?? false;
    let capable = true;
    if (presetLanesList && provider) {
      capable = presetLanesList.some((l) => l.provider === provider && (l.model === null || modelBase === null || (prefix ? l.model.toLowerCase().startsWith(modelBase.toLowerCase()) : l.model.toLowerCase() === modelBase.toLowerCase())));
    }
    // A step is provably unavailable only when its provider is known not to be ready. A step Optimus cannot judge (no
    // provider named) is "unknown": it never blocks a normal step, but a paid or urgent-only step waits behind it.
    let room = provider !== null;
    const unknown = provider === null;
    if (provider && ((this.readyProviders && !this.readyProviders.has(provider)) || this.providerBlock({ provider, model: modelBase }, host, input.threadId, now, settings))) room = false;
    if (provider && room) {
      const policies = this.policiesFor(provider, modelBase && modelBase.length ? modelBase : null);
      // Launch pacing is a pause between starts, not a lack of room: the work still waits for this lane.
      room = policies.every((p) => {
        const hold = holdKindFor(admit(p, this.load(p, now, settings, host), now), priority);
        return hold === null || hold === 'interval';
      });
    }
    return { capable, room, unknown, why: null };
  }

  /** The source a lane is paid through: the source in a harness model's id, or the provider itself when it is native. */
  private laneSource(provider: string | null, model: string | null): string | null {
    if (!provider) return null;
    const src = sourceOf(provider, model) ?? provider;
    // Hermes ids ("openrouter:vendor/model") name the vendor after the router: the router is what the key pays for.
    return src.startsWith('custom:') || !src.includes(':') ? src : src.split(':')[0]!;
  }

  /**
   * The paid key that covers a lane for this thread, or why none does. The owner declares the mapping
   * (source, project, machine); Optimus cannot see which key a harness really uses. A key declared for
   * another project or machine is never borrowed (no fresh budget in another scope), and two keys that
   * could both pay make the mapping ambiguous. A lane with no key declared for its source is not a paid lane
   * here, unless its source is set to pay-per-use, in which case it has no budget mapped.
   */
  private keyFor(input: DispatchInput, lane: { provider: string | null; model: string | null; source?: string | null; machine?: string | null; key_id?: string | null; label?: string; loose?: boolean }): { key: PaidKey | null; block: string | null } {
    const src = lane.source ?? this.laneSource(lane.provider, lane.model?.replace(/\*$/, '') || null);
    const label = lane.label ?? src ?? 'this lane';
    const host = lane.machine ?? input.hostId ?? null;
    const project = input.projectId ?? null;
    // A key that is switched off still holds its source: turning it off must never lift its cap.
    const declared = src ? listKeys(this.db).filter((k) => k.source === src) : [];
    const live = declared.some((k) => k.enabled) ? declared.filter((k) => k.enabled) : declared;
    const here = live.filter((k) => (k.project === null || k.project === project) && (k.machine === null || k.machine === host));
    if (lane.key_id) {
      const named = getKey(this.db, lane.key_id);
      if (!named) return { key: null, block: `${label}: its budget key is missing` };
      if (src && !lane.loose && named.source !== src) return { key: null, block: `${named.label} pays for ${named.source}, not ${src}, so it cannot be this lane's budget` };
      if (named.project !== null && named.project !== project) return { key: null, block: `${named.label} is not for this project` };
      if (named.machine !== null && named.machine !== host) return { key: null, block: `${named.label} is not for this machine` };
      if (here.length > 1) return { key: null, block: `${label}: more than one key could pay for it (${here.map((k) => k.label).join(', ')}), so its budget is ambiguous` };
      return { key: named, block: null };
    }
    if (here.length === 1) return { key: here[0]!, block: null };
    if (here.length > 1) return { key: null, block: `${label}: more than one key could pay for it (${here.map((k) => k.label).join(', ')}), so its budget is ambiguous` };
    if (declared.length) return { key: null, block: `${label}: its paid key is declared for another project or machine, so there is no budget for this work` };
    const row = src ? getSource(this.db, src) : undefined;
    if (row?.kind === 'api') return { key: null, block: `${label}: it is pay-per-use and no budget key is mapped to ${src}` };
    return { key: null, block: null };
  }

  /** Whether a step spends money: urgent-only or last-resort, a named key, or a source with a key or declared pay-per-use. */
  private stepIsPaid(step: RouteStep): boolean {
    if (step.kind !== 'normal' || step.key_id) return true;
    // A harness step naming no model or source can route to any source behind it, paid ones included.
    if (!step.model && !step.source && step.provider && isAcpProvider(step.provider) && (listKeys(this.db).length > 0 || !!this.db.prepare(`SELECT 1 FROM upstreams WHERE kind = 'api' LIMIT 1`).get())) return true;
    const src = step.source ?? this.laneSource(step.provider, step.model?.replace(/\*$/, '') || null);
    if (!src) return false;
    return listKeys(this.db).some((k) => k.source === src) || getSource(this.db, src)?.kind === 'api';
  }

  private stepBudget(input: DispatchInput, step: RouteStep, now: number, settings: GovernorSettings): { permits: boolean; why?: string | null } {
    // A step that names no model or source cannot say which source its lane pays through (a harness like Pi routes many):
    // the named key is matched against the real lane when the message is gated.
    const { key, block } = this.keyFor(input, { ...step, loose: !step.model && !step.source });
    if (block) return { permits: false, why: block };
    if (!key) {
      // An emergency-only step is the owner's declared pay-per-use fallback: with no budget key behind a source that is
      // not known to be free, local or an account, Optimus cannot tell what it would spend, so it never starts it.
      const src = step.source ?? this.laneSource(step.provider, step.model?.replace(/\*$/, '') || null);
      const kind = src ? getSource(this.db, src)?.kind : undefined;
      if (step.kind === 'emergency-only' && (!kind || kind === 'api' || kind === 'unknown')) return { permits: false, why: `${step.label}: it can spend money and no budget key is mapped to ${src ?? 'it'}` };
      return { permits: true };
    }
    const status = keyStatus(key, this.readingOf(key, now), now, { inflight: this.keyInflight(key, input.threadId), staleMs: settings.quota_stale_ms });
    return { permits: status.admits, why: status.reason };
  }

  /** Whether an automatic move to this lane is allowed by its paid key (a lane with no key declared is unchanged). */
  keyAllows(input: DispatchInput, lane: Lane, now: number, settings: GovernorSettings): boolean {
    const src = this.laneSource(lane.provider, lane.model);
    if (!src || !listKeys(this.db).some((k) => k.source === src)) return true;
    const { key, block } = this.keyFor(input, { provider: lane.provider, model: lane.model });
    if (block || !key) return false;
    return keyStatus(key, this.readingOf(key, now), now, { inflight: this.keyInflight(key, input.threadId), staleMs: settings.quota_stale_ms }).admits;
  }

  /** Whether the account a step would run as is the one the owner named. Unknown or different never counts. */
  private stepIdentity(input: DispatchInput, step: RouteStep): { ok: boolean; why?: string | null } {
    if (!step.account) return { ok: true };
    const host = step.machine ?? input.hostId ?? null;
    const modelBase = step.model?.replace(/\*$/, '') || null;
    const policies = step.provider ? this.policiesFor(step.provider, modelBase) : [];
    if (policies.length === 0) return { ok: false, why: `${step.label}: no policy covers it, so the account it runs as can't be confirmed, and it must be ${step.account}` };
    const accounts = [...new Set(policies.map((p) => this.accountOf(p, host)).filter((a): a is string => !!a))];
    // An account last seen long ago is not confirmed: the machine may have signed in to another since.
    const seen = host && step.provider ? (this.db.prepare(`SELECT at FROM host_accounts WHERE provider = ? AND host = ?`).get(this.quotaProviderFor(policies[0]!) ?? step.provider, host) as { at: number } | undefined) : undefined;
    if (seen && this.clock.now() - seen.at > 12 * 3_600_000) return { ok: false, why: `${step.label}: the account on that machine was last confirmed over 12 hours ago, and it must be ${step.account}` };
    const found = accounts.length === 1 ? accounts[0]! : null;
    const unsure = found === null || /^[a-z0-9._-]+@host_/i.test(found) || found === `${step.provider}@${host}`;
    if (unsure) return { ok: false, why: `${step.label}: the account it runs as can't be confirmed${accounts.length > 1 ? ' (more than one account is reported)' : ''}, and it must be ${step.account}` };
    if (found.toLowerCase() !== step.account.toLowerCase()) return { ok: false, why: `${step.label}: it runs as a different account than ${step.account}` };
    return { ok: true };
  }

  private routeVeto(input: DispatchInput, priority: Priority, now: number, settings: GovernorSettings): string | null {
    const route = this.routeOf(input);
    if (!route) return null;
    const presetId = this.threadPreset(input.threadId);
    const preset = presetId ? (getPreset(this.db, presetId) ?? null) : null;
    const lanes = preset ? effective(this.db, preset, undefined, this.taskOf(input.threadId), now).map((a) => a.lane) : null;
    const lane: Lane = { provider: input.providerId, model: input.model };
    const verdict = evaluateRoute(route, {
      lane: this.laneRef(lane, input.hostId ?? null),
      urgent: priority === 0,
      state: (step) => this.routeState(input, step, priority, now, settings, lanes),
      budget: (step) => this.stepBudget(input, step, now, settings),
      paid: (step) => this.stepIsPaid(step),
      identity: (step) => this.stepIdentity(input, step),
    });
    if (verdict.action === 'allow') return null;
    if (verdict.action === 'outside') {
      return route.exclusive ? `${route.label}: ${input.providerId}${input.model ? `/${input.model}` : ''} is not on this route, and the route allows no other lane` : null;
    }
    return `${route.label}: ${verdict.reason}`;
  }

  /**
   * The paid key's say over a lane, whether or not the thread has a route: a lane whose source has a key declared
   * never starts without that key's budget (a stale, missing, ambiguous or spent key holds it, even for P0).
   */
  private paidGate(input: DispatchInput, now: number, settings: GovernorSettings): string | null {
    if (this.modelUnknown(input)) return `${input.providerId} has no model chosen yet, so Optimus cannot tell which source it would pay and holds it while a paid key or pay-per-use source exists`;
    const lane = { provider: input.providerId, model: input.model };
    const src = this.laneSource(lane.provider, lane.model);
    const ref = this.laneRef(lane, input.hostId ?? null);
    const named = [...new Set((this.routeOf(input)?.steps ?? []).filter((st) => stepMatches(st, ref)).map((st) => st.key_id).filter((k): k is string => !!k))];
    // A key a step names is always matched against the lane the message really runs on, even when that lane's own source
    // has no key: a key for another source can never stand in for it.
    if (!src || (named.length === 0 && !listKeys(this.db).some((k) => k.source === src))) return null;
    if (named.length > 1) return `more than one route step covers this lane with different budget keys (${named.join(', ')}), so its budget is ambiguous`;
    const { key, block } = this.keyFor(input, { ...lane, key_id: named[0] ?? null });
    if (block) return block;
    if (!key) return `no budget key covers ${src}`;
    if (key.reader === 'estimate' && this.policiesFor(lane.provider, lane.model).length === 0 && !((key.turn_reserve_usd ?? 0) > 0)) {
      return `${key.label}: this lane has no policy, so Optimus cannot count its tokens; give the key a turn reserve or add a policy`;
    }
    const st = keyStatus(key, this.readingOf(key, now), now, { inflight: this.keyInflight(key, input.threadId), staleMs: settings.quota_stale_ms });
    return st.admits ? null : st.reason;
  }

  /** What stops a message from starting on this lane: its project route, then its paid key. */
  private gate(input: DispatchInput, priority: Priority, now: number, settings: GovernorSettings): string | null {
    return this.routeVeto(input, priority, now, settings) ?? this.paidGate(input, now, settings);
  }

  /** Whether the thread's running turn already holds a reserve on the paid key this lane needs (true when the lane has no key). */
  private keyTurnCovers(input: DispatchInput): boolean {
    const src = this.laneSource(input.providerId, input.model);
    if (!src || !listKeys(this.db).some((k) => k.source === src)) return true;
    const turn = this.db.prepare(`SELECT key_id FROM key_turns WHERE thread_id = ?`).get(input.threadId) as { key_id: string } | undefined;
    return !!turn && getKey(this.db, turn.key_id)?.source === src;
  }

  /** A message was admitted on a keyed lane: its turn holds a reserve on the key until it ends. */
  private noteKeyTurn(input: DispatchInput, measured: boolean, now: number): void {
    this.manualStops.delete(input.threadId);
    keepSize(this.db, `__context_used:${input.threadId}`, promptSize(this.db, input.threadId));
    // An admission ends any reroute loop (the thread ran), and a run on another model ends its run of completed turns on this one.
    this.db.prepare(`DELETE FROM reroute_guard WHERE thread_id = ?`).run(input.threadId);
    this.db.prepare(`DELETE FROM thread_streaks WHERE thread_id = ? AND NOT (provider = ? AND model IS ?)`).run(input.threadId, input.providerId, input.model);
    // The model the thread was actually let run on: outcomes and reports belong to it, not to a later message that was only held.
    this.db.prepare(`INSERT OR REPLACE INTO last_admitted (thread_id, provider, model) VALUES (?, ?, ?)`).run(input.threadId, input.providerId, input.model);
    // A turn moving to another lane ends on the old one (its unseen end is counted now, never dropped).
    endKeyTurn(this.db, input.threadId, now);
    this.db
      .prepare(`INSERT OR REPLACE INTO turn_lanes (thread_id, provider, model, host_id, project_id) VALUES (?, ?, ?, ?, ?)`)
      .run(input.threadId, input.providerId, input.model, input.hostId ?? null, input.projectId ?? null);
    const lane = { provider: input.providerId, model: input.model };
    const src = this.laneSource(lane.provider, lane.model);
    if (!src || !listKeys(this.db).some((k) => k.source === src)) return;
    const ref = this.laneRef(lane, input.hostId ?? null);
    const named = (this.routeOf(input)?.steps ?? []).filter((st) => stepMatches(st, ref)).map((st) => st.key_id).find((k) => !!k);
    const { key } = this.keyFor(input, { ...lane, key_id: named ?? null });
    if (key) startKeyTurn(this.db, input.threadId, key.id, measured, now);
  }

  private routeHold(input: DispatchInput, priority: Priority, reason: string, now: number): Decision {
    this.event('held', { thread_id: input.threadId, priority, detail: reason });
    return { action: 'wait', reason: clipReason(`${REASON_PREFIX}: ${reason}`), sendAt: now + 60_000 };
  }
  /** Each thread's permission mode as its last message was dispatched (kept in memory only). */
  private permissionModes = new Map<string, string>();

  /** The thread's permission mode from its last dispatch since Optimus started, or null. */
  threadPermissionMode(threadId: string): string | null {
    return this.permissionModes.get(threadId) ?? null;
  }

  /** Refresh the whole conversation, adding only the new input. Rechecks do not add it twice. */
  private async measurePrompt(input: { threadId: string; messageTokens?: number }): Promise<boolean> {
    let used: number | null = null;
    try { used = await this.port.contextUsage?.(input.threadId) ?? null; } catch { return false; }
    if (used === null || !Number.isFinite(used) || used < 0) used = sizeFact(this.db, `__context_used:${input.threadId}`) ?? 0;
    if (input.messageTokens !== undefined) {
      keepSize(this.db, `__context_used:${input.threadId}`, used);
      keepPromptSize(this.db, input.threadId, used + Math.max(0, input.messageTokens));
    } else keepPromptSize(this.db, input.threadId, Math.max(used, promptSize(this.db, input.threadId)));
    return true;
  }

  private contextLimits = new Map<string, Map<string, number>>();

  private rememberContextLimits(threadId: string, catalog: Map<string, CatalogModel[]>): void {
    const limits = this.contextLimits.get(threadId) ?? new Map<string, number>();
    for (const [provider, models] of catalog) for (const model of models) {
      const key = `${provider}:${model.model}`;
      if (model.contextWindow && model.contextWindow > 0) limits.set(key, model.contextWindow);
      else limits.delete(key);
    }
    this.contextLimits.set(threadId, limits);
  }

  private sizeWhy(lane: Lane, threadId: string): string | null {
    const model = lane.model ?? defaultModel(this.db, lane.provider);
    return sizeWhyNot(this.db, lane, promptSize(this.db, threadId), this.contextLimits.get(threadId)?.get(`${lane.provider}:${model}`));
  }

  /** Static permission and availability are separate from size: a busy model can still fit. */
  private async sizeCandidates(input: DispatchInput, s: GovernorSettings): Promise<{ lane: Lane; usable: boolean; why: string | null }[]> {
    const current = { provider: input.providerId, model: input.model };
    if (input.pinned || this.handState(input.threadId).pinned || !s.reroute_enabled) return [{ lane: current, usable: true, why: null }];
    const presetId = this.threadPreset(input.threadId);
    const preset = presetId ? getPreset(this.db, presetId) : undefined;
    if (preset) {
      const catalog = await this.catalogForPreset(input.threadId, preset, input.hostId ?? null);
      return this.presetCandidates(preset, input.hostId ?? null, catalog, current, input.permissionMode ?? null, input.threadId)
        .filter(c => this.routeAllows(input, c.lane));
    }
    if (input.fromComposer || input.initiator === 'user') return [{ lane: current, usable: true, why: null }];
    const policies = this.policiesFor(current.provider, current.model);
    const lanes = [current, ...policies.flatMap(p => parseLanes(p.fallbacks)), ...parseLanes(s.spread_lanes)]
      .filter((l, i, all) => all.findIndex(x => sameLane(x, l)) === i && this.routeAllows(input, l));
    let catalog: Map<string, CatalogModel[]> | undefined;
    if (this.port.threadCatalog) {
      try { catalog = await this.port.threadCatalog(input.threadId, [...new Set(lanes.map(l => l.provider))], input.hostId ?? null); } catch { /* availability remains unverified */ }
    }
    if (catalog) this.rememberContextLimits(input.threadId, catalog);
    const out: { lane: Lane; usable: boolean; why: string | null }[] = [];
    for (const listed of lanes) {
      const models = catalog?.get(listed.provider)?.filter(m => !m.selectedOnly);
      const match = listed.model ? models?.find(m => m.model === listed.model) : models?.find(m => m.isDefault) ?? models?.[0];
      const lane = match ? { provider: listed.provider, model: match.model } : await this.concreteLane(listed) ?? listed;
      let why = this.laneKind(lane, input.hostId ?? null) === 'unverified' ? 'its account is unknown' : null;
      if (this.port.threadCatalog && !match) why = 'could not verify the model on this machine';
      if (match) why ??= permissionWhy(match.permissionModes, input.permissionMode ?? null);
      if (!this.port.threadCatalog && this.readyProviders && !this.readyProviders.has(lane.provider)) why = 'its provider is not ready';
      out.push({ lane, usable: !why, why });
    }
    return out;
  }

  /** Size is checked before leases, routing and joins; a refusal never closes a model for others. */
  private async sizeGate(input: DispatchInput, priority: Priority, now: number, s: GovernorSettings): Promise<Extract<Decision, { action: 'wait' }> | null> {
    const current = { provider: input.providerId, model: input.model };
    const tooBig = this.sizeWhy(current, input.threadId);
    if (!tooBig) return null;
    const guard = this.db.prepare('SELECT target, reason FROM reroute_guard WHERE thread_id = ?').get(input.threadId) as { target: string; reason: string | null } | undefined;
    if (guard?.reason === 'moved' && guard.target !== `${current.provider}:${current.model}`) {
      return { action: 'wait', reason: clipReason(`${REASON_PREFIX}: queued ${laneName(current)} is too small and cannot follow the move to ${guard.target}; remove it and send it again`), sendAt: now + 60_000 };
    }
    const candidates = await this.sizeCandidates(input, s);
    const fits = candidates.filter(c => !this.sizeWhy(c.lane, input.threadId));
    this.removeWaiter(input.threadId);
    if (!fits.length) {
      const reason = 'too long for every allowed model, start a fresh helper with a short brief';
      const key = `context-give-up|${input.threadId}`;
      if (this.db.prepare('INSERT OR IGNORE INTO parent_told (key, at) VALUES (?, ?)').run(key, now).changes) {
        this.event('context_give_up', { thread_id: input.threadId, priority, detail: `${reason}; ${tooBig}` });
      }
      // Parent dispatch can re-enter the same serialized checkpoint: never await it here.
      void this.tellParent(input.threadId, reason, now, key).catch(err => this.log('warn', msg(err)));
      return { action: 'wait', reason: clipReason(`${REASON_PREFIX}: ${reason}`), sendAt: null };
    }
    let opens = Infinity;
    let waiting = 'no fitting model is free';
    let timed = false;
    for (const c of fits) {
      const lane = await this.concreteLane(c.lane);
      if (!lane || this.sizeWhy(lane, input.threadId)) continue;
      const host = input.hostId ?? null;
      const down = this.providerBlock(lane, host, input.threadId, now, s);
      const checks = this.policiesFor(lane.provider, lane.model).map(p => ({ p, load: this.load(p, now, s, host) }));
      const holds = checks.map(({ p, load }) => ({ load, adm: admit(p, load, now) })).filter(c => !allows(c.adm, priority));
      const veto = this.gate({ ...input, providerId: lane.provider, model: lane.model }, priority, now, s);
      if (c.usable && !down && !holds.length && !veto) {
        try { await this.port.updateThread(input.threadId, lane.provider, lane.model, this.threadPreset(input.threadId) ? getPreset(this.db, this.threadPreset(input.threadId)!)?.effort : undefined); }
        catch (err) { waiting = `model move waits: ${msg(err)}`; opens = Math.min(opens, now + 60_000); continue; }
        this.db.prepare('UPDATE thread_class SET provider = ?, model = ?, set_provider = ?, set_model = ? WHERE thread_id = ?').run(lane.provider, lane.model, lane.provider, lane.model, input.threadId);
        this.keepHome(input.threadId, current, lane, now);
        this.noteMoved(input.threadId, `${lane.provider}:${lane.model}`, now);
        this.event('rerouted', { thread_id: input.threadId, priority, detail: `${laneName(current)} → ${laneName(lane)}: ${tooBig}` });
        return { action: 'wait', reason: clipReason(`${REASON_PREFIX}: moved to ${laneName(lane)}; the whole conversation fits`), sendAt: now + 1000 };
      }
      let at = down?.until ?? now;
      let knownTime = !!down;
      for (const h of holds) {
        const policy = checks.find(c => c.load === h.load)?.p;
        const quota = policy ? this.budget(policy, now, s, host).quota : null;
        const threshold = policy ? h.adm.kind === 'hard_stop' ? policy.hard_stop_pct : priority === 3 ? policy.p3_pause_pct : priority === 2 ? policy.p2_pause_pct : 1 - policy.reserved_budget_pct : 1;
        const resets = quota?.windows.filter(w => w.applies && w.resetsAt !== null && (
          h.adm.kind === 'hard_stop' || h.adm.kind === 'budget' ? w.used >= threshold :
          h.adm.kind === 'pace' ? priority === 3 ? w.holdsP3 : w.holdsP2 : false
        )).map(w => w.resetsAt!) ?? [];
        const reset = h.adm.kind === 'exhausted' ? h.load.exhausted?.until ?? null :
          h.adm.kind === 'pace' && h.load.emergencyReserve ? h.load.emergencyReserve.until : resets.length ? Math.max(...resets) : null;
        const due = h.adm.retryInMs !== null ? now + h.adm.retryInMs : reset;
        if (due !== null) { at = Math.max(at, due); knownTime = true; }
      }
      if (!knownTime || veto || !c.usable) at = Math.max(at, now + 60_000);
      if (at < opens) {
        opens = at; timed = knownTime && !veto && c.usable;
        waiting = `${laneName(lane)}: ${c.why ?? down?.why ?? veto ?? holds[0]?.adm.holdReason ?? 'busy'}`;
      }
    }
    if (!Number.isFinite(opens)) opens = now + 60_000;
    const reason = `a model fits but is held; ${timed ? 'opens' : 'check again'} at ${new Date(opens).toISOString()}: ${waiting}`;
    this.event('held', { thread_id: input.threadId, priority, detail: reason });
    return { action: 'wait', reason: clipReason(`${REASON_PREFIX}: ${reason}`), sendAt: opens };
  }

  private async decideNow(raw: DispatchInput): Promise<Decision> {
    // A leftover key turn with no running lease means the last turn ended unseen: count its tokens before anything replaces it.
    if (this.db.prepare(`SELECT 1 FROM key_turns WHERE thread_id = ?`).get(raw.threadId)) {
      // Tokens used so far are counted on the turn's own key before any new admission can move or replace it.
      await this.readTokens(raw.threadId);
      if (this.lease(raw.threadId)?.status !== 'running') endKeyTurn(this.db, raw.threadId, this.clock.now());
    }
    const input = raw;
    const now = this.clock.now();
    const settings = this.settings();
    if (input.permissionMode) this.permissionModes.set(input.threadId, input.permissionMode);
    const src = sourceOf(input.providerId, input.model);
    if (src) noteSource(this.db, src, now);
    const policies = this.policiesFor(input.providerId, input.model);
    const primary = policies[0];
    const cls = this.classifyThread(input, primary?.id ?? null, settings, now);
    const host = input.hostId ?? null;
    if (!await this.measurePrompt(input)) return this.routeHold(input, cls.priority, 'could not read the whole conversation size; checking again in one minute', now);
    if (this.port.threadCatalog) {
      try { this.rememberContextLimits(input.threadId, await this.port.threadCatalog(input.threadId, [input.providerId], host)); } catch { /* use the last known limits */ }
    }
    const oversized = await this.sizeGate(input, cls.priority, now, settings);
    if (oversized) return oversized;
    if (input.attempt === 'join-turn') {
      keepSize(this.db, `__context_used:${input.threadId}`, promptSize(this.db, input.threadId));
      return { action: 'proceed' };
    }
    const harness = this.harnessHold(input.providerId, host, now, settings);
    if (harness) {
      this.removeWaiter(input.threadId);
      // Sending to an idle parent can itself re-enter the serialized dispatch checkpoint.
      void this.tellParent(input.threadId, `${harness} Start it on another lane.`, now).catch(err => this.log('warn', msg(err)));
      return this.routeHold(input, cls.priority, harness, now);
    }
    if (!primary) {
      const veto = this.gate(input, cls.priority, now, settings);
      if (veto) return this.routeHold(input, cls.priority, veto, now);
      this.noteKeyTurn(input, false, now);
      this.removeWaiter(input.threadId);
      return { action: 'proceed' };
    }

    let priority = cls.priority;
    if (input.fromComposer && settings.composer_priority < priority) priority = settings.composer_priority as Priority;

    const existing = this.lease(input.threadId);
    if (existing?.status === 'running') {
      // The thread already holds a slot (its last turn hasn't been seen to end yet).
      this.db.prepare(`UPDATE leases SET missing_since = NULL WHERE thread_id = ?`).run(input.threadId);
      // Only a message on the lane the turn was admitted on rides that slot: a move to another lane is a new start
      // for its route and its paid key.
      const was = this.db.prepare(`SELECT provider, model, host_id, project_id FROM turn_lanes WHERE thread_id = ?`).get(input.threadId) as { provider: string | null; model: string | null; host_id: string | null; project_id: string | null } | undefined;
      const moved = !was || was.provider !== input.providerId || was.model !== input.model || was.host_id !== (input.hostId ?? null) || was.project_id !== (input.projectId ?? null) || !this.keyTurnCovers(input);
      // Only where preset routing would act: reroute on, a model named, and neither this message nor the thread pinned by a pick.
      const threadPinned = (this.db.prepare(`SELECT pinned FROM thread_class WHERE thread_id = ?`).get(input.threadId) as { pinned: number } | undefined)?.pinned === 1;
      if (moved && !input.pinned && !threadPinned && settings.reroute_enabled && input.model !== null) {
        // A turn is running, so a message on another lane that its thread's preset does not list must not ride along: it waits until the
        // turn ends and then takes the preset's checks (a move, or a hold). It is not a waiter: the thread is running.
        const presetId = this.threadPreset(input.threadId);
        const preset = presetId ? (getPreset(this.db, presetId) ?? null) : null;
        if (preset && !this.presetCandidates(preset, input.hostId ?? null, undefined, { provider: input.providerId, model: input.model }, input.permissionMode ?? null, input.threadId).some((c) => covers(c.lane, { provider: input.providerId, model: input.model }))) {
          return { action: 'wait', reason: clipReason(`${REASON_PREFIX}: a turn is running on this thread and this message asks for ${laneName({ provider: input.providerId, model: input.model })}, which ${preset.name} does not list; not started, asking again in 30 s`), sendAt: now + 30_000 };
        }
      }
      if (moved) {
        const veto = this.gate(input, priority, now, settings);
        if (veto) return this.routeHold(input, priority, veto, now);
        this.noteKeyTurn(input, true, now);
      } else {
        // The same lane the turn was admitted on rides its slot, but never past a paid key that has since been spent.
        const spent = this.paidGate(input, now, settings);
        if (spent) return this.routeHold(input, priority, spent, now);
      }
      return { action: 'proceed' };
    }

    if (host && !this.knownHosts.has(host)) this.pollSoon = true; // read this machine's accounts on the next tick
    const askKey = `${input.providerId}|${input.model ?? ''}`;
    const queued = this.db.prepare(`SELECT queued_ask, queued_at FROM thread_class WHERE thread_id = ?`).get(input.threadId) as { queued_ask: string | null; queued_at: number | null } | undefined;
    const waiter = this.touchWaiter(input.threadId, primary.id, priority, cls.role, now);
    if (queued && queued.queued_ask !== askKey) this.db.prepare(`UPDATE thread_class SET queued_ask = ?, queued_at = ? WHERE thread_id = ?`).run(askKey, now, input.threadId);
    // A machine short of memory or CPU takes no new agent work, whatever the account or a usage
    // reset allows. A person's own message and urgent work still start; nothing running stops.
    // Read a machine before its first start since the plugin came up: after a restart everything asks at once, ahead of the first tick.
    if (settings.room_guard && !this.roomRead.has(host ?? '')) await this.readRoomOf(host ?? '', now, settings);
    const busy = settings.room_guard ? this.busyHosts.get(host ?? '') : undefined;
    // Only what a person types here, and urgent work, goes past. A message sent from another thread is agent work, whatever its initiator says.
    if (busy && priority > 0 && !input.fromComposer) {
      const waiter = this.touchWaiter(input.threadId, primary.id, priority, cls.role, now);
      return this.hold(waiter, `${this.roomName(host ?? '')} is short of room (${busy.why}); ${ROOM_WAIT}`, now + ROOM_CHECK_MS, now);
    }
    const slow = this.slowHosts.get(host ?? '');
    const paced = settings.room_guard && (!!busy || !!slow || now - (this.roomBackAt.get(host ?? '') ?? -Infinity) < ROOM_DRAIN_MS);
    const lastPaced = this.pacedStartAt.get(host ?? '') ?? -Infinity;
    if (paced && !input.fromComposer && now - lastPaced < ROOM_PACE_MS) {
      const waiter = this.touchWaiter(input.threadId, primary.id, priority, cls.role, now);
      const short = slow ? `is getting short of room (${slow})` : 'was short of room';
      return this.hold(waiter, `${this.roomName(host ?? '')} ${short}: ${PACE_WAIT}`, lastPaced + ROOM_PACE_MS, now);
    }
    const checks = policies.map((policy) => {
      const load = this.load(policy, now, settings, host);
      return { policy, load, adm: admit(policy, load, now) };
    });
    const blocking = checks.filter((c) => !allows(c.adm, priority));

    // Agent work (not a message a person sent) is held to its share of each account per day,
    // and may move to an alternative lane when its own can't take it. A thread whose provider
    // or model was picked is never moved.
    const pinned = this.notePin(input, now);
    const presetId = this.threadPreset(input.threadId);
    const preset = presetId ? (getPreset(this.db, presetId) ?? null) : null;
    // A thread set by a pick (here by hand or an explicit pick) follows its pick. A queued message that is not itself an explicit pick keeps
    // the model it was queued with and cannot follow: it must not run on a third model that is neither the pick nor the preset.
    // Only the message that was already queued when the pick was made is held (recognised by its ask, which outlives the waiter row); a
    // message first asked after the pick is a newer request and proceeds.
    if (pinned && !input.pinned && input.model) {
      const set = this.db.prepare(`SELECT set_provider, set_model, set_at FROM thread_class WHERE thread_id = ?`).get(input.threadId) as { set_provider: string | null; set_model: string | null; set_at: number | null } | undefined;
      if (set?.set_provider && set.set_at != null && queued?.queued_ask === askKey && queued.queued_at != null && queued.queued_at <= set.set_at && !covers({ provider: set.set_provider, model: set.set_model }, { provider: input.providerId, model: input.model })) {
        const picked = { provider: set.set_provider, model: set.set_model };
        const alternatives = preset ? this.presetCandidates(preset, host).filter((c) => c.usable).map((c) => c.lane) : [];
        const eligible = [picked, ...alternatives].filter((l) => this.routeAllows(input, l) && this.keyAllows(input, l, now, settings));
        const advice = this.startAdvice(input, priority, eligible, false);
        return this.hold(waiter, `Stays held. ${advice} or remove it and send it again. Queued ${laneName({ provider: input.providerId, model: input.model })} cannot follow the pick of ${laneName(picked)}`, now + 60_000, now, true);
      }
    }
    const agentWork = !input.fromComposer && input.initiator !== 'user';
    const overCap = agentWork ? this.threadOverDayCap(input.threadId, policies, now, settings, host) : null;
    // A thread with a preset has handed the choice of model to the governor, whoever sends the
    // message; without one, only agent work is moved, and only to its policy's fallbacks.
    if (settings.reroute_enabled && !pinned && (agentWork || preset)) {
      const moved = preset
        ? await this.routePreset(input, priority, preset, checks, overCap !== null, waiter, now, settings)
        : await this.route(input, priority, checks, overCap !== null, waiter, now, settings);
      if (moved) return moved;
    }
    // The thread's project route: a lane outside an exclusive route never runs its work, an earlier
    // step goes first, last-resort and urgent-only steps wait for their turn, and a paid step needs
    // its key's budget to permit it. A hold here is re-checked every minute.
    const routeVeto = this.gate(input, priority, now, settings);
    if (routeVeto) {
      this.removeWaiter(input.threadId);
      return this.routeHold(input, priority, routeVeto, now);
    }
    // Agent work on a provider that keeps failing waits for it (or for a lane to move to) rather
    // than failing there and spending retries; after a pause only one turn tries it at a time.
    // A person's own message is never held for this.
    const outage = agentWork ? this.providerBlock({ provider: input.providerId, model: input.model }, host, input.threadId, now, settings) : null;
    if (outage) {
      const d = this.hold(waiter, outage.reason, outage.until, now);
      this.removeWaiter(input.threadId);
      return d;
    }
    if (overCap && priority > 0) {
      // It waits on its own cap, not in the queue: it must not hold up threads behind it.
      const d = this.hold(waiter, overCap.reason, overCap.until, now);
      this.removeWaiter(input.threadId);
      return d;
    }

    if (blocking.length === 0) {
      for (const c of checks) {
        const better = this.betterWaiter(c.policy, waiter, settings, now);
        if (better) {
          return this.hold(waiter, `waiting behind ${better.priority < priority ? `P${better.priority}` : 'earlier'} work on ${c.policy.display_name}`, null, now);
        }
      }
      this.acquire(input.threadId, policies, priority, cls.role, now, host, { provider: input.providerId, model: input.model });
      this.noteKeyTurn(input, true, now);
      if (paced && !input.fromComposer) this.pacedStartAt.set(host ?? '', now);
      // On a provider back from a pause, this turn is its one try (unless another turn already is).
      this.claimTrial({ provider: input.providerId, model: input.model }, host, input.threadId, now, settings);
      await this.setBaseline(input.threadId);
      return { action: 'proceed' };
    }

    // A P0 that is only short of a slot (not rate limited) may stop lower-tier work to get one.
    if (priority === 0 && settings.preemption_enabled && blocking.every((c) => c.load.providerHoldMs === 0 && c.load.active >= c.policy.max_concurrent)) {
      const stopping: string[] = [];
      let stuck = false;
      for (const c of blocking) {
        const inFlight = this.db
          .prepare(
            `SELECT l.thread_id, l.priority FROM leases l JOIN lease_policies lp ON lp.thread_id = l.thread_id
             WHERE lp.policy_id = ? AND l.status = 'preempting' AND l.preempted_for = ?`,
          )
          .get(c.policy.id, input.threadId) as { thread_id: string; priority: number } | undefined;
        if (inFlight) {
          stopping.push(`P${inFlight.priority} thread on ${c.policy.display_name}`);
          continue;
        }
        const victim = await this.preempt(c.policy, input.threadId, settings, now);
        if (victim) stopping.push(`P${victim.priority} thread on ${c.policy.display_name}`);
        else stuck = true;
      }
      if (!stuck && stopping.length) {
        return this.hold(waiter, `stopping a ${stopping.join(' and a ')} to free a slot`, now + settings.preempt_timeout_ms, now);
      }
    }

    const first = blocking[0]!;
    const reason = first.adm.holdReason ?? (priority === 0 ? `${first.policy.display_name} is full` : 'held');
    const timers = blocking.map((c) => c.adm.retryInMs);
    const sendAt = timers.every((t): t is number => t !== null) ? now + Math.max(...timers) : null;
    return this.hold(waiter, `${first.policy.display_name}: ${reason}`, sendAt, now);
  }

  private classifyThread(input: DispatchInput, policyId: string | null, settings: GovernorSettings, now: number) {
    // Classified before and its row since removed (archived, pruned): it keeps that class, and its
    // metadata is not read again.
    if (this.restoreSeen(input.threadId, now)) this.db.prepare(`UPDATE thread_class SET project_id = ? WHERE thread_id = ?`).run(input.projectId, input.threadId);
    const row = this.db.prepare(`SELECT * FROM thread_class WHERE thread_id = ?`).get(input.threadId) as ThreadClassRow | undefined;
    if (row?.source === UNCLASSIFIED) {
      // Given a preset before its first start: classify it now, keeping the preset.
      const c = classify(input, settings);
      this.db
        .prepare(`UPDATE thread_class SET policy_id = ?, priority = ?, role = ?, source = ?, title = ?, project_id = ?, provider = ?, model = ?, host_id = ? WHERE thread_id = ?`)
        .run(policyId, c.priority, c.role, c.source, input.title, input.projectId, input.providerId, input.model, input.hostId ?? null, input.threadId);
      return c;
    }
    if (row) {
      // A thread can change project. Recovery must use the latest dispatch's route and key scope.
      if (input.projectId && row.project_id !== input.projectId) this.db.prepare(`UPDATE thread_class SET project_id = ? WHERE thread_id = ?`).run(input.projectId, input.threadId);
      if (row.policy_id !== policyId || row.model !== input.model || row.provider !== input.providerId || (input.hostId != null && row.host_id !== input.hostId)) {
        this.db.prepare(`UPDATE thread_class SET policy_id = ?, provider = ?, model = ?, title = COALESCE(?, title), host_id = COALESCE(?, host_id) WHERE thread_id = ?`)
          .run(policyId, input.providerId, input.model, input.title, input.hostId ?? null, input.threadId);
      }
      return { priority: row.priority, role: row.role };
    }
    const c = classify(input, settings);
    // This plugin's own metadata, then a trusted origin plugin's (standard presets only), then the default.
    const mp = input.metadata?.preset;
    const op = input.originMetadata?.data.preset;
    const preset =
      typeof mp === 'string' && getPreset(this.db, mp)
        ? mp
        : typeof op === 'string' && ORIGIN_PRESETS.includes(op) && getPreset(this.db, op)
          ? op
          : settings.default_preset && getPreset(this.db, settings.default_preset)
            ? settings.default_preset
            : null;
    this.db
      .prepare(
        `INSERT INTO thread_class (thread_id, policy_id, priority, role, source, title, project_id, provider, model, first_seen_at, host_id, preset)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(input.threadId, policyId, c.priority, c.role, c.source, input.title, input.projectId, input.providerId, input.model, now, input.hostId ?? null, preset);

    return c;
  }

  /** The class kept for a thread whose row was removed, unless it has a row again. */
  private seenClass(threadId: string) {
    return this.db
      .prepare(
        `SELECT priority, role, source, preset, priority_reason, pinned FROM thread_seen
         WHERE thread_id = ? AND NOT EXISTS (SELECT 1 FROM thread_class c WHERE c.thread_id = thread_seen.thread_id)`,
      )
      .get(threadId) as { priority: Priority; role: Role; source: string; preset: string | null; priority_reason: string | null; pinned: number } | undefined;
  }

  /**
   * Put back the row of a thread that was archived or pruned, as it was. Call it before anything
   * writes to a thread's row, so setting one field never resets the others. True when it did.
   */
  restoreSeen(threadId: string, now = this.clock.now()): boolean {
    const c = this.seenClass(threadId);
    if (!c) return false;
    const preset = c.preset && getPreset(this.db, c.preset) ? c.preset : null;
    this.db
      .prepare(`INSERT INTO thread_class (thread_id, policy_id, priority, role, source, first_seen_at, preset, priority_reason, pinned) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)`)
      .run(threadId, c.priority, c.role, c.source, now, preset, c.priority_reason, c.pinned);
    return true;
  }

  /**
   * True when the governor has never classified this thread (no row, or only a preset given before
   * its first start, and no class kept from before). Its metadata is read only then.
   */
  firstSeen(threadId: string): boolean {
    const row = this.db.prepare(`SELECT source FROM thread_class WHERE thread_id = ?`).get(threadId) as { source: string } | undefined;
    if (row && row.source !== UNCLASSIFIED) return false;
    return !this.db.prepare(`SELECT 1 FROM thread_seen WHERE thread_id = ?`).get(threadId);
  }

  /** Keep the class of the thread_class rows matching `where` before they are removed. */
  private keepClass(where: string, ...args: unknown[]): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO thread_seen (thread_id, priority, role, source, preset, priority_reason, pinned, saved_at)
         SELECT thread_id, priority, role, source, preset, priority_reason, pinned, ? FROM thread_class WHERE source != '${UNCLASSIFIED}' AND ${where}`,
      )
      .run(this.clock.now(), ...args);
  }

  /** A thread's recorded tier, or null when the governor hasn't seen it. */
  threadPriority(threadId: string): Priority | null {
    const r = this.db.prepare(`SELECT priority FROM thread_class WHERE thread_id = ?`).get(threadId) as { priority: Priority } | undefined;
    return r?.priority ?? this.seenClass(threadId)?.priority ?? null;
  }

  /** Change a thread's tier (from the CLI, the dashboard, or metadata). Takes effect on its next start. */
  setThreadPriority(threadId: string, priority: Priority, role?: Role, reason?: string | null): void {
    const r: Role = role ?? (priority === 0 ? 'emergency' : priority === 3 ? 'loop' : 'worker');
    const now = this.clock.now();
    const why = reason?.trim() ? reason.trim().slice(0, 300) : null;
    this.restoreSeen(threadId, now);
    this.db
      .prepare(
        `INSERT INTO thread_class (thread_id, policy_id, priority, role, source, first_seen_at, priority_reason) VALUES (?, NULL, ?, ?, 'set by hand', ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET priority = excluded.priority, role = excluded.role, source = 'set by hand', priority_reason = excluded.priority_reason`,
      )
      .run(threadId, priority, r, now, why);
    this.db.prepare(`UPDATE waiters SET priority = ?, role = ? WHERE thread_id = ?`).run(priority, r, threadId);
    this.event('priority_set', { thread_id: threadId, priority, detail: why });
  }

  /** A thread's preset id, or null. */
  threadPreset(threadId: string): string | null {
    const r = this.db.prepare(`SELECT preset FROM thread_class WHERE thread_id = ?`).get(threadId) as { preset: string | null } | undefined;
    return r ? r.preset : (this.seenClass(threadId)?.preset ?? null);
  }

  /**
   * Give a thread a preset (null: none). Choosing a preset hands the choice of model to the
   * governor, so it replaces an earlier pick of a model and the thread's stored lane. Takes effect
   * on its next start. Its priority is not changed.
   */
  setThreadPreset(threadId: string, presetId: string | null, by = 'by hand'): void {
    if (presetId !== null && !getPreset(this.db, presetId)) throw new Error(`no preset named ${presetId}`);
    const now = this.clock.now();
    this.db.transaction(() => {
      this.restoreSeen(threadId, now);
      if (this.threadPreset(threadId) !== presetId) this.db.prepare(`DELETE FROM reroute_guard WHERE thread_id = ?`).run(threadId);
      this.db
        .prepare(
          `INSERT INTO thread_class (thread_id, policy_id, priority, role, source, first_seen_at, preset) VALUES (?, NULL, ?, 'worker', '${UNCLASSIFIED}', ?, ?)
           ON CONFLICT(thread_id) DO UPDATE SET preset = excluded.preset, pinned = CASE WHEN excluded.preset IS NULL THEN pinned ELSE 0 END`,
        )
        .run(threadId, this.settings().default_priority, now, presetId);
      if (presetId !== null) this.db.prepare(`DELETE FROM thread_lanes WHERE thread_id = ?`).run(threadId);
    })();
    this.event('preset_set', { thread_id: threadId, detail: presetId ? `${presetId} (${by})` : `none (${by})` });
  }

  private touchWaiter(threadId: string, policyId: string, priority: Priority, role: Role, now: number): WaiterRow {
    this.db
      .prepare(
        `INSERT INTO waiters (thread_id, policy_id, priority, role, first_seen_at, last_asked_at, reason) VALUES (?, ?, ?, ?, ?, ?, '')
         ON CONFLICT(thread_id) DO UPDATE SET policy_id = excluded.policy_id, priority = excluded.priority, role = excluded.role, last_asked_at = excluded.last_asked_at`,
      )
      .run(threadId, policyId, priority, role, now, now);
    return this.db.prepare(`SELECT * FROM waiters WHERE thread_id = ?`).get(threadId) as WaiterRow;
  }

  private startAdvice(input: DispatchInput, priority: Priority, lanes: Lane[], scoped: boolean): string {
    const now = this.clock.now();
    const settings = this.settings();
    const open = lanes.find((lane) => laneOpen(this, lane, input.threadId, priority, input.hostId ?? null, now, settings, scoped).ok);
    return open ? `Start a new thread on ${laneName(open)}` : 'No lane has room now. Start a new thread when one opens';
  }

  private hold(waiter: WaiterRow, reason: string, sendAt: number | null, now: number, stuck = false): Decision {
    this.db.prepare(`UPDATE waiters SET stuck = ? WHERE thread_id = ?`).run(stuck ? 1 : 0, waiter.thread_id);
    if ((waiter.send_at ?? null) !== sendAt) this.db.prepare(`UPDATE waiters SET send_at = ? WHERE thread_id = ?`).run(sendAt, waiter.thread_id);
    if (waiter.reason !== reason) {
      this.db.prepare(`UPDATE waiters SET reason = ? WHERE thread_id = ?`).run(reason, waiter.thread_id);
      this.event('held', { policy_id: waiter.policy_id, thread_id: waiter.thread_id, priority: waiter.priority, detail: reason });
    }
    void now;
    return { action: 'wait', reason: clipReason(`${REASON_PREFIX}: ${reason}`), ...(sendAt !== null ? { sendAt } : {}) };
  }

  /**
   * A held thread that should go first on this policy: more important, or same tier and held
   * longer, that counts against this policy (as its main or any other matching policy) and could
   * start right now under every policy it counts against. A held thread that is blocked
   * elsewhere (a Hermes thread waiting on the Qwen cap) never holds up work it doesn't compete
   * with for that block.
   */
  private betterWaiter(policy: ModelPolicy, me: WaiterRow, settings: GovernorSettings, now: number): WaiterRow | undefined {
    const candidates = this.db
      .prepare(
        `SELECT w.*, c.provider AS c_provider, c.model AS c_model, c.host_id AS c_host FROM waiters w JOIN thread_class c ON c.thread_id = w.thread_id
         WHERE w.thread_id != ? AND w.last_asked_at >= ?
           -- A thread just moved keeps its place until Cloudroom asks again, for a few minutes at most (#83).
           AND (w.stuck = 0 OR EXISTS (SELECT 1 FROM reroute_guard g WHERE g.thread_id = w.thread_id AND g.reason = 'moved' AND g.count = 1 AND g.last_at >= w.last_asked_at AND g.last_at >= ?))
           AND (w.priority < ? OR (w.priority = ? AND w.first_seen_at < ?))
           AND w.thread_id NOT IN (SELECT thread_id FROM leases)
         ORDER BY w.priority, w.first_seen_at`,
      )
      .all(me.thread_id, now - settings.waiter_stale_ms, now - MOVED_GRACE_MS, me.priority, me.priority, me.first_seen_at) as (WaiterRow & { c_provider: string | null; c_model: string | null; c_host: string | null })[];
    if (!candidates.length) return undefined;
    const enabled = listPolicies(this.db, { enabledOnly: true });
    for (const w of candidates) {
      if (!w.c_provider) continue;
      // A machine hold must not reserve the same account's next slot on another machine.
      if (settings.room_guard && this.busyHosts.has(w.c_host ?? '') && w.reason.endsWith(ROOM_WAIT)) continue;
      // Nor may a machine that starts one thread a minute hold up another machine's work.
      if (settings.room_guard && w.reason.endsWith(PACE_WAIT) && (w.c_host ?? '') !== (this.threadHost(me.thread_id) ?? '')) continue;
      const theirs = this.policiesFor(w.c_provider, w.c_model, enabled);
      if (!theirs.some((p) => p.id === policy.id)) continue;
      if (theirs.every((p) => allows(admit(p, this.load(p, now, settings, w.c_host), now), w.priority))) return w;
    }
    return undefined;
  }

  private removeWaiter(threadId: string): void {
    this.db.prepare(`DELETE FROM waiters WHERE thread_id = ?`).run(threadId);
    this.db.prepare(`UPDATE thread_class SET queued_ask = NULL, queued_at = NULL WHERE thread_id = ?`).run(threadId);
  }

  private acquire(threadId: string, policies: ModelPolicy[], priority: Priority, role: Role, now: number, host: string | null = null, turn: Lane | null = null): void {
    const primary = policies[0]!;
    const s = this.settings();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO leases (thread_id, policy_id, priority, role, acquired_at, status, turn_provider, turn_model) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)
           ON CONFLICT(thread_id) DO UPDATE SET policy_id = excluded.policy_id, priority = excluded.priority, role = excluded.role,
             acquired_at = excluded.acquired_at, status = 'running', preempt_requested_at = NULL, preempted_for = NULL, missing_since = NULL,
             turn_provider = excluded.turn_provider, turn_model = excluded.turn_model`,
        )
        .run(threadId, primary.id, priority, role, now, turn?.provider ?? null, turn?.model ?? null);
      this.db.prepare(`DELETE FROM resume_pending WHERE thread_id = ?`).run(threadId); // a started turn: it is not paused any more
      this.db.prepare(`DELETE FROM lease_policies WHERE thread_id = ?`).run(threadId);
      const lp = this.db.prepare(`INSERT INTO lease_policies (thread_id, policy_id) VALUES (?, ?)`);
      const launch = this.db.prepare(
        `INSERT INTO model_state (policy_id, last_launch_at) VALUES (?, ?) ON CONFLICT(policy_id) DO UPDATE SET last_launch_at = excluded.last_launch_at`,
      );
      for (const p of policies) {
        lp.run(threadId, p.id);
        launch.run(p.id, now);
      }
      // The forecast reservation: one per account pool the thread draws on, whichever lane it
      // came through, so every lane on that account sees this start before the next reading.
      this.db.prepare(`DELETE FROM reservations WHERE thread_id = ?`).run(threadId);
      const reserve = this.db.prepare(`INSERT OR IGNORE INTO reservations (thread_id, pool, made_at, turn_ms) VALUES (?, ?, ?, ?)`);
      for (const p of policies) {
        const pool = this.accountOf(p, host);
        if (pool) reserve.run(threadId, pool, now, this.turnMs(p, s));
      }
      // -1: no baseline yet. The counter is cumulative over the thread's life, so only growth from
      // here is charged. A thread that moved to another model is charged to its new policies.
      this.db
        .prepare(
          `INSERT INTO thread_tokens (thread_id, policy_id, role, tokens_seen, updated_at) VALUES (?, ?, ?, -1, ?)
           ON CONFLICT(thread_id) DO UPDATE SET policy_id = excluded.policy_id, role = excluded.role`,
        )
        .run(threadId, primary.id, role, now);
      this.removeWaiter(threadId);
    })();
    // Which lane this turn was requested on, and, when the thread is set to another, that too: the turn runs on what it asked for.
    const row = this.db.prepare(`SELECT set_provider, set_model FROM thread_class WHERE thread_id = ?`).get(threadId) as { set_provider: string | null; set_model: string | null } | undefined;
    const set = row?.set_provider ? { provider: row.set_provider, model: row.set_model } : undefined;
    const differs = !!turn && !!set && !(set.provider === turn.provider && (set.model ?? null) === (turn.model ?? null));
    const detail = [
      turn ? `admitted for ${laneName(turn)}` : null,
      differs ? `thread set to ${laneName({ provider: set!.provider!, model: set!.model ?? null })}` : null,
      policies.length > 1 ? `counts against ${policies.map((p) => p.id).join(', ')}` : null,
    ].filter(Boolean).join('; ');
    this.event('admitted', { policy_id: primary.id, thread_id: threadId, priority, detail: detail || null });
  }

  /** Record the thread's current counter as its starting point, so earlier usage is never charged. */
  private async setBaseline(threadId: string): Promise<void> {
    const row = this.db.prepare(`SELECT tokens_seen FROM thread_tokens WHERE thread_id = ?`).get(threadId) as { tokens_seen: number } | undefined;
    if (!row || row.tokens_seen >= 0) return;
    await this.readTokens(threadId);
  }

  /** Stop the newest thread of the least important preemptible tier, so a P0 can start. */
  private async preempt(policy: ModelPolicy, forThreadId: string, settings: GovernorSettings, now: number): Promise<LeaseRow | null> {
    const victim = this.db
      .prepare(
        `SELECT l.* FROM leases l JOIN lease_policies lp ON lp.thread_id = l.thread_id
         WHERE lp.policy_id = ? AND l.status = 'running' AND l.priority >= ?
         ORDER BY l.priority DESC, l.acquired_at DESC LIMIT 1`,
      )
      .get(policy.id, settings.preemptible_min_priority) as LeaseRow | undefined;
    if (!victim) return null;
    await this.stopForPreemption(victim, forThreadId, settings, now, policy.id);
    return victim;
  }

  /**
   * Mark a running thread as being stopped and ask Cloudroom to stop it. Its slot stays counted
   * until it has actually stopped. It is asked to carry on afterwards.
   */
  private async stopForPreemption(victim: LeaseRow, forWhat: string, settings: GovernorSettings, now: number, policyId: string): Promise<void> {
    const marked = this.db
      .prepare(`UPDATE leases SET status = 'preempting', preempt_requested_at = ?, preempted_for = ? WHERE thread_id = ?`)
      .run(now, forWhat, victim.thread_id);
    // The lease is gone: the thread ended (or a person stopped it) after this victim was picked. There is nothing to stop and no pause to undo.
    if (marked.changes === 0) return;
    this.pauseSeq.set(victim.thread_id, (this.pauseSeq.get(victim.thread_id) ?? 0) + 1);
    if (settings.resume_after_preemption) {
      this.db.prepare(`INSERT OR REPLACE INTO resume_pending (thread_id, requested_at) VALUES (?, ?)`).run(victim.thread_id, now);
    }
    try {
      await this.port.stopThread(victim.thread_id);
      this.event('preempted', { policy_id: policyId, thread_id: victim.thread_id, priority: victim.priority, detail: `for ${forWhat}` });
    } catch (err) {
      this.log('warn', `stopping ${victim.thread_id} failed: ${msg(err)}`);
      this.event('stop_failed', { policy_id: policyId, thread_id: victim.thread_id, priority: victim.priority, detail: `for ${forWhat}: ${msg(err)}; will ask again` });
    }
  }

  // ---------------------------------------------------------------- lanes

  /**
   * Decide whether a thread's next turn should run on another lane, and switch it there. Adapted
   * from the fleet's route_lead: a lane is eligible when its policies would admit work of this
   * tier on budget alone (slots and the launch interval are a queue, not a reason to move); the
   * thread stays on its lane while that is eligible (sticky); an ineligible lane moves at once
   * to the eligible lane with the most slack per day to its reset, then to a lane with no
   * account limit, in the order the home policy lists its fallbacks; a thread away from home goes
   * back once home has been eligible for return_ticks checks and it has spent min_dwell_ms away.
   * P0 moves too: rather than draw on a lane's reserve, it takes a lane with budget to spare.
   * Returns the hold to answer with after a switch, or null to decide on the current lane.
   */
  private async route(
    input: DispatchInput,
    priority: Priority,
    checks: { policy: ModelPolicy; load: ModelLoad; adm: Admission }[],
    overCap: boolean,
    waiter: WaiterRow,
    now: number,
    s: GovernorSettings,
  ): Promise<Decision | null> {
    const current: Lane = { provider: input.providerId, model: input.model };
    const row = this.laneRow(input.threadId);
    const guard = this.db.prepare(`SELECT target, count, reason, next_at FROM reroute_guard WHERE thread_id = ?`).get(input.threadId) as { target: string; count: number; reason: string | null; next_at: number | null } | undefined;
    if (guard?.reason === 'moved') return null;
    const home: Lane = row ? { provider: row.home_provider, model: row.home_model } : current;
    // A hold from a budget that fell back to tokens (account usage unreadable) is not a reason to
    // move: work waits by the token budget until the account can be read again.
    const capacityHold = checks.some((c) => {
      if (c.load.degraded) return false;
      const k = holdKindFor(c.adm, priority);
      return k !== null && CAPACITY_HOLDS.includes(k);
    });
    const p0OnReserve = priority === 0 && checks.some((c) => Math.max(c.load.peak ?? 0, c.load.utilization) >= c.policy.hard_stop_pct);
    const outage = this.providerBlock(current, input.hostId ?? null, input.threadId, now, s);
    let target: Lane | null = null;
    let why = '';
    let considered = '';
    if (capacityHold || p0OnReserve || overCap || outage) {
      const choice = await this.chooseLane(input, priority, home, current, now, s);
      target = choice.lane;
      considered = choice.notes.length > 1 || (!target && choice.notes.length) ? `; considered ${choice.notes.join('; ')}` : '';
      if (!target && choice.notes.length) this.noteNoLane(input.threadId, priority, `${laneName(current)}: no other model can take it now${considered}`);
      why = outage
        ? outage.why
        : overCap
          ? 'its daily share of this account is used'
          : p0OnReserve && !capacityHold
            ? 'this lane is down to its P0 reserve'
            : 'this lane has no budget to spare';
    } else if (row && !covers(home, current) && row.return_ok_ticks >= s.return_ticks && now - row.since >= s.min_dwell_ms && this.laneCapacity(home, input.threadId, priority, now, s, input.hostId ?? null).ok) {
      target = home;
      why = 'its home lane has budget again';
    }
    if (!target || covers(target, current)) return null;
    const pick = await this.concreteLane(target);
    if (!pick) {
      this.event('reroute_failed', { thread_id: input.threadId, priority, detail: `to ${laneName(target)}: its model list hasn't been read yet, so there is no model to pick` });
      return null;
    }
    target = pick;
    if (this.sizeWhy(target, input.threadId)) return null;
    // a move Cloudroom refused is not asked again before its time (it ran every tick before, Dec 24)
    const targetKey = `${target.provider}:${target.model}`;
    if (guard && guard.target === targetKey && guard.reason === 'refused' && guard.next_at !== null && now < guard.next_at) return null;
    try {
      await this.port.updateThread(input.threadId, target.provider, target.model);
    } catch (err) {
      const busy = switchBusy(err);
      const count = guard && guard.target === targetKey && guard.reason === 'refused' ? guard.count + 1 : 1;
      const delay = (busy ? [60_000, 300_000, 900_000] : [5_000, 15_000, 60_000, 300_000])[Math.min(count - 1, busy ? 2 : 3)]!;
      this.db
        .prepare(`INSERT INTO reroute_guard (thread_id, target, count, first_at, last_at, stuck, reason, next_at) VALUES (?, ?, ?, ?, ?, 0, 'refused', ?)
                  ON CONFLICT(thread_id) DO UPDATE SET target = excluded.target, count = excluded.count, last_at = excluded.last_at, reason = 'refused', next_at = excluded.next_at`)
        .run(input.threadId, targetKey, count, now, now, now + delay);
      if (count === 1) this.event('reroute_failed', { thread_id: input.threadId, priority, detail: `to ${laneName(target)}: ${msg(err)}` });
      return null;
    }
    // Its next start comes on the new lane: until then it must not hold up work on the old one.
    this.db.prepare(`UPDATE thread_class SET provider = ?, model = ?, set_provider = ?, set_model = ? WHERE thread_id = ?`).run(target.provider, target.model, target.provider, target.model, input.threadId);
    this.noteMoved(input.threadId, targetKey, now);
    const back = sameLane(target, home);
    if (back) {
      this.db.prepare(`DELETE FROM thread_lanes WHERE thread_id = ?`).run(input.threadId);
      this.event('returned', { thread_id: input.threadId, priority, detail: `back to ${laneName(home)}: ${why}` });
    } else {
      this.db
        .prepare(
          `INSERT INTO thread_lanes (thread_id, home_provider, home_model, current_provider, current_model, since, return_ok_ticks, last_tick_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, 0)
           ON CONFLICT(thread_id) DO UPDATE SET current_provider = excluded.current_provider, current_model = excluded.current_model,
             since = excluded.since, return_ok_ticks = 0, last_tick_at = 0`,
        )
        .run(input.threadId, home.provider, home.model, target.provider, target.model, now);
      this.event('rerouted', { thread_id: input.threadId, priority, detail: `${laneName(current)} → ${laneName(target)}: ${why}${considered}` });
    }
    // Moving onto a provider back from a pause makes this thread its one try, so no other thread
    // moves there before it has run.
    this.claimTrial(target, input.hostId ?? null, input.threadId, now, s);
    return this.hold(waiter, back ? `going back to ${laneName(home)}` : `moved to ${laneName(target)} because ${why}`, now + 1000, now, true);
  }

  /** Keep the original destination until admission, a hand pick or archive, even if another lane opens. */
  private noteMoved(threadId: string, targetKey: string, now: number): void {
    this.db
      .prepare(`INSERT INTO reroute_guard (thread_id, target, count, first_at, last_at, stuck, reason, next_at) VALUES (?, ?, 1, ?, ?, 0, 'moved', NULL)
                ON CONFLICT(thread_id) DO UPDATE SET target = excluded.target, count = 1, first_at = excluded.first_at, last_at = excluded.last_at, stuck = 0, reason = 'moved', next_at = NULL`)
      .run(threadId, targetKey, now, now);
  }

  /**
   * The lanes a preset allows on this machine, best first, each with whether it can be used at
   * all (catalog, needs, ready provider, known account): its own lanes, then, only if it names
   * one, the lanes of the preset it may step down to.
   */
  private threadHost(threadId: string): string | null {
    return (this.db.prepare('SELECT host_id FROM thread_class WHERE thread_id = ?').get(threadId) as {host_id: string | null} | undefined)?.host_id ?? null;
  }

  async catalogForPreset(threadId: string, preset: Preset, hostId = this.threadHost(threadId)) {
    if (!this.port.threadCatalog) return undefined;
    const down = preset.step_down && getPreset(this.db, preset.step_down);
    const lanes = [...presetLanes(preset), ...parseLanes(preset.auto_order), ...(down ? [...presetLanes(down), ...parseLanes(down.auto_order)] : [])];
    const providers = [...new Set(lanes.map(lane => lane.provider))];
    try {
      const got = await this.port.threadCatalog(threadId, providers, hostId);
      this.rememberContextLimits(threadId, got);
      for (const p of providers) this.noteCatalogRead(p, hostId, got.get(p)?.length ? 'ok' : 'empty', got.get(p)?.length ?? 0);
      return got;
    } catch {
      for (const p of providers) this.noteCatalogRead(p, hostId, 'failed', 0);
      return new Map<string, CatalogModel[]>();
    }
  }

  /** Remember how the last read of a provider's model list on a machine went: only an ok read can retire a model. */
  private noteCatalogRead(provider: string, host: string | null, status: 'ok' | 'empty' | 'failed', models: number): void {
    this.db.prepare(`INSERT INTO catalog_reads (provider, host, at, status, models) VALUES (?, ?, ?, ?, ?) ON CONFLICT(provider, host) DO UPDATE SET at = excluded.at, status = excluded.status, models = excluded.models`).run(provider, host ?? '', this.clock.now(), status, models);
  }

  /** The kind of work a thread does (its role), the task type outcomes are kept under. */
  taskOf(threadId: string): string | null {
    return (this.db.prepare(`SELECT role FROM thread_class WHERE thread_id = ?`).get(threadId) as { role: string } | undefined)?.role ?? null;
  }

  /**
   * `mode` is the thread's permission mode (null: not known); leave it out only for a view of a
   * preset not tied to a thread. A lane whose harness lacks it on the machine can't be used.
   */
  presetCandidates(preset: Preset, host: string | null = null, catalog?: Map<string, CatalogModel[]>, current?: Lane | null, mode?: string | null, threadId?: string | null): { lane: Lane; preset: string; stepDown: boolean; usable: boolean; why: string | null; auto?: AutoLane }[] {
    const out: { lane: Lane; preset: string; stepDown: boolean; usable: boolean; why: string | null; auto?: AutoLane }[] = [];
    const settings = this.settings();
    const task = threadId ? this.taskOf(threadId) : null;
    const visit = (p: Preset, stepDown: boolean) => {
      const needs = presetNeeds(p);
      for (const auto of effective(this.db, p, catalog, task, this.clock.now())) {
        let lane = auto.lane;
        if (out.some((x) => sameLane(x.lane, lane))) continue;
        let why: string | null = null;
        if (catalog) {
          // An empty list (no error) proves nothing: Cloudroom returns one when it resolves no host.
          const listed = catalog.get(lane.provider);
          const models = listed?.length ? listed.filter(m => !m.selectedOnly || (current?.provider === lane.provider && current.model === m.model)) : undefined;
          const preferred = lane.model ?? (current?.provider === lane.provider ? current.model : null);
          let match = models?.find(m => m.model === preferred);
          if (!match && !lane.model) match = models?.find(m => m.isDefault) ?? models?.[0];
          if (!match) why = models ? 'Unavailable on this thread’s machine' : 'Could not verify availability on this thread’s machine';
          else {
            lane = { ...lane, model: match.model };
            why = this.laneKind(lane, host) === 'unverified' ? 'its account is unknown' : (laneFits(this.db, lane, needs, match).why ?? (mode === undefined ? null : permissionWhy(match.permissionModes, mode)));
          }
        } else if (this.allProviderIds && !this.allProviderIds.has(lane.provider)) why = `${lane.provider} was removed from Cloudroom`;
        else if (this.readyProviders && !this.readyProviders.has(lane.provider)) why = `${lane.provider} is not ready`;
        else if (this.laneKind(lane, host) === 'unverified') why = 'its account is unknown';
        else why = laneFits(this.db, lane, needs).why;
        why ??= this.harnessHold(lane.provider, host, this.clock.now(), settings);
        out.push({ lane, preset: p.id, stepDown, usable: why === null, why, auto });
      }
    };
    visit(preset, false);
    const down = preset.step_down ? getPreset(this.db, preset.step_down) : undefined;
    if (down) visit(down, true);
    return out;
  }

  /**
   * The resolver for a thread with a preset. It runs on the first lane of the preset that can
   * take its tier now, in the preset's order, and stays there while it can; it goes back to the
   * first lane once that has had room for return_ticks checks and min_dwell_ms. It steps down to
   * another preset only when this one says it may and none of its own lanes has room. A thread
   * on an unlisted lane waits outside the queue until it can be moved to a verified lane.
   * A queued message that cannot follow that move needs a resend.
   */
  private async routePreset(
    input: DispatchInput,
    priority: Priority,
    preset: Preset,
    checks: { policy: ModelPolicy; load: ModelLoad; adm: Admission }[],
    overCap: boolean,
    waiter: WaiterRow,
    now: number,
    s: GovernorSettings,
  ): Promise<Decision | null> {
    const host = input.hostId ?? null;
    const current: Lane = { provider: input.providerId, model: input.model };
    const catalog = await this.catalogForPreset(input.threadId, preset, host);
    const candidates = this.presetCandidates(preset, host, catalog, current, input.permissionMode ?? null, input.threadId);
    const cands = candidates.filter(c => c.usable && !this.sizeWhy(c.lane, input.threadId) && this.routeAllows(input, c.lane) && this.keyAllows(input, c.lane, now, s));
    const advice = () => this.startAdvice(input, priority, cands.map((c) => c.lane), !!catalog);
    // An unpinned message asking for a lane the preset does not list may only start once a verified, eligible preset lane exists to
    // move its thread to. A failed, empty or partial model list is missing data, never permission to run on the lane it asked for:
    // it is held outside the queue (nobody waits behind it) and asked again, with the reason and the time. (A live thread that started
    // on its requested lane with no refusal on record is consistent with this path; its cause is unconfirmed.)
    const offPreset = !candidates.some((c) => covers(c.lane, current));
    const here = cands.find((c) => covers(c.lane, current));
    const guard = this.db.prepare(`SELECT * FROM reroute_guard WHERE thread_id = ?`).get(input.threadId) as { target: string; count: number; refusal_count: number; first_at: number; stuck: number; reason: string | null; next_at: number | null } | undefined;
    // Check before an outage or a no-room wait can overwrite the move.
    // Only a usable listed model can take its normal admission checks after a move.
    if (guard?.reason === 'moved') {
      if (here) return null;
      const count = guard.count + 1;
      const delay = [5_000, 15_000, 60_000, 300_000][Math.min(count - 2, 3)]!;
      const [provider, ...model] = guard.target.split(':');
      const set = laneName({ provider: provider!, model: model.join(':') || null });
      const stale = current.model !== null && catalogKnown(this.db, current.provider) && !this.db.prepare(`SELECT 1 FROM model_caps WHERE provider = ? AND model = ? AND in_catalog = 1`).get(current.provider, current.model);
      const reason = `Stays held. ${advice()} or remove it and send it again. Queued ${laneName(current)}${stale ? ' (not listed)' : ''} cannot switch to ${set}`;
      this.db.prepare(`UPDATE reroute_guard SET count = ?, last_at = ?, stuck = ? WHERE thread_id = ?`).run(count, now, count >= 3 ? 1 : guard.stuck, input.threadId);
      if (count >= 3 && !guard.stuck) this.event('reroute_stuck', { thread_id: input.threadId, priority, detail: reason });
      return this.hold(waiter, reason, now + delay, now, true);
    }
    if (!offPreset && catalog && !catalog.get(current.provider)?.length) return null;
    const blockedModel = offPreset ? `${laneName(current)} is not on its ${preset.name} preset` : `${laneName(current)} cannot be used here`;
    const busyReason = (at: number) =>
      `${advice()}. Cloudroom cannot switch a pending first turn. Recheck at ${new Date(at).toISOString().slice(11, 19)} UTC. ${blockedModel}`;
    const waitOutside = (reason: string, sendAt: number): Decision => this.hold(waiter, reason, sendAt, now, true);
    // A capacity or catalog timer has its own count. Keep the previous refusal streak
    // until a move is attempted, even if the timer spans the retry deadline or a restart.
    const refused = guard?.reason === 'refused' || guard?.reason === 'failed';
    const refusals = refused ? guard.count : guard?.refusal_count ?? 0;
    const retryAt = refused && guard.next_at !== null && now < guard.next_at ? guard.next_at : null;
    const retry = (at: number) => {
      const reason = guard?.reason === 'failed'
        ? `Moving to ${guard.target} failed. Retry at ${new Date(at).toISOString().slice(11, 19)} UTC`
        : busyReason(at);
      return waitOutside(reason, at);
    };
    const recordWait = (reason: 'unverified' | 'noroom', count: number, nextAt: number) => {
      this.db.prepare(`INSERT OR REPLACE INTO reroute_guard (thread_id, target, count, first_at, last_at, stuck, reason, next_at, refusal_count)
                       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`)
        .run(input.threadId, guard?.target ?? '', count, guard?.first_at ?? now, now, reason, nextAt, refusals);
    };
    const holdUnverified = (detail: string): Decision => {
      if (retryAt !== null) return retry(retryAt);
      const count = guard?.reason === 'unverified' ? guard.count + 1 : 1;
      const delay = [15_000, 30_000, 60_000][Math.min(count - 1, 2)]!;
      recordWait('unverified', count, now + delay);
      if (count === 1) this.event('reroute_failed', { thread_id: input.threadId, priority, detail });
      return this.hold(waiter, `not started: no ${preset.name} model can be verified (${detail.slice(0, 50)}), and ${laneName(current)} is not on it. Asking again in ${Math.round(delay / 1000)} s`, now + delay, now, true);
    };
    if (!cands.length) {
      if (offPreset) return holdUnverified(candidates.find((c) => !c.usable && c.why)?.why ?? (catalog && ![...catalog.values()].some((m) => m.length) ? "none of its model lists could be read" : "none of its models is eligible"));
      return null;
    }
    const own = cands.filter((c) => !c.stepDown);
    const first = (own[0] ?? cands[0])!.lane;
    const has = (l: Lane) => this.laneCapacity(l, input.threadId, priority, now, s, host, !!catalog).ok;
    const capacityHold = checks.some((c) => {
      if (c.load.degraded) return false;
      const k = holdKindFor(c.adm, priority);
      return k !== null && CAPACITY_HOLDS.includes(k);
    });
    if (here) this.db.prepare(`DELETE FROM reroute_guard WHERE thread_id = ? AND reason = 'noroom'`).run(input.threadId);
    let target: Lane | null = null;
    let why = '';
    if (!here) {
      // Presets list every suitable model, never the current limits: the thread takes the first listed lane that has room for it now. A lane
      // that is rate limited, at its hard stop or past its pace line for this tier is skipped (a P0 may use the reserve, but never a rate limited
      // lane). When no lane has room the thread is not moved to one that cannot take it, and it does not start off its preset either.
      const room = (l: Lane) => has(l) || (priority === 0 && this.laneOpensP0(l, input.threadId, now, s, host, !!catalog));
      const pick = own.find((c) => room(c.lane)) ?? cands.find((c) => room(c.lane));
      if (!pick) {
        if (retryAt !== null) return retry(retryAt);
        const g = guard;
        const waits = [30_000, 60_000, 120_000, 300_000];
        // Looked at again at every check (a lane may free up), but the timer grows only when it runs out, and the same words are said until then.
        const running = g?.reason === 'noroom' && g.next_at !== null && now < g.next_at;
        const count = running ? g!.count : g?.reason === 'noroom' ? g.count + 1 : 1;
        const delay = waits[Math.min(count - 1, waits.length - 1)]!;
        const nextAt = running ? g!.next_at! : now + delay;
        if (!running) recordWait('noroom', count, nextAt);
        const first = own[0] ?? cands[0];
        const whyNot = first ? this.laneWhyNot(first.lane, input.threadId, priority, now, s, host, !!catalog) : null;
        const detail = `no ${preset.name} model has room now${whyNot ? ` (${laneName(first!.lane)}: ${whyNot.replace(/ for \d+ ?[a-z]+$/, '')})` : ''}`;
        const barred = offPreset ? `not started on ${laneName(current)}, which ${preset.name} does not list` : `${laneName(current)} cannot take it now`;
        return this.hold(waiter, `${detail}; ${barred}. Looked at again at every check and on a timer of up to 5 minutes`, nextAt, now, true);
      }
      target = pick.lane;
      why = `its preset is ${preset.name}`;
    } else if (capacityHold || overCap || laneBlock(this.db, current, host, now)) {
      const next = own.find((c) => !covers(c.lane, current) && has(c.lane)) ?? cands.find((c) => c.stepDown && !covers(c.lane, current) && has(c.lane));
      if (next) {
        target = next.lane;
        const closed = laneBlock(this.db, current, host, now);
        why = closed ? blockWords(closed, this.machines) : next.stepDown ? `no ${preset.name} model has room, and ${preset.name} may step down to ${next.preset}` : overCap ? 'its daily share of this account is used' : 'this model has no budget to spare';
      }
    } else if (!covers(first, current)) {
      // Placed here by the governor: back to the first model after the return checks. Not placed
      // by it (a new thread, or one just given the preset): the first model with room now.
      const row = this.laneRow(input.threadId);
      if (row ? row.return_ok_ticks >= s.return_ticks && now - row.since >= s.min_dwell_ms && has(first) : !here.stepDown && own.indexOf(here) > 0) {
        const better = row ? own[0] : own.slice(0, own.indexOf(here)).find((c) => has(c.lane));
        if (better) {
          target = better.lane;
          why = row ? `the first ${preset.name} model has room again` : `it is an earlier ${preset.name} model with room`;
        }
      }
    }
    if (!target || covers(target, current)) return null;
    const pick = await this.concreteLane(target);
    if (!pick) {
      if (offPreset) return holdUnverified(`${laneName(target)}: its model list hasn't been read yet, so there is no model to pick`);
      this.event('reroute_failed', { thread_id: input.threadId, priority, detail: `to ${laneName(target)}: its model list hasn't been read yet, so there is no model to pick` });
      return null;
    }
    target = pick;
    if (this.sizeWhy(target, input.threadId)) return null;
    // A refusal keeps its retry deadline. A message outside the preset waits outside the queue.
    const targetKey = `${target.provider}:${target.model}`;
    if (retryAt !== null && guard?.target === targetKey) return here ? null : retry(retryAt);
    try {
      await this.port.updateThread(input.threadId, target.provider, target.model, preset.effort);
    } catch (err) {
      const busy = switchBusy(err);
      const count = guard?.target === targetKey ? refusals + 1 : 1;
      // a thread that can't be switched yet is asked again after a minute, then less and less often
      const delay = (busy ? [60_000, 300_000, 900_000] : [5_000, 15_000, 60_000, 300_000])[Math.min(count - 1, busy ? 2 : 3)]!;
      this.db
        .prepare(`INSERT OR REPLACE INTO reroute_guard (thread_id, target, count, first_at, last_at, stuck, reason, next_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(input.threadId, targetKey, count, count === 1 ? now : guard?.first_at ?? now, now, count >= 3 && !here ? 1 : 0, busy ? 'refused' : 'failed', now + delay);
      // said once per refusal run, not at every try (rupa, Dec 24: thousands of the same line)
      if (count === 1) this.event('reroute_failed', { thread_id: input.threadId, priority, detail: `to ${laneName(target)}: ${msg(err)}` });
      // On a lane its preset lists, the move can wait: it runs where it is. Off the preset it must not run at all.
      if (here) return null;
      const why = busy
        ? busyReason(now + delay)
        : `Moving to ${laneName(target)} failed (${msg(err).slice(0, 80)}). Retry in ${Math.round(delay / 1000)} s. ${blockedModel}`;
      if (count === 3) {
        this.event('reroute_stuck', { thread_id: input.threadId, priority, detail: why });
      }
      return waitOutside(why, now + delay);
    }
    // Its next start comes on the new lane: until then it must not hold up work on the old one.
    this.db.prepare(`UPDATE thread_class SET provider = ?, model = ?, set_provider = ?, set_model = ? WHERE thread_id = ?`).run(target.provider, target.model, target.provider, target.model, input.threadId);
    if (sameLane(target, first)) {
      this.db.prepare(`DELETE FROM thread_lanes WHERE thread_id = ?`).run(input.threadId);
    } else {
      this.db
        .prepare(
          `INSERT INTO thread_lanes (thread_id, home_provider, home_model, current_provider, current_model, since, return_ok_ticks, last_tick_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, 0)
           ON CONFLICT(thread_id) DO UPDATE SET home_provider = excluded.home_provider, home_model = excluded.home_model,
             current_provider = excluded.current_provider, current_model = excluded.current_model, since = excluded.since, return_ok_ticks = 0, last_tick_at = 0`,
        )
        .run(input.threadId, first.provider, first.model, target.provider, target.model, now);
    }
    this.noteMoved(input.threadId, targetKey, now);
    const why2 = cands.find((c) => sameLane(c.lane, target))?.auto;
    const moreWhy = why2 && (why2.origin !== 'base' || why2.rank) ? ` (${[why2.origin !== 'base' ? why2.note : '', why2.rank].filter(Boolean).join('; ')})` : '';
    this.event('rerouted', { thread_id: input.threadId, priority, detail: `${laneName(current)} → ${laneName(target)}: ${why}${moreWhy}` });
    // Waiting for its own model to take effect, not for capacity: it must not hold up others.
    return this.hold(waiter, `moved to ${laneName(target)} because ${why}`, now + 1000, now, true);
  }

  /** Where a preset thread moved to, and the model it goes back to once that has room (`since`: not before this long after). */
  private keepHome(threadId: string, first: Lane, target: Lane, since: number): void {
    if (sameLane(target, first)) {
      this.db.prepare(`DELETE FROM thread_lanes WHERE thread_id = ?`).run(threadId);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO thread_lanes (thread_id, home_provider, home_model, current_provider, current_model, since, return_ok_ticks, last_tick_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 0)
         ON CONFLICT(thread_id) DO UPDATE SET home_provider = excluded.home_provider, home_model = excluded.home_model,
           current_provider = excluded.current_provider, current_model = excluded.current_model, since = excluded.since, return_ok_ticks = 0, last_tick_at = 0`,
      )
      .run(threadId, first.provider, first.model, target.provider, target.model, since);
  }

  /**
   * Whether a thread's provider and model are its own choice, never to be moved. A message whose
   * provider or model was picked pins the thread for good (a spawn-time pick included). A
   * thread the governor moved that now arrives on a lane the governor didn't pick was switched
   * by hand: that choice replaces the stored lane state (the old home is forgotten) and pins it.
   */
  private notePin(input: DispatchInput, now: number): boolean {
    const current: Lane = { provider: input.providerId, model: input.model };
    const row = this.laneRow(input.threadId);
    if (row) {
      const placed: Lane = { provider: row.current_provider, model: row.current_model };
      // A thread with a preset never has a pin inferred from the lane a message asks for. A queued message keeps the model it was
      // queued with, so after Optimus moves the thread it keeps asking for the old lane: that is stale, not a switch by hand, and the
      // scratch records that could tell the two apart are deleted and overwritten by ordinary admissions, reads and retries. Only an
      // explicit pick (input.pinned) pins such a thread; a switch made by hand without one is handled by the preset like any other message.
      const stale = !!this.threadPreset(input.threadId);
      if (!covers(placed, current) && !stale) {
        this.db.prepare(`DELETE FROM thread_lanes WHERE thread_id = ?`).run(input.threadId);
        this.db.prepare(`UPDATE thread_class SET pinned = 1, set_provider = ?, set_model = ?, set_at = ? WHERE thread_id = ?`).run(current.provider, current.model, now, input.threadId);
        this.event('lane_manual', {
          thread_id: input.threadId,
          detail: `switched to ${laneName(current)} by hand (the governor had it on ${laneName(placed)}); kept there, ${laneName({ provider: row.home_provider, model: row.home_model })} is no longer its home`,
        });
        return true;
      }
      // A lane that named no model: remember the model the thread actually got, so a later
      // switch to another model of that provider is seen as a switch by hand.
      if (row.current_model === null && input.model) {
        this.db.prepare(`UPDATE thread_lanes SET current_model = ? WHERE thread_id = ?`).run(input.model, input.threadId);
      }
    }
    if (input.pinned) {
      this.db.prepare(`UPDATE thread_class SET pinned = 1, set_at = CASE WHEN set_provider IS ? AND set_model IS ? THEN set_at ELSE ? END, set_provider = ?, set_model = ? WHERE thread_id = ?`).run(current.provider, current.model, now, current.provider, current.model, input.threadId);
      if (row) this.db.prepare(`DELETE FROM thread_lanes WHERE thread_id = ?`).run(input.threadId);
      return true;
    }
    void now;
    const c = this.db.prepare(`SELECT pinned FROM thread_class WHERE thread_id = ?`).get(input.threadId) as { pinned: number } | undefined;
    return c?.pinned === 1;
  }

  /** The last list each machine gave for a harness, by "host provider" (in memory only). */
  private lastLists = new Map<string, CatalogModel[]>();

  /**
   * The lane held work should move to, and a note for every alternative: why it qualifies or not.
   * Alternatives are its home, the home policy's fallbacks, then spread_lanes. Each is checked on
   * the thread's own machine when Cloudroom can say (its model listed there, the list readable,
   * the thread's permission mode supported). When it can't, a spread lane is unknown and never
   * chosen. Its own lanes go by the list its machine last gave, and fail without one; only a
   * thread with no machine to ask has them judged as before, except that a model known only from threads someone
   * started by hand is not proof the lane runs. A lane whose account is unknown is never a target
   * (home is always allowed back). Of those that qualify, agent work (P2, P3) takes a local lane
   * with a free slot first; then the most slack per day to the reset, then a lane with no account limit, in order.
   */
  private async chooseLane(input: DispatchInput, priority: Priority, home: Lane, current: Lane, now: number, s: GovernorSettings): Promise<{ lane: Lane | null; notes: string[] }> {
    const host = input.hostId ?? null;
    const homePolicy = matchPolicies(listPolicies(this.db, { enabledOnly: true }), home.provider, home.model)[0];
    const own = [home, ...parseLanes(homePolicy?.fallbacks ?? '')];
    const lanes: Lane[] = [...own, ...parseLanes(s.spread_lanes)].filter(
      (l, i, all) => !covers(l, current) && all.findIndex((x) => sameLane(x, l)) === i && this.routeAllows(input, l) && this.keyAllows(input, l, now, s),
    );
    // A spread lane is chosen only once verified on the thread's machine; its own fallbacks keep the old judgement.
    const spread = (l: Lane) => !own.some((x) => sameLane(x, l));
    if (!lanes.length) return { lane: null, notes: [] };
    let catalog: Map<string, CatalogModel[]> | undefined;
    if (this.port.threadCatalog) {
      try {
        catalog = await this.port.threadCatalog(input.threadId, [...new Set(lanes.map((l) => l.provider))], host);
      } catch {
        catalog = undefined;
      }
      // Nothing at all: with no machine to ask, its own fallbacks are judged as before and a spread
      // lane is unknown. A machine that is known but answered nothing is a failure there, as is a
      // list missing for one provider while others came back.
      if (catalog && catalog.size === 0) catalog = undefined;
      if (catalog) this.rememberContextLimits(input.threadId, catalog);
      for (const [provider, models] of catalog ?? []) if (host && models.length) this.lastLists.set(`${host} ${provider}`, models);
    }
    const asked = !!this.port.threadCatalog && host !== null;
    const mode = input.permissionMode ?? null;
    const notes: string[] = [];
    const ok: { lane: Lane; order: number; local: boolean; score: number | null }[] = [];
    lanes.forEach((listed, order) => {
      let lane = listed;
      let why: string | null = null;
      if (!sameLane(lane, home) && this.laneKind(lane, host) === 'unverified') why = 'its account is unknown';
      else if (!catalog && spread(listed)) why = 'could not be verified on this thread’s machine';
      else if (!catalog && this.readyProviders && !this.readyProviders.has(lane.provider)) why = `${lane.provider} is not ready`;
      else if (catalog || asked) {
        // When the machine answered nothing, its own fallbacks go by the list last read there, if any.
        const models = catalog ? catalog.get(lane.provider) : this.lastLists.get(`${host} ${lane.provider}`);
        const usable = models?.filter((m) => !m.selectedOnly);
        const match = lane.model ? usable?.find((m) => m.model === lane.model) : (usable?.find((m) => m.isDefault) ?? usable?.[0]);
        if (!models) why = 'its model list could not be read on this thread’s machine';
        else if (!match) why = 'not available on this thread’s machine';
        else {
          lane = { ...lane, model: match.model };
          why = permissionWhy(match.permissionModes, mode);
        }
      } else if (this.seenOnlyOnThreads(lane)) why = 'seen only on threads started by hand, so not known to run here';
      if (!why) {
        const outage = this.providerBlock(lane, host, input.threadId, now, s);
        if (outage) why = outage.why;
      }
      if (!why) {
        const cap = this.laneCapacity(lane, input.threadId, priority, now, s, host, !!catalog);
        if (cap.ok) ok.push({ lane, order, local: priority >= 2 && this.laneKind(lane, host) === 'local' && this.hasFreeSlot(lane, now, s, host), score: cap.score });
        else why = 'no budget to spare';
      }
      notes.push(`${laneName(lane)}: ${why ?? 'qualifies'}`);
    });
    ok.sort((a, b) =>
      a.local !== b.local
        ? (a.local ? -1 : 1)
        : (a.score === null) !== (b.score === null)
          ? (a.score === null ? 1 : -1)
          : a.score !== null && b.score !== null && a.score !== b.score
            ? b.score - a.score
            : a.order - b.order,
    );
    return { lane: ok[0]?.lane ?? null, notes };
  }

  /** Every policy of a lane has a slot free for agent work now (a full local lane is a queue). */
  private hasFreeSlot(lane: Lane, now: number, s: GovernorSettings, host: string | null): boolean {
    return this.policiesFor(lane.provider, lane.model).every((p) => this.load(p, now, s, host).active < p.max_concurrent - p.reserved_slots);
  }

  /** A lane whose model the governor knows only from threads running it (no list from the harness). */
  private seenOnlyOnThreads(lane: Lane): boolean {
    const row = lane.model
      ? (this.db.prepare(`SELECT observed_from FROM model_caps WHERE provider = ? AND model = ? AND in_catalog = 1`).get(lane.provider, lane.model) as { observed_from: string | null } | undefined)
      : (this.db.prepare(`SELECT observed_from FROM model_caps WHERE provider = ? AND in_catalog = 1 ORDER BY observed_from IS NULL DESC LIMIT 1`).get(lane.provider) as { observed_from: string | null } | undefined);
    return row?.observed_from === 'threads';
  }

  /** Record that held work found no other model, once until the reasons change. */
  private noteNoLane(threadId: string, priority: Priority, detail: string): void {
    const last = this.db.prepare(`SELECT detail FROM governor_events WHERE kind = 'no_lane' AND thread_id = ? ORDER BY id DESC LIMIT 1`).get(threadId) as { detail: string } | undefined;
    if (last?.detail !== detail) this.event('no_lane', { thread_id: threadId, priority, detail });
  }

  /**
   * Whether a lane could take this thread's work on budget alone, and its score: slack per day
   * to the reset of its tightest account window (null for a lane with no account limit).
   * P0 is judged as P1, so it only moves to a lane that has budget beyond its reserve.
   * `measured` is false when an account it spends records no use: it may have room, but nothing
   * shows it, so it gets no score and ranks after every lane whose room is known.
   */
  /** Why a lane cannot take work of this tier now (rate limited, past its line, at its hard stop, down), or null when it has room: the words behind laneCapacity. */
  laneWhyNot(lane: Lane, threadId: string, priority: Priority, now = this.clock.now(), s = this.settings(), host: string | null = null, scoped = false): string | null {
    const size = this.sizeWhy(lane, threadId);
    if (size) return size;
    if (!scoped && this.readyProviders && !this.readyProviders.has(lane.provider)) return `${lane.provider} is not ready`;
    const down = this.providerBlock(lane, host, threadId, now, s);
    if (down) return down.why;
    const tier: Priority = priority === 0 ? 1 : priority;
    for (const policy of this.policiesFor(lane.provider, lane.model)) {
      const load = this.load(policy, now, s, host);
      const adm = admit(policy, { ...load, active: 0, activeP0: 0, msSinceLastLaunch: Number.MAX_SAFE_INTEGER, intervalFactor: 1 }, now);
      if (!allows(adm, tier)) return adm.holdReason ?? 'no room';
      const q = this.accountOf(policy, host);
      if (q && !openReset(s, q, now) && threadDayBurn(this.db, threadId, q, now).pct >= s.thread_day_cap_pct) return `this thread used its daily share of ${q}`;
    }
    return null;
  }

  /** Whether an urgent (P0) start could use this lane's reserve now: never a lane that is rate limited, down or exhausted. */
  laneOpensP0(lane: Lane, threadId: string, now: number, s: GovernorSettings, host: string | null, scoped: boolean): boolean {
    if (this.sizeWhy(lane, threadId)) return false;
    if (!scoped && this.readyProviders && !this.readyProviders.has(lane.provider)) return false;
    if (this.providerBlock(lane, host, threadId, now, s)) return false;
    const policies = this.policiesFor(lane.provider, lane.model);
    if (!policies.length) return false;
    return policies.every((policy) => admit(policy, { ...this.load(policy, now, s, host), active: 0, activeP0: 0, msSinceLastLaunch: Number.MAX_SAFE_INTEGER, intervalFactor: 1 }, now).p0);
  }

  laneCapacity(lane: Lane, threadId: string, priority: Priority, now = this.clock.now(), s = this.settings(), host: string | null = null, scoped = false): { ok: boolean; score: number | null; measured: boolean } {
    const no = { ok: false, score: null, measured: true };
    if (this.sizeWhy(lane, threadId)) return no;
    if (!scoped && this.readyProviders && !this.readyProviders.has(lane.provider)) return no;
    if (this.providerBlock(lane, host, threadId, now, s)) return no;
    const policies = this.policiesFor(lane.provider, lane.model);
    const tier: Priority = priority === 0 ? 1 : priority;
    let score: number | null = null;
    let measured = true;
    for (const policy of policies) {
      const load = this.load(policy, now, s, host);
      const adm = admit(policy, { ...load, active: 0, activeP0: 0, msSinceLastLaunch: Number.MAX_SAFE_INTEGER, intervalFactor: 1 }, now);
      if (!allows(adm, tier)) return no;
      const q = this.accountOf(policy, host);
      if (q && !openReset(s, q, now) && threadDayBurn(this.db, threadId, q, now).pct >= s.thread_day_cap_pct) return no;
      const view = this.budget(policy, now, s, host).quota;
      if (view?.state === 'ok' && !view.measured) measured = false;
      const t = view?.tightest;
      if (t) score = Math.min(score ?? Infinity, t.slack / t.ttrDays);
    }
    return { ok: true, score: measured ? score : null, measured };
  }

  /** A thread past its daily share of an account it would run on (thread_day_cap_pct). */
  private threadOverDayCap(threadId: string, policies: ModelPolicy[], now: number, s: GovernorSettings, host: string | null): { reason: string; until: number } | null {
    for (const q of new Set(policies.map((p) => this.accountOf(p, host)).filter((x): x is string => !!x))) {
      if (openReset(s, q, now)) continue;
      const b = threadDayBurn(this.db, threadId, q, now);
      if (b.pct >= s.thread_day_cap_pct) {
        return { reason: `this thread used ${round1(b.pct)} points of the ${q} account today (its daily share is ${s.thread_day_cap_pct})`, until: b.day.endsAt };
      }
    }
    return null;
  }

  private laneRow(threadId: string): LaneRow | undefined {
    return this.db.prepare(`SELECT * FROM thread_lanes WHERE thread_id = ?`).get(threadId) as LaneRow | undefined;
  }

  /** Count checks in a row on which each moved thread's home lane is eligible again. */
  private async laneTicks(now: number, s: GovernorSettings): Promise<void> {
    for (const row of this.db.prepare(`SELECT * FROM thread_lanes`).all() as LaneRow[]) {
      const home: Lane = { provider: row.home_provider, model: row.home_model };
      const c = this.db.prepare(`SELECT priority, host_id FROM thread_class WHERE thread_id = ?`).get(row.thread_id) as { priority: Priority; host_id: string | null } | undefined;
      const priority = c?.priority ?? 2;
      if (now - row.last_tick_at < s.return_tick_gap_ms) continue;
      const scoped = !!this.port.threadCatalog && !!this.threadPreset(row.thread_id);
      let available = true;
      if (scoped) {
        try {
          const catalog = await this.port.threadCatalog!(row.thread_id, [home.provider], c?.host_id);
          available = catalog.get(home.provider)?.some(m => !m.selectedOnly && (!home.model || m.model === home.model)) ?? false;
        } catch {
          available = false;
        }
      }
      if (available && this.laneCapacity(home, row.thread_id, priority, now, s, c?.host_id ?? null, scoped).ok) {
        this.db.prepare(`UPDATE thread_lanes SET return_ok_ticks = return_ok_ticks + 1, last_tick_at = ? WHERE thread_id = ?`).run(now, row.thread_id);
      } else if (row.return_ok_ticks !== 0) {
        this.db.prepare(`UPDATE thread_lanes SET return_ok_ticks = 0, last_tick_at = ? WHERE thread_id = ?`).run(now, row.thread_id);
      }
    }
  }

  /**
   * The account a policy's budget comes from: its own quota_provider, else its provider when that
   * is one exact provider whose account reports usage. Null: the token budget.
   */
  quotaProviderFor(policy: ModelPolicy): string | null {
    if (policy.quota_provider) return policy.quota_provider;
    if (policy.provider.includes('*')) return null;
    const r = this.db.prepare(`SELECT observed_at FROM quota_state WHERE provider = ?`).get(policy.provider) as { observed_at: number } | undefined;
    if (r && r.observed_at > 0) return policy.provider;
    return this.db.prepare(`SELECT 1 FROM host_accounts WHERE provider = ?`).get(policy.provider) ? policy.provider : null;
  }

  // ---------------------------------------------------------------- providers

  /** Providers the host reported ready at the last check; null until the first check. */
  private readyProviders: Set<string> | null = null;
  /** Every provider the host knows, ready or not (null until read). */
  private allProviderIds: Set<string> | null = null;

  /** How Cloudroom shows each provider (null until read). */
  providerInfoList: ProviderInfo[] | null = null;
  /** Threads Cloudroom listed at the last read: you can give any of them a preset or priority. */
  listedThreads = new Set<string>();
  /** Titles as Cloudroom's list last gave them, for threads Optimus never saw start. */
  listedTitles = new Map<string, string>();

  readyProviderList(): string[] | null {
    return this.readyProviders ? [...this.readyProviders] : null;
  }

  /**
   * Read which providers the host has ready, and give each one that no policy covers (and each
   * provider a thread has run on) a policy of its own, so nothing runs ungoverned. A provider is
   * given one only once: a policy the operator deletes is not added again.
   */
  /** The last good read of each machine's ready providers, and whether the latest refresh missed any. */
  private providerReads = new Map<string, { at: number; ready: string[]; name?: string }>();

  /** Only a recent answer from this machine can rule out a start. The fleet union is for discovery. */
  private harnessHold(provider: string, host: string | null, now: number, s: GovernorSettings): string | null {
    if (!host) return null;
    const local = this.providerReads.get(host);
    const fresh = (at: number) => at <= now && now - at < s.quota_stale_ms;
    if (!local || !fresh(local.at) || local.ready.includes(provider)) {
      // A launch error is direct evidence even when the provider list is absent or misleading.
      const missing = this.db.prepare(`SELECT * FROM lane_blocks WHERE provider = ? AND host_id = ? AND model = ''
        AND kind = 'missing' AND until > ?`).get(provider, host, now) as LaneBlock | undefined;
      return missing ? blockWords(missing, this.machines) : null;
    }
    const elsewhere = [...this.providerReads].filter(([id, r]) => id && fresh(r.at) && r.ready.includes(provider))
      .map(([id, r]) => r.name || this.machineName(id));
    const name = this.providerInfoList?.find(p => p.id === provider)?.name || providerLabel(provider);
    return `${name} is not ready on ${local.name || this.machineName(host)}. ${elsewhere.length ? 'Ready on ' + elsewhere.join(', ') + '.' : 'Choose another harness.'}`;
  }

  private providersMissed: string[] = [];
  private providerSync: Promise<string[]> | null = null;

  /** Never two refreshes at once: a second caller gets the one already running. */
  syncProviders(now = this.clock.now(), s = this.settings()): Promise<string[]> {
    this.providerSync ??= this.refreshProviders(now, s).finally(() => {
      this.providerSync = null;
    });
    return this.providerSync;
  }

  /** How old the provider names and lists are, and which machines the latest refresh could not read. */
  providerAge(): { at: number | null; missed: string[] } {
    const times = [...this.providerReads.values()].map((r) => r.at);
    return { at: times.length ? Math.min(...times) : null, missed: this.providersMissed };
  }

  /** Each machine is read by itself: one that is slow or gone keeps its last good list and blanks nobody else's. */
  private async readProviders(now: number): Promise<string[] | null> {
    let hosts: { id: string; name: string }[] = [];
    try {
      hosts = (await this.port.providerHosts?.()) ?? [];
    } catch (err) {
      this.log('warn', `listing machines failed: ${msg(err)}`);
    }
    const asked = hosts.length ? hosts : [{ id: '', name: 'Cloudroom' }];
    const missed: string[] = [];
    let good = 0;
    await Promise.all(
      asked.map(async (h) => {
        try {
          const ready = await this.port.providers(h.id || undefined);
          this.providerReads.set(h.id, { at: now, ready, name: h.name });
          good++;
        } catch (err) {
          missed.push(h.name);
          const day = Math.floor(now / 86_400_000) * 86_400_000;
          const warned = this.db.prepare(`INSERT INTO parent_told (key, at) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET at = excluded.at WHERE parent_told.at < ?`).run(`listing-providers|${h.id}`, now, day);
          if (warned.changes) this.log('warn', `listing providers on ${h.name} failed: ${msg(err)}`);
        }
      }),
    );
    this.providersMissed = missed.sort();
    // A machine that is no longer connected stops counting, once the list of machines itself was read.
    if (hosts.length) for (const id of this.providerReads.keys()) if (!hosts.some((h) => h.id === id)) this.providerReads.delete(id);
    return good || this.providerReads.size ? [...new Set([...this.providerReads.values()].flatMap((r) => r.ready))] : null;
  }

  private keepProviders(): void {
    const value = JSON.stringify({ reads: [...this.providerReads], info: this.providerInfoList });
    this.db.prepare(`INSERT OR REPLACE INTO governor_settings (key, value) VALUES (?, ?)`).run(PROVIDER_SNAPSHOT, value);
  }

  private restoreProviders(): void {
    const row = this.db.prepare(`SELECT value FROM governor_settings WHERE key = ?`).get(PROVIDER_SNAPSHOT) as { value: string } | undefined;
    if (!row) return;
    try {
      const kept = JSON.parse(row.value) as { reads: [string, { at: number; ready: string[] }][]; info: ProviderInfo[] | null };
      this.providerReads = new Map(kept.reads);
      this.readyProviders = new Set(kept.reads.flatMap(([, r]) => r.ready));
      this.providerInfoList = kept.info;
    } catch {
      // unreadable: the next refresh replaces it
    }
  }

  private async refreshProviders(now: number, s: GovernorSettings): Promise<string[]> {
    const ready = await this.readProviders(now);
    if (!ready) return [];
    this.readyProviders = new Set(ready);
    let listed: Set<string> | null = null;
    if (this.port.allProviders) {
      try {
        listed = new Set(await this.port.allProviders());
      } catch (err) {
        this.log('warn', `listing every provider failed: ${msg(err)}`);
      }
    }
    if (this.port.providerInfo) {
      try {
        this.providerInfoList = await this.port.providerInfo();
      } catch (err) {
        this.log('warn', `reading provider names failed: ${msg(err)}`);
      }
    }
    this.keepProviders();
    // Every provider's model list, ready or not: a harness Cloudroom can't call ready yet (still
    // starting, or one that reports readiness its own way) still shows its models, marked not ready.
    if (this.port.models) {
      for (const provider of new Set([...ready, ...(listed ?? []), ...(this.providerInfoList ?? []).map((p) => p.id)])) {
        try {
          const models = await this.port.models(provider);
          this.noteCatalogRead(provider, null, models.length ? 'ok' : 'empty', models.length);
          if (models.length) {
            recordCatalog(this.db, provider, models, now);
            noteSourcesFor(this.db, provider, models.map((m) => m.model), now);
          }
        } catch (err) {
          if (this.readyProviders.has(provider)) this.log('warn', `reading ${provider}'s models failed: ${msg(err)}`);
        }
      }
    }
    // A harness whose model list Cloudroom can't read (an ACP agent such as Hermes often reports
    // none) still offers the models its threads run on: count those as its list, so a preset can
    // pick them. A harness with a real list keeps only that list.
    if (this.port.listThreads) {
      try {
        const seen = new Map<string, Set<string>>();
        for (const t of await this.port.listThreads()) {
          this.listedThreads.add(t.id);
          if (!t.providerId || !t.model) continue;
          const set = seen.get(t.providerId) ?? new Set<string>();
          set.add(t.model);
          seen.set(t.providerId, set);
        }
        for (const [provider, models] of seen) {
          if (catalogKnown(this.db, provider)) continue;
          recordCatalog(this.db, provider, [...models].map((model) => ({ model })), now, 'threads');
          noteSourcesFor(this.db, provider, [...models], now);
        }
      } catch (err) {
        this.log('warn', `listing threads failed: ${msg(err)}`);
      }
    }
    if (listed) {
      this.allProviderIds = listed.size ? listed : null;
      try {
        const fleet = this.port.fleetProviders ? await this.port.fleetProviders() : listed;
        if (fleet) await repointRemovedHarnesses(this, fleet, this.readyProviders);
      } catch (err) {
        this.log('warn', `moving models off a removed harness failed: ${msg(err)}`);
      }
    }
    if (!s.auto_policies) return [];
    const seen = (this.db.prepare(`SELECT DISTINCT provider FROM thread_class WHERE provider IS NOT NULL`).all() as { provider: string }[]).map((r) => r.provider);
    const all = listPolicies(this.db);
    const added: string[] = [];
    for (const provider of new Set([...ready, ...seen])) {
      if (all.some((p) => p.model_pattern === '*' && globMatch(p.provider, provider))) continue;
      if (this.db.prepare(`SELECT 1 FROM auto_policy_seen WHERE provider = ?`).get(provider)) continue;
      const id = `auto-${provider.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '')}`;
      try {
        upsertPolicy(
          this.db,
          {
            id,
            display_name: `${provider} (added automatically)`,
            provider,
            model_pattern: '*',
            max_concurrent: s.auto_max_concurrent,
            reserved_slots: Math.min(1, s.auto_max_concurrent - 1),
            window_seconds: 18000,
            window_token_budget: 20_000_000,
            reserved_budget_pct: 0.1,
            min_launch_interval_ms: 2000,
            p3_pause_pct: 0.7,
            p2_pause_pct: 0.85,
            hard_stop_pct: 0.97,
            quota_provider: null,
            fallbacks: '',
            enabled: 1,
          },
          now,
        );
      } catch (err) {
        this.log('warn', `adding a policy for ${provider} failed: ${msg(err)}`);
        continue;
      }
      this.db.prepare(`INSERT OR REPLACE INTO auto_policy_seen (provider, policy_id, created_at) VALUES (?, ?, ?)`).run(provider, id, now);
      this.event('auto_policy', { policy_id: id, detail: `${provider} had no policy; added one with ${s.auto_max_concurrent} slots${isAcp(provider) ? '. Its account is unknown, so it runs only when picked and is never a fallback; set quota_provider (the account it spends) or upstream local to change that' : ''}` });
      added.push(id);
    }
    return added;
  }

  // ---------------------------------------------------------------- lifecycle events

  /**
   * A thread's turn ended (idle/failed), or it was archived or deleted. Frees its slot. A thread
   * that is gone keeps its class in thread_seen unless it was deleted.
   */
  async threadEnded(threadId: string, why: string, opts: { gone?: boolean; deleted?: boolean } = {}): Promise<void> {
    if (this.endOfStalledTurn(threadId, opts.gone ?? false)) {
      endKeyTurn(this.db, threadId, this.clock.now());
      return;
    }
    const lease = this.lease(threadId);
    if (lease) await this.readTokens(threadId);
    endKeyTurn(this.db, threadId, this.clock.now());
    if (lease) {
      await this.readTokens(threadId);
      this.release(lease, why);
      // A turn that ran and ended normally: its provider works. A pending resume is never touched here: a started turn already removed any older
      // one, and one made while this turn ended (the hard stop landed during the token read) is still owed.
      if (why === 'thread idle' && lease.status === 'running') {
        if (!(await this.answeredNothing(threadId, lease.acquired_at))) this.providerWorks(threadId, lease.acquired_at);
        await this.noteOutcomeCompleted(threadId);
      }
    }
    if (opts.gone) {
      this.contextLimits.delete(threadId);
      this.manualStops.delete(threadId);
      // A thread that is gone can't finish a provider's try; let another turn try it.
      this.db.prepare(`UPDATE provider_health SET trial_thread = NULL, trial_until = 0 WHERE trial_thread = ?`).run(threadId);
      this.db.transaction(() => {
        this.removeWaiter(threadId);
        this.db.prepare(`DELETE FROM reroute_guard WHERE thread_id = ?`).run(threadId);
        this.db.prepare(`DELETE FROM resume_pending WHERE thread_id = ?`).run(threadId);
        if (opts.deleted) {
          this.db.prepare(`DELETE FROM thread_seen WHERE thread_id = ?`).run(threadId);
          this.db.prepare('DELETE FROM governor_settings WHERE key IN (?, ?)').run(`__context_used:${threadId}`, `__context_prompt:${threadId}`);
          this.contextLimits.delete(threadId);
        }
        else this.keepClass('thread_id = ?', threadId);
        this.db.prepare(`DELETE FROM thread_class WHERE thread_id = ?`).run(threadId);
      })();
    } else {
      await this.maybeResume(threadId);
    }
    if (lease) await this.recheck();
  }

  /**
   * A stopped thread is asked to carry on; its message then waits for a slot like any other.
   * The pending row is removed only once the message is sent, so a failed send is retried by the
   * control loop and the thread is never left stopped.
   */
  private async maybeResume(threadId: string): Promise<void> {
    const pending = this.db.prepare(`SELECT thread_id, requested_at FROM resume_pending WHERE thread_id = ?`).get(threadId) as { thread_id: string; requested_at: number } | undefined;
    if (!pending) return;
    // Only when its lane can start it: a resume sent into a hard stop is held, starts again at the next gap and is stopped again (Dec 24, 23:15).
    // The pending row stays, and the control loop sends the one resume once the lane's quota admits the thread's tier.
    const held = this.resumeHold(threadId);
    if (held) {
      if (!this.resumeHoldNoted.has(threadId)) this.event('resume_deferred', { thread_id: threadId, detail: held });
      this.resumeHoldNoted.add(threadId);
      return;
    }
    this.resumeHoldNoted.delete(threadId);
    // One send at a time per thread. The row stays until the message is sent, so a failed send or a crash leaves it for the next pass and the thread
    // is never left stopped; it is then removed only if it is still this pause's row (a new start already removed it, a newer pause replaced it).
    if (this.resumeInFlight.has(threadId)) return;
    this.resumeInFlight.add(threadId);
    const seq = this.pauseSeq.get(threadId) ?? 0;
    try {
      // Each pause gets its own text: Cloudroom holds a message identical to one that already ran five times, which would strand the sixth resume.
      await this.port.sendMessage(threadId, `${this.settings().resume_message}\n\n(Paused at ${new Date(pending.requested_at).toISOString()}.)`);
    } catch (err) {
      this.log('warn', `resuming ${threadId} failed: ${msg(err)}`);
      this.event('resume_failed', { thread_id: threadId, detail: `${msg(err)}; will try again` });
      return;
    } finally {
      this.resumeInFlight.delete(threadId);
    }
    // Only this pause's row: a newer pause (a different time, or the same time but a later pause) keeps its own.
    if ((this.pauseSeq.get(threadId) ?? 0) === seq) this.db.prepare(`DELETE FROM resume_pending WHERE thread_id = ? AND requested_at = ?`).run(threadId, pending.requested_at);
    this.event('resumed', { thread_id: threadId, detail: 'asked to carry on; waits for a slot' });
  }

  /** Threads whose deferred resume was already logged, so a long hold logs once. */
  private resumeHoldNoted = new Set<string>();

  /** Threads whose resume is being sent now: the idle event and the control loop can reach one pending row together, and only one sends. */
  private resumeInFlight = new Set<string>();

  /** Counts a thread's pauses in this process. A send that finishes after a newer pause (even one stamped with the same time) leaves that pause's row alone. */
  private pauseSeq = new Map<string, number>();

  /**
   * Why a stopped thread's resume must wait, or null when it can be sent. A quota hold on the thread's own lane (the hard stop, a used-up
   * window, a rate limit, the budget, the pace line, the daily cap) defers it; a slot or launch-interval hold clears in seconds and the
   * resumed message simply waits for it. A thread whose lane or tier is unknown is resumed as before.
   */
  private resumeHold(threadId: string): string | null {
    const lane = this.threadLane(threadId);
    const row = this.db.prepare(`SELECT priority, host_id FROM thread_class WHERE thread_id = ?`).get(threadId) as { priority: number; host_id: string | null } | undefined;
    if (!lane || !row) return null;
    const now = this.clock.now();
    const s = this.settings();
    const priority = row.priority as Priority;
    for (const p of this.policiesFor(lane.provider, lane.model)) {
      const load = this.load(p, now, s, row.host_id ?? null);
      // A budget that fell back to tokens because account usage can't be read never stops running work (enforceHardStops skips it), so it
      // must not keep a resume waiting either: the resume would be held at the door, not stopped in a loop.
      if (load.degraded) continue;
      const adm = admit(p, load, now);
      const kind = holdKindFor(adm, priority);
      if (kind && kind !== 'slots' && kind !== 'interval' && kind !== 'operator') return adm.holdReason ?? `${p.display_name} has no budget for this tier now`;
    }
    return null;
  }

  /** A message the governor held was cancelled by the user before it ran. */
  messageCancelled(threadId: string): void {
    this.db.transaction(() => {
      this.removeWaiter(threadId);
      this.db.prepare(`DELETE FROM reroute_guard WHERE thread_id = ?`).run(threadId);
    })();
  }

  /**
   * A turn failed on a provider rate limit: hold the thread's policies until the provider says the
   * limit lifts. Only windows reported as blocked count, and with several blocked the latest reset
   * wins. Without a blocked window with a reset time, hold for rate_limit_hold_ms.
   */
  rateLimited(threadId: string, windows: RateLimitWindow[]): void {
    const policyIds = this.threadPolicies(threadId);
    if (!policyIds.length) return;
    const now = this.clock.now();
    const blocked = windows.filter((w) => w.status === 'blocked' && typeof w.resetsAtMs === 'number' && w.resetsAtMs > now).map((w) => w.resetsAtMs as number);
    const until = blocked.length ? Math.max(...blocked) : now + this.settings().rate_limit_hold_ms;
    const put = this.db.prepare(
      `INSERT INTO model_state (policy_id, provider_hold_until, provider_hold_reason) VALUES (?, ?, 'rate limited')
       ON CONFLICT(policy_id) DO UPDATE SET provider_hold_until = MAX(provider_hold_until, excluded.provider_hold_until), provider_hold_reason = 'rate limited'`,
    );
    for (const id of policyIds) {
      put.run(id, until);
      this.event('rate_limited', { policy_id: id, thread_id: threadId, detail: `held until ${new Date(until).toISOString()}` });
    }
  }

  // ---------------------------------------------------------------- recovery

  /**
   * A turn failed. A rate limit first holds its policies (as before). Then, if recovery is on,
   * the failure is classified and the turn is queued to run again after a backoff, through the
   * dispatch checkpoint, so the retry waits for slots and budget like any start and can move to a
   * fallback lane. Failures that a retry can't fix, a turn past its retry cap, a policy past its
   * hourly retry limit (a storm), and a person's own thread (P1, unless allowed) are left for a
   * person, with an event saying why. Each failed request is handled once, even if the event
   * arrives twice.
   */
  /** The lane a thread's last admitted turn ran on, and its task. A message that was only held or moved never changes it. */
  private outcomeLane(threadId: string): { provider: string | null; model: string | null; role: string } | undefined {
    const role = (this.db.prepare(`SELECT role FROM thread_class WHERE thread_id = ?`).get(threadId) as { role: string } | undefined)?.role;
    const a = this.db.prepare(`SELECT provider, model FROM last_admitted WHERE thread_id = ?`).get(threadId) as { provider: string | null; model: string | null } | undefined;
    return a && role ? { ...a, role } : undefined;
  }

  /** A turn ended normally: counted for the model it ran on, with the most context it used when Cloudroom says. Shown only, never scored. */
  private async noteOutcomeCompleted(threadId: string): Promise<void> {
    const c = this.outcomeLane(threadId);
    if (!c?.provider || !c.model) return;
    let used: number | null = null;
    try {
      used = (await this.port.contextUsage?.(threadId)) ?? null;
    } catch {
      used = null;
    }
    recordCompleted(this.db, c.provider, c.model, c.role, this.clock.now(), used, threadId);
  }

  /** Count a failed turn against the model it ran on: only what says something about the model is quality; the rest is shown, never scored. */
  private noteOutcomeFailure(f: FailedTurn, now: number): void {
    const c = this.outcomeLane(f.threadId);
    if (c?.provider && c.model) recordFailure(this.db, c.provider, c.model, c.role, failureKind(f.category, f.interruptionReason), now, f.threadId);
  }

  async turnFailed(f: FailedTurn, rateLimitWindows: RateLimitWindow[] = []): Promise<void> {
    const now = this.clock.now();
    if (f.failedAt !== undefined && !this.recentFailure(f.failedAt, now)) return;
    const v = classifyFailure(f);
    if (f.category === 'rate-limit' && v.cls !== 'too-big') this.rateLimited(f.threadId, rateLimitWindows);
    const s = this.settings();
    // A turn someone stopped on purpose (a person, a preemption, a stall restart) is not a failure
    // to retry: whoever stopped it decides what comes next.
    if (f.interruptionReason === 'manual-stop') {
      // Our own stall stop is also reported as manual by Cloudroom.
      if (!this.stallStopRequests.has(f.requestId)) this.manualStops.add(f.threadId);
      return;
    }
    if (this.manualStops.has(f.threadId)) return;
    // Cloudroom's own idle stop of a turn the governor is already restarting: one restart is enough.
    if (f.interruptionReason === 'provider-turn-idle' && v.cls !== 'too-big' && this.stalledLately(f.threadId, now)) return;
    const policyId = this.threadPolicies(f.threadId)[0] ?? null;
    const claimed = this.db
      .prepare(
        `INSERT OR IGNORE INTO recovery_attempts (request_id, thread_id, policy_id, attempt, failure, action, due_at, at, detail)
         VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
      )
      .run(f.requestId, f.threadId, policyId, f.attemptNumber, v.cls, now, v.why);
    if (claimed.changes === 0) return; // already handled
    if (v.cls !== 'too-big') this.noteOutcomeFailure(f, now);
    if (v.cls === 'too-big') {
      const failedLane = this.outcomeLane(f.threadId) ?? this.threadLane(f.threadId);
      await this.measurePrompt({ threadId: f.threadId });
      const size = refusedTokens(f.text) ?? promptSize(this.db, f.threadId);
      if (size > promptSize(this.db, f.threadId)) keepPromptSize(this.db, f.threadId, size);
      // A size only estimated, and tiny, says nothing about the model: the measurement is missing.
      const measured = refusedTokens(f.text) !== null || size >= 8_000;
      // After a restart the machine's listed sizes aren't read yet: an estimate then records nothing rather than lower a size it can't see.
      const known = refusedTokens(f.text) !== null || this.contextLimits.has(f.threadId);
      if (known && measured && failedLane?.provider && failedLane.model) recordRefusal(this.db, { provider: failedLane.provider, model: failedLane.model }, size, refusedTokens(f.text) !== null, this.contextLimits.get(f.threadId)?.get(`${failedLane.provider}:${failedLane.model}`));
    }
    const done = (action: string, detail: string, dueAt: number | null = null) =>
      this.db.prepare(`UPDATE recovery_attempts SET action = ?, detail = ?, due_at = ? WHERE request_id = ?`).run(action, detail, dueAt, f.requestId);
    if (v.cls !== 'missing' && v.cls !== 'start' && v.cls !== 'too-big' && countsAsOutage(f)) {
      const provider = (this.db.prepare(`SELECT provider FROM thread_class WHERE thread_id = ?`).get(f.threadId) as { provider: string | null } | undefined)?.provider;
      if (provider) this.providerFailed(provider, f.threadId, f.category ?? `HTTP ${f.httpStatus}`, now, s);
    }
    if (!s.recovery_enabled) {
      done('off', `${v.why}; recovery is off`);
      return;
    }
    const priority = this.threadPriority(f.threadId);
    const lane = this.threadLane(f.threadId);
    const host = this.threadHost(f.threadId);
    // Signed out, gone or out of quota is about the account or the model, not this turn: the lane closes whoever's thread it was.
    const closed =
      lane && ((v.cls === 'missing' && host) || v.cls === 'signed-out' || v.cls === 'model-gone' || v.cls === 'quota-out') ? this.closeFailedLane(v.cls, lane, host, f.threadId, now, s, rateLimitWindows) : null;
    // Cloudroom's provider-retry plugin retries these itself, up to four times; the parent hears of it only after that.
    const cloudroomRetries = v.cls !== 'too-big' && v.cls !== 'missing' && f.attemptNumber < 5 && (f.category === 'overloaded' || (f.interruptionReason === 'host-daemon-restarted' && !f.turnStartedBeforeBoot));
    // A closed account is told of once however many of the parent's threads it stops; a gone model, per thread left behind.
    const why = closed ? blockWords(closed, this.machines) : v.why;
    const key = closed && closed.kind !== 'model-gone' && closed.kind !== 'missing' ? `${closed.provider}:${closed.model}:${closed.host_id}:${closed.since}` : f.threadId;
    const tell = (next: string) => this.tellParent(f.threadId, `${why}. ${next}`, now, key);
    const escalate = async (detail: string, next?: string) => {
      done('escalated', next ? detail : `${detail}; left for you`);
      this.event('recovery_escalated', { policy_id: policyId, thread_id: f.threadId, priority, detail });
      if (!cloudroomRetries) await tell(next ?? 'Look at the thread and decide what to do.');
    };

    if (v.cls === 'missing' && (!closed || (!f.inputAccepted && !f.threadStarted))) {
      return escalate(`not retried: ${why}`, 'Start it on another lane.');
    }
    // Never replay interactive work already accepted by the provider without opting in.
    if (priority === 1 && !s.recovery_retry_interactive && (v.cls !== 'start' || f.inputAccepted)) {
      done('left', `${why}; a person's thread, left for them`);
      return;
    }
    if (v.cls === 'too-big') {
      if (!lane || promptSize(this.db, f.threadId) <= 0) return escalate(`not retried: ${v.why}; its input size is unavailable`, 'Split the job or use a bigger model.');
      const row = this.db.prepare('SELECT project_id FROM thread_class WHERE thread_id = ?').get(f.threadId) as { project_id: string | null };
      const input: DispatchInput = { threadId: f.threadId, providerId: lane.provider, model: lane.model, hostId: host,
        projectId: row.project_id, attempt: 'start-turn', fromComposer: false, title: null, metadata: null, originPluginId: null, parentThreadId: null, initiator: 'agent' };
      const held = await this.sizeGate(input, priority ?? s.default_priority as Priority, now, s);
      if (!held) return escalate(`not retried: ${v.why}; its input size is unavailable`, 'Split the job or use a bigger model.');
      const gaveUp = held.sendAt === null;
      if (f.noRequest && !gaveUp) {
        done(this.threadLane(f.threadId)?.model !== lane.model ? 'moved' : 'left', held.reason);
        await this.tellParent(f.threadId, `${held.reason}. The failed launch has no request to retry; send the message again.`, now, `size-no-request|${f.threadId}`);
        return;
      }
      done(gaveUp ? 'escalated' : 'retry', held.reason, held.sendAt ?? null);
      if (!gaveUp && !f.noRequest) {
        try { await this.port.retryTurn(f.threadId, f.requestId, held.sendAt ?? now + 60_000, held.reason); }
        catch (err) { return escalate(`retry failed to queue (${msg(err)}); ${v.why}`); }
      }
      return;
    }
    if (!v.retry && !closed) return escalate(`not retried: ${v.why}`);
    const retriesSoFar = Math.max(0, f.attemptNumber - 1);
    // A sign-in can take hours: the pauses grow to an hour, so this is about a day of tries.
    const cap = closed?.kind === 'signed-out' ? SIGN_IN_TRIES : Math.min(v.maxRetries || s.recovery_max_attempts, s.recovery_max_attempts);
    if (retriesSoFar >= cap) return escalate(`gave up after ${f.attemptNumber} ${f.attemptNumber === 1 ? 'try' : 'tries'}: ${v.why}`);
    const policyIds = this.threadPolicies(f.threadId);
    if (policyIds.length) {
      const marks = policyIds.map(() => '?').join(',');
      const recent = (
        this.db
          // Stall restarts share the limit, as they do when a stall is restarted.
          .prepare(`SELECT COUNT(*) AS n FROM recovery_attempts WHERE action IN ('retry', 'restart') AND at >= ? AND policy_id IN (${marks})`)
          .get(now - 3_600_000, ...policyIds) as { n: number }
      ).n;
      if (recent >= s.recovery_storm_limit) {
        return escalate(`not retried: ${recent} retries and restarts on ${policyIds.join(', ')} in the last hour (limit ${s.recovery_storm_limit}); ${v.why}`);
      }
    }

    // A read that fails must not lose the retry: Cloudroom refuses it itself when the thread no longer failed.
    const readStatus = () => this.port.threadStatus(f.threadId).catch(() => 'error');
    const status = await readStatus();
    if (status === null) {
      done('gone', 'the thread no longer exists');
      return;
    }
    if (status !== 'error') {
      // Something newer is already running on the thread: replaying the old turn would repeat work.
      done('superseded', `the thread is running again; ${v.why}`);
      return;
    }

    let wait = v.delays?.[retriesSoFar] ?? backoffMs(retriesSoFar + 1, s.recovery_backoff_ms, s.recovery_backoff_max_ms, this.rand);
    if (v.cls === 'rate-limit' && policyIds.length) {
      const marks = policyIds.map(() => '?').join(',');
      const until = (
        this.db.prepare(`SELECT COALESCE(MAX(provider_hold_until), 0) AS u FROM model_state WHERE policy_id IN (${marks})`).get(...policyIds) as { u: number }
      ).u;
      // No point retrying before the provider lifts the limit; the checkpoint would only hold it.
      wait = Math.max(wait, until - now);
    }
    // Cloudroom's retry replays the failed model unless the harness changed, so only that counts as another model.
    let moved: Lane | null = null;
    if (v.cls === 'start' && retriesSoFar === 1 && lane) moved = await this.moveOffFailed(f.threadId, lane, host, priority, now, s, true, now + wait);
    if (closed?.kind === 'signed-out') {
      wait = Math.max(0, closed.until - now);
      await tell('Optimus runs it again once someone signs in.');
    } else if (closed && lane) {
      moved = await this.moveOffFailed(f.threadId, lane, host, priority, now, s, closed.kind !== 'model-gone', now + wait);
      if (closed.kind === 'missing' && moved && f.noRequest) {
        done('moved', `${why}; moved to ${laneName(moved)} with no request to retry`);
        await tell(`Moved it to ${laneName(moved)}. Check the thread before sending the message again.`);
        return;
      }
      if (closed.kind === 'missing' && !moved) return escalate(`not retried: ${why}`, 'Start it on another lane.');
      if (closed.kind === 'quota-out' && !moved) {
        // No retry weeks ahead: by then the thread may be finished or replaced, and nothing may wake it.
        return escalate(`not retried: ${why}; no other model of its preset can take it`, 'Send it your message again after that, or start it on another model.');
      } else if (closed.kind === 'model-gone' && !moved) {
        return escalate(`not retried: ${why}; no other model of its preset can take it`, 'Start it again on another model.');
      } else if (closed.kind === 'model-gone' && moved && moved.provider === lane.provider) {
        done('moved', `${why}; moved to ${laneName(moved)}: send it the message again`);
        await tell(`Moved it to ${laneName(moved)}: send it your message again.`);
        return;
      }
    }
    if (v.compact) {
      try {
        await this.port.compactThread(f.threadId);
      } catch (err) {
        return escalate(`not retried: compacting the context failed (${msg(err)}); ${v.why}`);
      }
    }
    const dueAt = now + wait;
    if (dueAt - (f.failedAt ?? now) > 86_400_000) return escalate('not retried: the retry would be more than a day after the failure');
    if ((await readStatus()) !== 'error' || this.manualStops.has(f.threadId)) return void done('superseded', 'the thread moved on');
    const nth = retriesSoFar + 1;
    try {
      await this.port.retryTurn(f.threadId, f.requestId, dueAt, `${REASON_PREFIX}: retry ${nth} after ${v.why}`);
    } catch (err) {
      // Cloudroom keeps one retry per failed turn, so its provider-retry plugin and Optimus never both run it.
      if (/already has a retry waiting/.test(msg(err))) return void done('left', `${v.why}; a retry already waits`);
      if (/no longer failed|no failed turn|newer message|was stopped/.test(msg(err))) return void done('superseded', `the thread moved on; ${v.why}`);
      return escalate(`retry failed to queue (${msg(err)}); ${v.why}`);
    }
    const detail = `${why}; retry ${nth} of ${cap}${moved ? ` on ${laneName(moved)}` : ''}${v.compact ? ' after compacting' : ''} ${closed?.kind === 'quota-out' && !moved ? 'then' : `in ${duration(wait)}`}`;
    done('retry', detail, dueAt);
    this.event('retry_scheduled', { policy_id: policyId, thread_id: f.threadId, priority, detail });
  }

  /**
   * A turn that ended "normally" with only the provider's quota error as its reply (GitHub Copilot does this). Cloudroom cannot retry a completed
   * turn, so the lane closes and a thread Optimus can move is told to carry on. Once per reply.
   */
  async quotaReply(threadId: string, replyId: string, failedAt = this.clock.now()): Promise<void> {
    const now = this.clock.now();
    if (!this.recentFailure(failedAt, now) || this.manualStops.has(threadId)) return;
    const s = this.settings();
    const lane = this.threadLane(threadId);
    if (!lane) return;
    const requestId = `quota:${replyId}`;
    const policyId = this.threadPolicies(threadId)[0] ?? null;
    const claimed = this.db
      .prepare(
        `INSERT OR IGNORE INTO recovery_attempts (request_id, thread_id, policy_id, attempt, failure, action, due_at, at, detail)
         VALUES (?, ?, ?, 1, 'quota-out', 'pending', NULL, ?, 'the account is out of monthly quota')`,
      )
      .run(requestId, threadId, policyId, now);
    if (claimed.changes === 0) return;
    const done = (action: string, detail: string) => this.db.prepare(`UPDATE recovery_attempts SET action = ?, detail = ? WHERE request_id = ?`).run(action, detail, requestId);
    const outcome = this.outcomeLane(threadId);
    if (outcome?.provider && outcome.model) recordFailure(this.db, outcome.provider, outcome.model, outcome.role, 'other', now, threadId);
    const host = this.threadHost(threadId);
    const closed = this.closeFailedLane('quota-out', lane, host, threadId, now, s, []);
    const why = blockWords(closed, this.machines);
    const priority = this.threadPriority(threadId);
    if (!s.recovery_enabled || (priority === 1 && !s.recovery_retry_interactive)) return void done('left', `${why}; left for you`);
    const idle = async () => (await this.port.threadStatus(threadId).catch(() => null)) === 'idle' && !this.manualStops.has(threadId);
    if (!(await idle())) return void done('superseded', 'the thread moved on');
    const moved = await this.moveOffFailed(threadId, lane, host, priority, now, s, true, now);
    if (!moved) {
      done('escalated', `${why}; no other model of its preset can take it`);
      return this.tellParent(threadId, `${why}. Send it your message again after that, or start it on another model.`, now, `${closed.provider}:${closed.since}`);
    }
    try {
      if (!(await idle())) return void done('superseded', 'the thread moved on');
      await this.port.sendMessage(threadId, `${REASON_PREFIX}: your last reply was only the provider's "monthly quota exceeded" error. You are now on ${laneName(moved)}: carry on with the last request.`);
      done('retry', `${why}; moved to ${laneName(moved)} and asked to carry on`);
    } catch (err) {
      done('escalated', `${why}; moved to ${laneName(moved)} but could not ask it to carry on: ${msg(err)}`);
      await this.tellParent(threadId, `${why}. Moved to ${laneName(moved)}. Send it your message again.`, now);
    }
  }

  /** A failure whose handling never finished (a restart or a hung call cut it off) is told, not left silent. */
  private async finishUnhandled(now: number): Promise<void> {
    const rows = this.db
      .prepare(`SELECT request_id, thread_id, policy_id, detail FROM recovery_attempts WHERE action = 'pending' AND failure != 'stall' AND at <= ? AND at >= ?`)
      .all(now - UNFINISHED_MS, Math.max(this.startedAt, now - 86_400_000)) as { request_id: string; thread_id: string; policy_id: string | null; detail: string | null }[];
    for (const r of rows) {
      let status: string | null;
      try {
        status = await this.port.threadStatus(r.thread_id);
      } catch {
        continue;
      }
      const set = (action: string, detail: string) =>
        this.db.prepare(`UPDATE recovery_attempts SET action = ?, detail = ? WHERE request_id = ? AND action = 'pending'`).run(action, detail, r.request_id).changes;
      if (status !== 'error' || this.manualStops.has(r.thread_id)) {
        set('superseded', `the thread moved on; ${r.detail}`);
        continue;
      }
      if (await this.port.recoveryPending?.(r.thread_id).catch(() => true)) continue;
      const detail = `${r.detail}; Optimus did not finish handling it, left for you`;
      if (!set('escalated', detail)) continue; // its handler finished meanwhile
      this.event('recovery_escalated', { policy_id: r.policy_id, thread_id: r.thread_id, detail });
      await this.tellParent(r.thread_id, `${r.detail}. Optimus did not finish handling it: look at the thread, then run it again or archive it.`, now);
    }
  }

  private recentFailure(at: number, now: number): boolean {
    return at >= Math.max(this.startedAt, now - 86_400_000) && at <= now;
  }

  private silentCheckedAt = -Infinity;
  private silentWarnedAt = -Infinity;

  /** Also catch failures that never emitted turn.failed. This path only contacts the parent. */
  private async reportSilentErrors(now: number): Promise<void> {
    // Once a minute is plenty for a ten-minute rule; the control pass itself runs every few seconds.
    if (!this.port.listThreads || now - this.silentCheckedAt < 60_000) return;
    this.silentCheckedAt = now;
    const threads = await this.port.listThreads('error').catch(err => {
      if (now - this.silentWarnedAt >= 3_600_000) {
        this.silentWarnedAt = now;
        this.log('warn', `listing failed threads failed: ${msg(err)}`);
      }
      return [];
    });
    for (const t of threads) {
      const at = t.lastActivityAt ?? t.updatedAt;
      if (t.status !== 'error' || t.archivedAt != null || t.deletedAt != null || this.manualStops.has(t.id)) continue;
      if (at == null || !this.recentFailure(at, now) || now - at < 600_000) continue;
      if (t.parentThreadId && this.db.prepare('SELECT 1 FROM parent_told WHERE key = ?').get(`${t.parentThreadId}|${t.id}`)) continue;
      if (this.db.prepare("SELECT 1 FROM recovery_attempts WHERE thread_id = ? AND at >= ? AND action = 'moved'").get(t.id, at)) continue;
      if (this.db.prepare("SELECT 1 FROM governor_events WHERE thread_id = ? AND at >= ? AND kind = 'rerouted'").get(t.id, at)) continue;
      if (this.port.recoveryPending) {
        if (await this.port.recoveryPending(t.id).catch(() => true)) continue;
      } else {
        if (t.queuedMessageCount || t.dispatchingMessageCount || await this.port.threadStatus(t.id).catch(() => null) !== 'error') continue;
        if (this.db.prepare("SELECT 1 FROM recovery_attempts WHERE thread_id = ? AND at >= ? AND action = 'retry' AND due_at >= ?").get(t.id, at, now)) continue;
      }
      await this.tellParent(t.id, 'It has been in error for at least 10 minutes with no retry queued. Check it and start it on another lane or archive it.', now);
    }
  }

  /** Close the lane a turn answered signed out, gone or out of quota on. */
  private closeFailedLane(kind: BlockKind, lane: Lane, host: string | null, threadId: string, now: number, s: GovernorSettings, windows: RateLimitWindow[]): LaneBlock {
    const policy = this.policiesFor(lane.provider, lane.model)[0];
    const account = (policy && this.accountOf(policy, host)) || lane.provider;
    const resets = (this.db.prepare(`SELECT accepted_resets_at AS at FROM quota_window_state WHERE provider IN (?, ?) AND model IS NULL`).all(account, lane.provider) as { at: number | null }[]).map((r) => r.at);
    const block = closeLane(this.db, kind, lane, host, account, now, (strikes) =>
      kind === 'quota-out' ? monthlyReset([...resets, ...windows.map((w) => w.resetsAtMs ?? null)], now) : now + (kind === 'model-gone' ? 86_400_000 : this.cooldownMs(strikes, s)),
    );
    if (block.since === now) this.event('lane_closed', { thread_id: threadId, detail: blockWords(block, this.machines) });
    return block;
  }

  /**
   * Move a failed thread to another model of its preset that can take it, another harness first;
   * `otherHarness`: only another harness. Null: it stays where it is.
   */
  private async moveOffFailed(threadId: string, from: Lane, host: string | null, priority: Priority | null, now: number, s: GovernorSettings, otherHarness: boolean, since: number): Promise<Lane | null> {
    const move = await this.recoveryTarget(threadId, from, host, priority, now, s, otherHarness);
    if (!move || this.manualStops.has(threadId)) return null;
    const status = await this.port.threadStatus(threadId).catch(() => null);
    if (status !== 'error' && status !== 'idle') return null;
    return this.applyRecoveryMove(threadId, from, priority, move, since);
  }

  /** Check the concrete model against the same route and budget as dispatch, before changing the thread. */
  private async recoveryTarget(threadId: string, from: Lane, host: string | null, priority: Priority | null, now: number, s: GovernorSettings, otherHarness: boolean) {
    const presetId = this.threadPreset(threadId);
    const preset = presetId ? getPreset(this.db, presetId) : undefined;
    if (!s.reroute_enabled || !preset || this.handState(threadId).pinned) return null;
    if (!await this.measurePrompt({ threadId })) return null;
    const catalog = await this.catalogForPreset(threadId, preset, host);
    const usable = this.presetCandidates(preset, host, catalog, from, this.threadPermissionMode(threadId), threadId).filter(c => c.usable);
    const tier = priority ?? (s.default_priority as Priority);
    const row = this.db.prepare('SELECT project_id FROM thread_class WHERE thread_id = ?').get(threadId) as { project_id: string | null } | undefined;
    if (!row) return null;
    const candidates = usable.filter(c => c.lane.provider !== from.provider);
    if (!otherHarness) candidates.push(...usable.filter(c => c.lane.provider === from.provider));
    for (const c of candidates) {
      const target = await this.concreteLane(c.lane);
      if (!target || covers(target, from) || !this.laneCapacity(target, threadId, tier, now, s, host, !!catalog).ok) continue;
      const input: DispatchInput = {
        threadId, providerId: target.provider, model: target.model, hostId: host, projectId: row.project_id,
        attempt: 'start-turn', fromComposer: false, title: null, metadata: null, originPluginId: null, parentThreadId: null,
      };
      if (!this.gate(input, tier, now, s)) return { target, home: usable[0]!.lane, effort: preset.effort };
    }
    return null;
  }

  private async applyRecoveryMove(threadId: string, from: Lane, priority: Priority | null, move: { target: Lane; home: Lane; effort: Preset['effort'] }, since: number): Promise<Lane | null> {
    const { target, home, effort } = move;
    if (this.sizeWhy(target, threadId)) return null;
    try {
      await this.port.updateThread(threadId, target.provider, target.model, effort);
    } catch (err) {
      this.event('reroute_failed', { thread_id: threadId, priority: priority ?? undefined, detail: `to ${laneName(target)}: ${msg(err)}` });
      return null;
    }
    this.db.prepare(`UPDATE thread_class SET provider = ?, model = ?, set_provider = ?, set_model = ? WHERE thread_id = ?`)
      .run(target.provider, target.model, target.provider, target.model, threadId);
    this.keepHome(threadId, home, target, since);
    this.event('rerouted', { thread_id: threadId, priority: priority ?? undefined, detail: `${laneName(from)} → ${laneName(target)}: its turn failed on ${laneName(from)}` });
    return target;
  }

  /** Tell a failed subagent's parent, once per `key` (the thread until it works again, or a closed lane). */
  private async tellParent(threadId: string, words: string, now: number, key = threadId, early = false): Promise<void> {
    const parent = await this.port.threadParent?.(threadId).catch(() => null);
    if (!parent || parent === threadId || this.manualStops.has(parent)) return;
    const status = await this.port.threadStatus(parent).catch(() => null);
    if (status !== 'active' && status !== 'idle') return;
    const told = `${parent}|${key}`;
    const mark = this.db.prepare('INSERT OR IGNORE INTO parent_told (key, at) VALUES (?, ?)');
    if (!mark.run(told, now).changes) return;
    try {
      await this.port.sendMessage(parent, `${REASON_PREFIX}: your subagent @thread:${threadId} failed: ${words}`);
      if (key !== threadId && !early) mark.run(`${parent}|${threadId}`, now);
    } catch (err) {
      this.db.prepare(`DELETE FROM parent_told WHERE key = ?`).run(told);
      this.log('warn', `telling ${parent} about the failed ${threadId} failed: ${msg(err)}`);
    }
  }

  /** The lanes closed now, one plain line each, for the page. */
  blockLines(now = this.clock.now()): string[] {
    return laneBlocks(this.db, now).map((b) => blockWords(b, this.machines));
  }

  // ---------------------------------------------------------------- stalled turns

  /** Progress seen per running turn, between checks. Rebuilt from the thread's events after a restart. */
  private stallWatch = new Map<string, StallWatch>();

  /**
   * Threads whose stalled turn the governor stopped, and when, until that turn's own idle (or
   * error) arrives. Its lease was released at the stop, so that late event must not release the
   * lease of the restarted turn. In memory: after a plugin restart the control loop's own reading
   * of the thread's status frees what an event would have.
   */
  private stalledStops = new Map<string, number>();
  /** Only our own stop of this request may be followed by an automatic restart. */
  private stallStopRequests = new Map<string, number>();

  /**
   * True when this idle or error ends the turn the governor stopped as stalled and the restarted
   * turn already holds a new lease: it is left alone. Each stop swallows at most one event.
   */
  private endOfStalledTurn(threadId: string, gone: boolean): boolean {
    const stoppedAt = this.stalledStops.get(threadId);
    if (stoppedAt === undefined) return false;
    this.stalledStops.delete(threadId);
    if (gone || this.clock.now() - stoppedAt > STALL_RECENT_MS) return false;
    const lease = this.lease(threadId);
    if (!lease || lease.acquired_at < stoppedAt) return false;
    this.log('info', `${threadId}: the stopped stalled turn ended; its restart keeps its slot`);
    return true;
  }

  /** A stall of this thread was handled in the last few minutes. */
  private stalledLately(threadId: string, now: number): boolean {
    return !!this.db
      .prepare(`SELECT 1 FROM recovery_attempts WHERE thread_id = ? AND request_id LIKE 'stall:%' AND at >= ? LIMIT 1`)
      .get(threadId, now - STALL_RECENT_MS);
  }

  /**
   * From the control loop: find running turns that make no progress and restart them. A turn is
   * read at most once a minute; it is stalled when no progress event (or token growth) came for
   * `stall_after_ms`, or Cloudroom's idle watchdog fired on it with nothing since. A turn waiting
   * on a person's answer, on background work or on its machine is not stalled.
   */
  private async checkStalls(now: number, s: GovernorSettings, active: { lease: LeaseRow; grew: boolean }[]): Promise<void> {
    for (const [request, at] of this.stallStopRequests) if (now - at > STALL_RECENT_MS) this.stallStopRequests.delete(request);
    if (!s.stall_enabled) {
      this.stallWatch.clear();
      return;
    }
    const seen = new Set<string>();
    for (const { lease, grew } of active) {
      const id = lease.thread_id;
      seen.add(id);
      let w = this.stallWatch.get(id);
      if (!w || w.turn !== lease.acquired_at) w = newWatch(lease.acquired_at);
      if (grew) w = { ...w, lastProgressAt: now };
      this.stallWatch.set(id, w);
      if (now - w.probedAt < STALL_PROBE_MS) continue;
      const key = stallKey(id, lease.acquired_at);
      const handled = this.db.prepare(`SELECT action, at FROM recovery_attempts WHERE request_id = ?`).get(key) as { action: string; at: number } | undefined;
      // A stop that failed is tried again; so is one left pending for minutes (the plugin stopped
      // mid-way). Otherwise this turn was restarted, escalated or left already.
      const again = handled?.action === 'stop_failed' || (handled?.action === 'pending' && now - handled.at >= STALL_RECENT_MS);
      if (handled && !again) continue;
      let a: TurnActivity;
      try {
        a = await this.port.turnActivity(id);
      } catch (err) {
        this.log('warn', `reading the progress of ${id} failed: ${msg(err)}`);
        this.stallWatch.set(id, { ...w, probedAt: now });
        continue;
      }
      w = observe(w, a, now);
      this.stallWatch.set(id, w);
      const why = stallReason(w, a, now, s.stall_after_ms, s.stall_open_item_ms);
      if (!why) continue;
      let waiting: string | null;
      try {
        waiting = await this.port.turnWaitingOn(id);
      } catch (err) {
        this.log('warn', `reading what ${id} waits on failed: ${msg(err)}`);
        continue;
      }
      if (waiting) {
        // Quiet for a reason: the clock starts again from here.
        this.stallWatch.set(id, { ...w, lastProgressAt: now });
        continue;
      }
      const cur = this.lease(id);
      if (!cur || cur.status !== 'running' || cur.acquired_at !== lease.acquired_at) continue; // stopped or ended meanwhile
      await this.restartStalled(cur, key, again, why, now, s, isSilent(w, a));
    }
    for (const id of [...this.stallWatch.keys()]) if (!seen.has(id)) this.stallWatch.delete(id);
  }

  /**
   * Stop a stalled turn and queue it again through the checkpoint (by the stalled turn's own
   * request id when it can be read), with a reason that restates the thread's goal. The turn's
   * slot is freed right after the stop, so the restart is admitted like any start and gets a
   * lease, and a stall check, of its own. Recorded in `recovery_attempts` (failure `stall`, keyed by the turn), so a
   * turn is handled once. Left for a person, with a `stall_escalated` event: a thread past
   * `stall_max_restarts` restarts in 24 hours, a policy past the hourly storm limit (retries and
   * restarts together), a turn that can't be stopped twice, and a restart that can't be queued.
   * A person's own (P1) thread is left alone unless `recovery_retry_interactive` is on; the
   * Director (role `director`) is always restarted, and each of its stalls gets a
   * `director_stalled` event.
   */
  private async restartStalled(lease: LeaseRow, key: string, stopFailedBefore: boolean, why: string, now: number, s: GovernorSettings, silent = false): Promise<void> {
    const id = lease.thread_id;
    let status: string | null;
    try {
      status = await this.port.threadStatus(id);
    } catch (err) {
      this.log('warn', `reading ${id} failed: ${msg(err)}`);
      return;
    }
    if (status !== 'active') return; // it ended (or went) by itself since: nothing stuck to restart
    const policyIds = this.threadPolicies(id);
    const policyId = policyIds[0] ?? null;
    const priority = this.threadPriority(id) ?? lease.priority;
    const director = lease.role === 'director';
    if (!stopFailedBefore) {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO recovery_attempts (request_id, thread_id, policy_id, attempt, failure, action, due_at, at, detail)
           VALUES (?, ?, ?, 0, 'stall', 'pending', NULL, ?, ?)`,
        )
        .run(key, id, policyId, now, why);
      if (director) this.event('director_stalled', { policy_id: policyId, thread_id: id, priority, detail: why });
    }
    const done = (action: string, detail: string, attempt: number | null = null) =>
      this.db
        .prepare(`UPDATE recovery_attempts SET action = ?, detail = ?, due_at = ?, attempt = COALESCE(?, attempt) WHERE request_id = ?`)
        .run(action, detail, action === 'restart' ? now : null, attempt, key);
    const escalate = async (detail: string) => {
      done('escalated', detail);
      this.event('stall_escalated', { policy_id: policyId, thread_id: id, priority, detail });
      await this.tellParent(id, `Stalled. ${detail}. Check the thread and choose another lane.`, now);
    };

    const from = this.threadLane(id);
    if (silent && !stopFailedBefore && from?.model) this.silentStall(from, id, policyId, now);
    if (priority === 1 && !director && !s.recovery_retry_interactive) {
      const detail = `${why}; a person's thread, left for them`;
      done('left', detail);
      this.event('stall_left', { policy_id: policyId, thread_id: id, priority, detail });
      return;
    }
    const restarts = (
      this.db
        .prepare(`SELECT COUNT(*) AS n FROM recovery_attempts WHERE thread_id = ? AND failure = 'stall' AND action = 'restart' AND at >= ?`)
        .get(id, now - STALL_RESTART_WINDOW_MS) as { n: number }
    ).n;
    // A zero limit means detect only. Check for a safe destination before stopping anything.
    const atLimit = restarts >= s.stall_max_restarts;
    const movedRecently = this.db.prepare(`SELECT 1 FROM recovery_attempts WHERE thread_id = ? AND failure = 'stall'
      AND action = 'restart' AND attempt > ? AND at >= ?`).get(id, s.stall_max_restarts, now - STALL_RESTART_WINDOW_MS);
    // A silent turn restarts on another model of the preset, never the same one, unless someone pinned it or there is no preset to choose from.
    const keeps = silent && (this.handState(id).pinned || !this.threadPreset(id));
    const elsewhere = silent && !keeps;
    const move = s.stall_max_restarts > 0 && from && (elsewhere ? !(atLimit && movedRecently) : atLimit && !movedRecently)
      ? await this.recoveryTarget(id, from, this.threadHost(id), priority, now, s, false) : null;
    if (elsewhere && !move && !atLimit) return escalate(`not restarted: no other model of its preset has room; ${why}`);
    if (atLimit && !move) {
      return escalate(`not restarted: ${restarts} ${restarts === 1 ? 'restart' : 'restarts'} in the last 24 h (limit ${s.stall_max_restarts}); ${why}`);
    }
    if (policyIds.length) {
      const marks = policyIds.map(() => '?').join(',');
      const recent = (
        this.db
          .prepare(`SELECT COUNT(*) AS n FROM recovery_attempts WHERE action IN ('retry', 'restart') AND at >= ? AND policy_id IN (${marks})`)
          .get(now - 3_600_000, ...policyIds) as { n: number }
      ).n;
      if (recent >= s.recovery_storm_limit) {
        return escalate(`not restarted: ${recent} retries and restarts on ${policyIds.join(', ')} in the last hour (limit ${s.recovery_storm_limit}); ${why}`);
      }
    }

    // The stalled turn's own request, so the retry re-runs that turn and not another one.
    let asked: string | null = null;
    try {
      asked = await this.port.latestTurnRequestId(id);
    } catch (err) {
      this.log('warn', `reading the turn request of ${id} failed: ${msg(err)}`);
    }
    if (this.manualStops.has(id) || this.lease(id)?.acquired_at !== lease.acquired_at || await this.port.threadStatus(id).catch(() => null) !== 'active') {
      return void done('superseded', 'the thread moved on');
    }
    if (keeps) await this.tellParent(id, `${why}. Its model is pinned or it has no preset, so it is restarted on the same model. Check it, or start it on another lane.`, now, `early|${id}`, true);
    if (asked) this.stallStopRequests.set(asked, now);
    try {
      await this.port.stopThread(id);
    } catch (err) {
      if (asked) this.stallStopRequests.delete(asked);
      if (stopFailedBefore) return escalate(`stopping it failed twice (${msg(err)}); ${why}`);
      done('stop_failed', `${why}; stopping it failed (${msg(err)}), will try again`);
      this.event('stop_failed', { policy_id: policyId, thread_id: id, priority, detail: `stalled (${why}): ${msg(err)}; will try again` });
      return;
    }
    // The slot is free from here: the restart goes through admission like any start and gets a
    // lease (and a stall check) of its own. The stopped turn's own idle, whenever it arrives, must
    // not release that new lease.
    const held = this.lease(id);
    if (held && held.acquired_at === lease.acquired_at) this.release(held, `stalled; stopped to restart (${why})`, false);
    this.stalledStops.set(id, now);
    this.stallWatch.delete(id);
    const stopped = async () => {
      const state = await this.port.threadStatus(id).catch(() => null);
      return !this.manualStops.has(id) && (state === 'stopping' || state === 'idle' || state === 'error');
    };
    if (move && from) {
      if (!(await stopped())) return void done('superseded', 'the thread moved on');
      if (!(await this.applyRecoveryMove(id, from, priority, move, now))) return escalate(`stopped but could not move to ${laneName(move.target)}. ${why}`);
    }
    const n = restarts + 1;
    const limit = move ? Math.max(n, s.stall_max_restarts) : s.stall_max_restarts;
    let goal: string | null = null;
    try {
      goal = await this.port.threadGoal(id);
    } catch (err) {
      this.log('warn', `reading the goal of ${id} failed: ${msg(err)}`);
    }
    if (!(await stopped())) return void done('superseded', 'the thread moved on');
    // A retry on the same harness replays the original model. A new message uses the new one.
    let asMessage = move != null && move.target.provider === from?.provider;
    let turnNote = 'sent as a message';
    if (!asMessage) {
      try {
        const queued = await this.port.restartTurn(id, asked, now, `${REASON_PREFIX}: ${restartReason(n, limit, why, goal)}`);
        if (!asked) turnNote = `its turn request couldn't be read, so Cloudroom picked turn ${queued ?? '(not reported)'}`;
        else if (queued && queued !== asked) turnNote = `turn ${asked}, queued by Cloudroom as ${queued}`;
        else turnNote = `turn ${asked}`;
        if (asked && queued && queued !== asked) this.log('info', `${id}: asked to restart turn ${asked}, Cloudroom queued ${queued}`);
      } catch (err) {
        // Cloudroom wouldn't queue the stopped turn again: ask the thread to carry on instead.
        this.log('warn', `queuing the stalled turn of ${id} again failed (${msg(err)}); sending a message instead`);
        if (!(await stopped())) return void done('superseded', 'the thread moved on');
        turnNote = msg(err);
        asMessage = true;
      }
    }
    if (asMessage) {
      try {
        await this.port.sendMessage(id, resumeMessage(why, goal));
        turnNote = 'sent as a message';
      } catch (err) {
        return escalate(`stopped, but the restart couldn't be queued (${turnNote}; ${msg(err)}); ${why}`);
      }
    }
    const detail = `${why}; stopped it${move ? `, moved to ${laneName(move.target)}` : ''} and queued restart ${n} of ${limit}${asMessage ? ' as a message' : ''}${goal ? ', restating its goal' : ''}`;
    done('restart', `${detail}; ${turnNote}`, n);
    this.event('stall_restarted', { policy_id: policyId, thread_id: id, priority, detail: asked || asMessage ? detail : `${detail} (${turnNote})` });
  }

  /** Note a turn that answered nothing; a second one of the same model within two hours closes that model for new starts. */
  private silentStall(lane: Lane, threadId: string, policyId: string | null, now: number): void {
    const name = `${lane.provider}:${lane.model}`;
    this.event('silent_stall', { policy_id: policyId, thread_id: threadId, detail: name });
    const n = (this.db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'silent_stall' AND detail = ? AND at > ?`).get(name, now - SILENT_WINDOW_MS) as { n: number }).n;
    if (n < 2) return;
    const block = closeLane(this.db, 'silent', lane, null, lane.provider, now, (strikes) => now + silentPause(strikes));
    if (block.since === now) this.event('lane_closed', { thread_id: threadId, detail: blockWords(block, this.machines) });
  }

  // ---------------------------------------------------------------- provider outages

  /**
   * A provider that keeps failing, as a circuit breaker: `outage_failures` network or provider
   * failures in a row within `outage_window_ms` of the first mark it down for `outage_cooldown_ms`.
   * While it is down, agent work moves to a fallback lane or waits, and no lane moves onto it.
   * After the cooldown it is half-open: one turn at a time tries it (the trial) while other agent
   * work keeps waiting a short, jittered while or moves, and no lane moves onto it. The trial
   * failing marks it down again for twice as long (up to `outage_cooldown_max_ms`); a turn that
   * ends normally clears it. With no failure for a while after the pause (`outage_window_ms`, or
   * the last cooldown if longer) the half-open state lapses and failures count from scratch.
   */
  providerOutage(provider: string, now = this.clock.now()): { reason: string; until: number } | null {
    const h = this.health(provider);
    return h && h.down_until > now ? { reason: `${provider} is down (${h.reason ?? 'repeated failures'})`, until: h.down_until } : null;
  }

  /**
   * Why agent work of this thread can't start on the provider now: it is down, or it is back from a
   * pause and another turn is its one try. Null: go ahead.
   */
  private providerBlock(lane: Lane, host: string | null, threadId: string, now: number, s: GovernorSettings): { reason: string; until: number; why: string } | null {
    const unavailable = this.harnessHold(lane.provider, host, now, s);
    if (unavailable) return { reason: unavailable, until: now + 60_000, why: unavailable };
    const closed = laneBlock(this.db, lane, host, now);
    if (closed) {
      const why = blockWords(closed, this.machines);
      return { reason: why, until: closed.until, why };
    }
    const { provider } = lane;
    const down = this.providerOutage(provider, now);
    if (down) return { ...down, why: `${provider} is down` };
    const h = this.health(provider);
    if (!h || !this.halfOpen(h, now, s)) return null;
    if (h.trial_thread !== null && h.trial_thread !== threadId && h.trial_until > now) {
      const wait = Math.round(TRIAL_WAIT_MS * (0.8 + 0.4 * Math.min(1, Math.max(0, this.rand()))));
      return { reason: `${provider} is back from an outage and another turn is trying it first`, until: now + wait, why: `${provider} is being tried after an outage` };
    }
    return null;
  }

  /** Back from a pause and not yet shown to work: within the lapse window, or while a trial runs. */
  private halfOpen(h: ProviderHealthRow, now: number, s: GovernorSettings): boolean {
    if (h.opened === 0 || h.down_until > now) return false;
    return now - h.down_until <= this.lapseMs(h, s) || (h.trial_thread !== null && h.trial_until > now);
  }

  /** How long after a pause a failure still counts as the provider failing its try. */
  private lapseMs(h: ProviderHealthRow, s: GovernorSettings): number {
    return Math.max(s.outage_window_ms, this.cooldownMs(h.opened, s));
  }

  private cooldownMs(opened: number, s: GovernorSettings): number {
    return Math.min(s.outage_cooldown_max_ms, s.outage_cooldown_ms * 2 ** Math.max(0, opened - 1));
  }

  /** The thread starts (or moves) onto a half-open provider: it is the one try, unless another turn is. */
  private claimTrial(lane: Lane, host: string | null, threadId: string, now: number, s: GovernorSettings): void {
    claimLane(this.db, lane, host, now, (strikes, kind) => (kind === 'silent' ? silentPause(strikes) : this.cooldownMs(strikes, s)));
    const { provider } = lane;
    const h = this.health(provider);
    if (!h || !this.halfOpen(h, now, s)) return;
    if (h.trial_thread !== null && h.trial_thread !== threadId && h.trial_until > now) return;
    // A try that never reports back (it hangs or is stopped) frees the provider for another after a cooldown.
    this.db.prepare(`UPDATE provider_health SET trial_thread = ?, trial_until = ? WHERE provider = ?`).run(threadId, now + s.outage_cooldown_ms, provider);
  }

  private health(provider: string): ProviderHealthRow | undefined {
    return this.db.prepare(`SELECT * FROM provider_health WHERE provider = ?`).get(provider) as ProviderHealthRow | undefined;
  }

  private providerFailed(provider: string, threadId: string, why: string, now: number, s: GovernorSettings): void {
    const h = this.health(provider) ?? { provider, failures: 0, first_failure_at: 0, down_until: 0, opened: 0, reason: null, trial_thread: null, trial_until: 0 };
    if (h.down_until > now) return; // already down; turns that were running when it went down
    // Back from a pause, one failure sends it back down: the trial's own, or any soon after the pause.
    // Long after the pause the earlier outage no longer counts and failures are counted from scratch.
    const trial = h.opened > 0 && ((h.trial_thread === threadId && h.trial_until > now) || now - h.down_until <= this.lapseMs(h, s));
    const failures = h.failures > 0 && now - h.first_failure_at <= s.outage_window_ms ? h.failures + 1 : 1;
    const first = failures === 1 ? now : h.first_failure_at;
    const put = this.db.prepare(
      `INSERT INTO provider_health (provider, failures, first_failure_at, down_until, opened, reason, trial_thread, trial_until) VALUES (?, ?, ?, ?, ?, ?, NULL, 0)
       ON CONFLICT(provider) DO UPDATE SET failures = excluded.failures, first_failure_at = excluded.first_failure_at,
         down_until = excluded.down_until, opened = excluded.opened, reason = excluded.reason,
         trial_thread = excluded.trial_thread, trial_until = excluded.trial_until`,
    );
    if (failures < s.outage_failures && !trial) {
      put.run(provider, failures, first, 0, 0, why);
      return;
    }
    const opened = trial ? h.opened + 1 : 1;
    const cooldown = this.cooldownMs(opened, s);
    put.run(provider, 0, 0, now + cooldown, opened, why);
    const count = trial ? 'failed again after a pause' : `${failures} failures in a row`;
    this.event('provider_down', { detail: `${provider}: ${count} (${why}); its agent work moves or waits for ${duration(cooldown)}` });
  }

  /** A turn that ended without output, while a model is closed for answering nothing: it is no proof that the model works. */
  private async answeredNothing(threadId: string, startedAt: number): Promise<boolean> {
    if (!this.db.prepare(`SELECT 1 FROM lane_blocks WHERE kind = 'silent' LIMIT 1`).get()) return false;
    const a = await this.port.turnActivity(threadId).catch(() => null);
    // Unread, or not known (a page of echoes), is no proof either.
    return !a || a.itemAt === undefined || a.itemAt === null || a.itemAt < startedAt;
  }

  /** A turn on the thread's provider ended normally: the provider works. */
  private providerWorks(threadId: string, startedAt: number): void {
    this.db.prepare(`DELETE FROM parent_told WHERE substr(key, -length(?)) = ?`).run(`|${threadId}`, `|${threadId}`);
    const lane = this.threadLane(threadId);
    if (!lane) return;
    const { provider } = lane;
    if (openLane(this.db, lane, this.threadHost(threadId), startedAt)) this.event('provider_up', { detail: `${laneName(lane)} works again` });
    const h = this.health(provider);
    if (!h) return;
    this.db.prepare(`DELETE FROM provider_health WHERE provider = ?`).run(provider);
    if (h.opened > 0) this.event('provider_up', { detail: `${provider} works again` });
  }

  /** Policies a thread counts against: its current lease's, else the one it was last classified under. */
  private threadPolicies(threadId: string): string[] {
    const lp = (this.db.prepare(`SELECT policy_id FROM lease_policies WHERE thread_id = ?`).all(threadId) as { policy_id: string }[]).map((r) => r.policy_id);
    if (lp.length) return lp;
    const c = this.db.prepare(`SELECT policy_id FROM thread_class WHERE thread_id = ?`).get(threadId) as { policy_id: string | null } | undefined;
    return c?.policy_id ? [c.policy_id] : [];
  }

  /** Free a thread's slot. `learn`: count how long the turn ran in the policy's average (not for a stalled turn). */
  private release(lease: LeaseRow, why: string, learn = true): void {
    // Two ends of one thread (an archive and a late decision's cleanup) can both hold the same lease row: the second finds it gone and does nothing,
    // so a turn's length is learned once and 'released' is recorded once.
    if (!this.db.prepare(`SELECT 1 FROM leases WHERE thread_id = ?`).get(lease.thread_id)) return;
    const ran = this.clock.now() - lease.acquired_at;
    this.db.transaction(() => {
      // Learn how long a turn lasts here, for the forecast of what running work will still use.
      if (learn && lease.status === 'running' && ran > 0) {
        for (const pid of this.threadPolicies(lease.thread_id)) {
          this.db
            .prepare(
              `INSERT INTO model_state (policy_id, avg_turn_ms) VALUES (?, ?)
               ON CONFLICT(policy_id) DO UPDATE SET avg_turn_ms = CASE WHEN avg_turn_ms IS NULL THEN excluded.avg_turn_ms ELSE 0.8 * avg_turn_ms + 0.2 * excluded.avg_turn_ms END`,
            )
            .run(pid, ran);
        }
      }
      endKeyTurn(this.db, lease.thread_id, this.clock.now());
      this.db.prepare(`DELETE FROM leases WHERE thread_id = ?`).run(lease.thread_id);
      this.db.prepare(`DELETE FROM lease_policies WHERE thread_id = ?`).run(lease.thread_id);
      this.db.prepare(`DELETE FROM reservations WHERE thread_id = ?`).run(lease.thread_id);
    })();
    this.event('released', { policy_id: lease.policy_id, thread_id: lease.thread_id, priority: lease.priority, detail: why });
  }

  // ---------------------------------------------------------------- background loop

  /**
   * One pass of the background loop: read account usage, free slots of threads that ended without
   * an event, record token use, follow up on stops and resumes, enforce hard stops, drop stale
   * holds, and re-ask Cloudroom about held messages.
   */
  async tick(): Promise<{ released: number; tokens: number; waiting: number }> {
    const now = this.clock.now();
    const s = this.settings();
    if (now - this.lastProviderSync >= s.quota_poll_ms) {
      this.lastProviderSync = now;
      // A slow machine must not hold up releasing threads: the refresh finishes by itself.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.syncProviders(now, s), new Promise((done) => (timer = setTimeout(done, PROVIDER_WAIT_MS)))]);
      clearTimeout(timer);
    }
    await this.pollQuotas(now, s);
    if (now - this.lastRoomCheck >= ROOM_CHECK_MS) {
      this.lastRoomCheck = now;
      await this.checkRoom(now, s);
    }
    expireKeyTurns(this.db, now, 6 * 3_600_000);
    for (const r of this.db.prepare(`SELECT thread_id FROM key_turns WHERE thread_id LIKE 'ext:%'`).all() as { thread_id: string }[]) {
      const base = r.thread_id.split('#')[0]!;
      if (!this.db.prepare(`SELECT 1 FROM reservations WHERE thread_id = ?`).get(base)) this.endReservedKeyTurns(base);
    }
    await this.laneTicks(now, s);
    let released = 0;
    let tokens = 0;
    const active: { lease: LeaseRow; grew: boolean }[] = [];
    for (const lease of this.db.prepare(`SELECT * FROM leases`).all() as LeaseRow[]) {
      let status: string | null;
      try {
        status = await this.port.threadStatus(lease.thread_id);
      } catch (err) {
        this.log('warn', `reading ${lease.thread_id} failed: ${msg(err)}`);
        continue;
      }
      if (lease.status === 'preempting') {
        // Free the slot only once the thread has really stopped; never on a timer alone.
        if (status === null || TERMINAL.has(status)) {
          await this.readTokens(lease.thread_id);
          this.release(lease, status === null ? 'stopped thread no longer exists' : `stopped (${status})`);
          if (status !== null) await this.maybeResume(lease.thread_id);
          released++;
        } else {
          tokens += await this.readTokens(lease.thread_id);
          if (lease.preempt_requested_at !== null && now - lease.preempt_requested_at >= s.preempt_timeout_ms) {
            this.db.prepare(`UPDATE leases SET preempt_requested_at = ? WHERE thread_id = ?`).run(now, lease.thread_id);
            try {
              await this.port.stopThread(lease.thread_id);
              this.event('stop_failed', { policy_id: lease.policy_id, thread_id: lease.thread_id, priority: lease.priority, detail: `still ${status} after ${Math.round(s.preempt_timeout_ms / 1000)} s; asked again` });
            } catch (err) {
              this.event('stop_failed', { policy_id: lease.policy_id, thread_id: lease.thread_id, priority: lease.priority, detail: `still ${status}; stop failed again: ${msg(err)}` });
            }
          }
        }
        continue;
      }
      if (status === null) {
        if (lease.missing_since === null) {
          this.db.prepare(`UPDATE leases SET missing_since = ? WHERE thread_id = ?`).run(now, lease.thread_id);
          if (s.missing_grace_ms === 0) {
            this.release(lease, 'thread no longer exists');
            released++;
          }
        } else if (now - lease.missing_since >= s.missing_grace_ms) {
          this.release(lease, 'thread no longer exists');
          released++;
        }
        continue;
      }
      const grew = await this.readTokens(lease.thread_id);
      tokens += grew;
      if (status === 'active') active.push({ lease, grew: grew > 0 });
      // A just-admitted thread can still read idle for a moment, so only trust idle on an older lease.
      if (TERMINAL.has(status) && now - lease.acquired_at >= s.missing_grace_ms) {
        this.release(lease, `thread ${status}`);
        released++;
      }
    }

    // A reservation outlives its lease only if the lease was dropped some other way: clear it.
    this.db.prepare(`DELETE FROM reservations WHERE (expires_at IS NULL AND thread_id NOT IN (SELECT thread_id FROM leases)) OR expires_at < ?`).run(now);

    // Resumes that could not be sent yet.
    for (const r of this.db.prepare(`SELECT thread_id FROM resume_pending WHERE thread_id NOT IN (SELECT thread_id FROM leases)`).all() as { thread_id: string }[]) {
      let status: string | null = null;
      try {
        status = await this.port.threadStatus(r.thread_id);
      } catch {
        continue;
      }
      if (status === null) this.db.prepare(`DELETE FROM resume_pending WHERE thread_id = ?`).run(r.thread_id);
      else if (TERMINAL.has(status)) await this.maybeResume(r.thread_id);
    }

    if (s.stop_at_hard_stop) await this.enforceHardStops(now, s);
    await this.checkStalls(now, s, active);

    await this.finishUnhandled(now);
    if (s.recovery_enabled) await this.reportSilentErrors(now);
    this.db.prepare(`DELETE FROM waiters WHERE last_asked_at < ?`).run(now - s.waiter_stale_ms);
    // A steer can start a held turn without a lease or another dispatch check.
    if (this.port.waiterState) {
      // Rotate through small batches, wrapping to the oldest rows after the cursor reaches the end.
      const rows = this.db.prepare(`SELECT rowid, thread_id, last_asked_at FROM waiters ORDER BY rowid <= ?, rowid LIMIT 8`)
        .all(this.waiterCursor) as { rowid: number; thread_id: string; last_asked_at: number }[];
      this.waiterCursor = rows.at(-1)?.rowid ?? 0;
      const unchanged = this.db.prepare(`SELECT 1 FROM waiters WHERE thread_id = ? AND last_asked_at = ?`);
      await Promise.all(rows.map(async w => {
        const t = await this.port.waiterState!(w.thread_id).catch(() => null);
        // Even an active thread can have a follow-up. A retry claimed by the drain is absent from the queue.
        if (t?.queuedMessageCount === 0 && t.dispatchingMessageCount === 0 && unchanged.get(w.thread_id, w.last_asked_at)) {
          this.removeWaiter(w.thread_id);
        }
      }));
    }
    const waiting = (this.db.prepare(`SELECT COUNT(*) AS n FROM waiters`).get() as { n: number }).n;
    if (waiting > 0 || released > 0) await this.recheck();
    if (now - this.lastPrune > 3_600_000) {
      this.prune(now, s);
      this.lastPrune = now;
    }
    return { released, tokens, waiting };
  }

  /**
   * Read each machine's room and hold new agent work on one that is short of it. The machines are
   * the server's own and every machine a running or waiting thread is on. One that can't be read
   * keeps today's behaviour. Each change is recorded in History and the log.
   */
  private async checkRoom(now: number, s: GovernorSettings): Promise<void> {
    if (!this.port.hostPressure) return;
    const hosts = new Set<string>(['']);
    for (const r of this.db
      .prepare(`SELECT DISTINCT c.host_id FROM thread_class c WHERE c.host_id IS NOT NULL AND (c.thread_id IN (SELECT thread_id FROM leases) OR c.thread_id IN (SELECT thread_id FROM waiters))`)
      .all() as { host_id: string }[])
      hosts.add(r.host_id);
    for (const key of this.busyHosts.keys()) hosts.add(key);
    for (const key of hosts) await this.readRoomOf(key, now, s);
  }

  private async readRoomOf(key: string, now: number, s: GovernorSettings): Promise<void> {
    if (!this.port.hostPressure) return;
    this.roomRead.add(key);
    let p: HostPressure | null = null;
    try {
      p = s.room_guard ? await this.port.hostPressure(key || null) : null;
    } catch (err) {
      this.log('warn', `reading the room on ${key || 'the server'} failed: ${msg(err)}`);
      return; // a machine too busy to answer stays as it was
    }
    const was = this.busyHosts.get(key);
    const room = p ? judgeRoom(p, !!was) : { tight: false, why: null, slow: null };
    if (room.slow) this.slowHosts.set(key, room.slow);
    else this.slowHosts.delete(key);
    const name = this.roomName(key);
    if (room.tight && !was) {
      this.busyHosts.set(key, { why: room.why!, since: now });
      this.event('host_busy', { detail: `${name}: ${room.why}; new agent work there waits` });
      this.noteDecision(`Held new agent work on ${name}: it is short of room`, `${name}: ${room.why}. Running threads carry on; new agent work there waits until it has room, then starts on its own.`, now);
    } else if (room.tight && was) {
      this.busyHosts.set(key, { why: room.why!, since: was.since });
    } else if (!room.tight && was) {
      this.busyHosts.delete(key);
      this.roomBackAt.set(key, now);
      const mins = Math.max(1, Math.round((now - was.since) / 60_000));
      this.event('host_ok', { detail: `${name} has room again after ${mins} min; held work starts a thread a minute` });
      this.noteDecision(`Let new work start on ${name} again`, p ? `${name} has room again after ${mins} min, so the work that waited starts, one thread a minute.` : `Optimus can no longer read ${name}'s room, so it holds nothing there.`, now);
    }
  }

  /** A machine by name, for the room hold ('' is the server's own). */
  roomName(key: string): string {
    return (key ? this.machineName(key) : '') || (key ? 'This machine' : 'The Cloudroom server');
  }

  /** A decision Optimus made on its own, recorded in History (nothing to undo: it eases by itself). */
  private noteDecision(title: string, note: string, now: number): void {
    this.db
      .prepare(`INSERT INTO changes (at, title, detail, note, who, source, thread_id, status, ops, undo_ops, decided_at) VALUES (?, ?, '[]', ?, 'optimus', 'Optimus', NULL, 'applied', '[]', NULL, ?)`)
      .run(now, title.slice(0, 200), note.slice(0, 500), now);
  }

  /**
   * At a policy's hard stop, stop its running P2/P3 threads; they carry on once the budget
   * allows. Each thread is judged by the account of the machine it runs on. A budget that has
   * fallen back to tokens because account usage can't be read (missing or stale) never stops
   * running work: only a real reading at the hard stop, or a policy that has only a token
   * budget, does.
   */
  private async enforceHardStops(now: number, s: GovernorSettings): Promise<void> {
    for (const policy of listPolicies(this.db, { enabledOnly: true })) {
      const victims = this.db
        .prepare(
          `SELECT l.*, c.host_id AS host_id FROM leases l JOIN lease_policies lp ON lp.thread_id = l.thread_id
           LEFT JOIN thread_class c ON c.thread_id = l.thread_id
           WHERE lp.policy_id = ? AND l.status = 'running' AND l.priority >= 2`,
        )
        .all(policy.id) as (LeaseRow & { host_id: string | null })[];
      const byHost = new Map<string | null, BudgetState>();
      for (const v of victims) {
        const host = v.host_id ?? null;
        if (!byHost.has(host)) byHost.set(host, this.budget(policy, now, s, host));
        const b = byHost.get(host)!;
        if (b.fallbackReason) continue; // degraded: account usage unreadable
        const used = Math.max(b.peak ?? 0, b.utilization);
        if (used < policy.hard_stop_pct) continue;
        this.event('hard_stop', { policy_id: policy.id, thread_id: v.thread_id, priority: v.priority, detail: `${Math.round(used * 1000) / 10}% of the ${b.source === 'account' ? `${b.quotaProvider} account usage` : 'token budget'} used` });
        await this.stopForPreemption(v, 'the hard stop', s, now, policy.id);
      }
    }
  }

  private lastQuotaPoll = 0;
  private lastProviderSync = -Infinity;

  /**
   * Read every provider account's usage windows in one call, record each reading (refusing bad
   * windows), split the rise of each account's longest window among the threads that used it,
   * and step each policy's budget level.
   */
  async pollQuotas(now = this.clock.now(), s = this.settings(), force = false): Promise<void> {
    if (!force && !this.pollSoon && now - this.lastQuotaPoll < s.quota_poll_ms) return;
    this.pollSoon = false;
    const since = this.lastQuotaPoll;
    this.lastQuotaPoll = now;
    const policies = listPolicies(this.db, { enabledOnly: true });
    const bound = new Set(policies.map((p) => p.quota_provider).filter((p): p is string => !!p));
    // The server's own reading, then one per machine a thread runs on. An account is a provider
    // and the account it is signed in to (by its email): the same account on two machines is one
    // account, and machines signed in to different accounts are kept apart.
    const hosts: (string | null)[] = [null, ...(this.db.prepare(`SELECT DISTINCT host_id FROM thread_class WHERE host_id IS NOT NULL ORDER BY host_id`).all() as { host_id: string }[]).map((r) => r.host_id)];
    const accounts = new Map<string, { provider: string; reading: QuotaReading; hostKey: string }>();
    const defaultEmail = new Map<string, string>();
    // The server's own account for a provider: this round's reading, or the last one stored (so a
    // throttled server read doesn't make the same account on a machine look like another one).
    const serverEmail = (p: string): string | undefined =>
      defaultEmail.get(p) ?? (this.db.prepare(`SELECT email FROM host_accounts WHERE provider = ? AND host = ''`).get(p) as { email: string | null } | undefined)?.email ?? undefined;
    const resting = (account: string) => (this.throttle.get(account)?.until ?? 0) > now;
    for (const host of hosts) {
      if (host) this.knownHosts.add(host);
      const hostKey = host ?? '';
      const known = this.hostProviders.get(hostKey);
      const prior = (p: string) => this.db.prepare(`SELECT account, at FROM host_accounts WHERE provider = ? AND host = ?`).get(p, hostKey) as { account: string; at: number } | undefined;
      // Each account is asked once a round, and not at all while its provider has paused usage
      // checks: an account resting after a pause, and, on a machine, an account already read this
      // round (one account signed in on two machines). Who is signed in on a machine is checked
      // again every 6 hours.
      const leaveOut = [...(known ?? [])].filter((p) => {
        const a = host === null ? p : prior(p);
        if (!a) return false;
        const account = typeof a === 'string' ? a : a.account;
        if (resting(account)) return true;
        return typeof a !== 'string' && accounts.has(account) && now - a.at < ACCOUNT_RECHECK_MS;
      });
      let all: Record<string, QuotaReading> = {};
      try {
        if (!leaveOut.length) all = await this.port.usageLimits(host);
        else
          for (const p of known!) {
            if (leaveOut.includes(p)) continue;
            const r = (await this.port.usageLimits(host, p))[p];
            if (r) all[p] = r;
          }
      } catch (err) {
        this.log('warn', `reading account usage${host ? ` on ${this.machineName(host)}` : ''} failed: ${msg(err)}`);
      }
      this.hostProviders.set(hostKey, new Set([...(known ?? []), ...Object.keys(all)]));
      const seen = new Set<string>(leaveOut);
      for (const [provider, reading] of Object.entries(all)) {
        const email = reading.status === 'ok' ? (reading.account ?? null) : null;
        let account: string;
        if (host === null) {
          account = provider;
          if (email) defaultEmail.set(provider, email);
        } else {
          const had = prior(provider);
          account = email ? (email === serverEmail(provider) ? provider : `${provider}:${email}`) : (had?.account ?? `${provider}@${host}`);
        }
        this.noteThrottle(account, reading, now, s);
        if (reading.status === 'ok') {
          this.db
            .prepare(
              `INSERT INTO host_accounts (provider, host, account, email, at) VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(provider, host) DO UPDATE SET account = excluded.account, email = excluded.email, at = excluded.at`,
            )
            .run(provider, hostKey, account, email, now);
        } else if (host !== null) {
          const had = prior(provider);
          if (!had) continue;
          account = had.account;
        }
        seen.add(provider);
        const have = accounts.get(account);
        if (!have || (have.reading.status !== 'ok' && reading.status === 'ok')) accounts.set(account, { provider, reading, hostKey });
      }
      // An account this machine reported before but not now: unavailable (degraded), never guessed.
      const expected =
        host === null
          ? [...bound].map((p) => ({ provider: p, account: p }))
          : (this.db.prepare(`SELECT provider, account FROM host_accounts WHERE host = ?`).all(hostKey) as { provider: string; account: string }[]);
      for (const e of expected) {
        if (seen.has(e.provider) || accounts.has(e.account)) continue;
        accounts.set(e.account, { provider: e.provider, reading: { status: 'unavailable', error: 'the provider reported no usage' }, hostKey });
      }
    }
    for (const [account, { provider, reading }] of accounts) {
      // A provider that never reported usage and no policy names is simply not an account.
      const known = this.db.prepare(`SELECT status FROM quota_state WHERE provider = ?`).get(account) as { status: string } | undefined;
      if (reading.status !== 'ok' && !bound.has(provider) && !known) continue;
      const before = this.windowSnapshot(account);
      const { burn, dropped } = recordQuota(this.db, account, reading, now, s);
      // Its usage fell within the same window: the account's available reset was used.
      const reset = dropped.length ? openReset(s, account, now) : null;
      if (reset) {
        updateSettings(this.db, { usage_resets: markUsed(s.usage_resets, reset.id, now) });
        this.event('settings_updated', { detail: `the ${account} usage reset was used (${dropped.join(', ')} fell); pacing is back on for ${account}` });
      }
      // Cloudroom's usage store hands back the same reading until it reads the provider again, so
      // a reading is only news when it changed: pace and spend are worked out over the time since
      // the last change, not since the last read.
      const changedSince = this.changedAt.get(account) ?? since;
      if (reading.status === 'ok' && !sameWindows(before, this.windowSnapshot(account))) {
        this.learnRates(account, before, changedSince, now);
        this.changedAt.set(account, now);
      }
      if (reading.status !== 'ok' && known && known.status !== 'unavailable') {
        const who = accountWords(account, this.machines);
        const last = (this.db.prepare(`SELECT observed_at FROM quota_state WHERE provider = ?`).get(account) as { observed_at: number } | undefined)?.observed_at ?? 0;
        const lastWords = last > 0 ? `the reading from ${agoWords(now - last)}` : 'the token budget until it has a reading';
        if (THROTTLED.test(reading.error)) {
          // Said once an hour per account, not at every pause and resume.
          const said = this.pauseSaidAt.get(account);
          const t = this.throttle.get(account);
          const again = t ? `in ${Math.max(1, Math.round((t.until - now) / 60_000))} min` : 'shortly';
          if (said === undefined || now - said >= 60 * 60_000) {
            this.pauseSaidAt.set(account, now);
            this.event('quota_paused', {
              detail: `${who}: the provider paused usage checks for a while. This doesn't mean the limit is used up. Optimus is using ${lastWords} and checks again ${again}. Nothing running was stopped.`,
            });
          }
        } else {
          const staleMin = Math.round(s.quota_stale_ms / 60_000);
          const plan =
            last > 0 && now - last < s.quota_stale_ms
              ? `Optimus is using ${lastWords} until it is ${staleMin} min old, then new work follows the token budget.`
              : last > 0
                ? `The last reading is from ${agoWords(now - last)}, so new work follows the token budget until usage can be read again.`
                : 'There is no reading yet, so new work follows the token budget.';
          this.event('quota_unavailable', { detail: `${who}: ${reading.error}. ${plan} Nothing running was stopped.` });
        }
      }
      if (burn > 0) this.attributeBurn(account, burn, changedSince, now);
    }
    // Budget levels move once per reading (with hysteresis), not on every decision. They follow
    // the server's own account for the policy.
    for (const policy of policies) {
      const q = this.accountOf(policy, null);
      if (!q || accounts.get(q)?.reading.status !== 'ok') continue;
      const view = quotaView(this.db, q, now, s, policy);
      const use = view.reset ? (view.utilization !== null && view.utilization >= policy.hard_stop_pct ? view.utilization : 0) : accountPace(s, q).enabled ? view.unpacedUtilization : view.utilization;
      if (view.state === 'ok' && use !== null) stepBudgetLevel(this.db, policy, use, s);
    }
  }

  /** Providers each machine reported usage for (key: host id, '' for the server's own). */
  private hostProviders = new Map<string, Set<string>>();
  /** Accounts whose provider paused usage checks: when to ask again, and the backoff step. */
  private throttle = new Map<string, { until: number; step: number }>();
  /** When each account's reading last changed (see pollQuotas). */
  private changedAt = new Map<string, number>();
  /** When a paused usage check was last logged, by account. */
  private pauseSaidAt = new Map<string, number>();

  /**
   * Back off an account whose provider paused its usage check: 2, 4, 8… times the read interval,
   * at most 30 minutes. A good reading halves the step rather than clearing it, so a check that
   * keeps getting paused is asked less and less often instead of every round.
   */
  private noteThrottle(account: string, reading: QuotaReading, now: number, s: GovernorSettings): void {
    const t = this.throttle.get(account);
    if (reading.status === 'ok') {
      if (!t) return;
      if (t.step <= 2) this.throttle.delete(account);
      else this.throttle.set(account, { step: Math.floor(t.step / 2), until: 0 });
      return;
    }
    if (!THROTTLED.test(reading.error)) return;
    const step = Math.min((t?.step ?? 1) * 2, 32);
    this.throttle.set(account, { step, until: now + Math.min(step * s.quota_poll_ms, 30 * 60_000) });
  }

  /** Machines whose accounts have been read; a thread on a new one triggers a read on the next tick. */
  private knownHosts = new Set<string>();
  /** Cloudroom's machines as last listed (names only), so messages name a machine, never its id. */
  machines: MachineRef[] = [];
  /** When `machines` was last listed (ms). */
  machinesReadAt = -Infinity;
  /** A machine in words: its name, "name (offline)", "the Cloudroom server" ('') or "an unknown machine". */
  machineName(id: string | null | undefined): string {
    return machineName(id, this.machines);
  }
  private pollSoon = false;

  /**
   * The account a policy's budget is read from for a thread on this machine (null host: the
   * server's own reading). Null: the policy has no account (token budget). A machine whose
   * accounts haven't been read yet gets an account with no reading, so its threads follow the
   * token budget until the next read rather than someone else's account.
   */
  accountOf(policy: ModelPolicy, host: string | null): string | null {
    const q = this.quotaProviderFor(policy);
    if (!q) return null;
    if (host === null) return q;
    const m = this.db.prepare(`SELECT account FROM host_accounts WHERE provider = ? AND host = ?`).get(q, host) as { account: string } | undefined;
    return m?.account ?? `${q}@${host}`;
  }

  /**
   * What a policy's work is spent from on this machine: an account pool (read or declared),
   * a local machine (no quota), its own token budget, or, for an ACP lane with neither, an
   * unverified upstream.
   */
  poolKind(policy: ModelPolicy, host: string | null = null): PoolKind {
    if (this.accountOf(policy, host)) return 'account';
    if (policy.upstream === 'local') return 'local';
    return isAcp(policy.provider) ? 'unverified' : 'tokens';
  }

  /**
   * A lane's kind: unverified only when every policy that covers it is (a Hermes lane on a
   * local Qwen model is local); a lane no policy covers is unverified when it is an ACP lane.
   */
  laneKind(lane: Lane, host: string | null = null): PoolKind | 'ungoverned' {
    const ps = this.policiesFor(lane.provider, lane.model);
    const kinds: PoolKind[] = ps.map((p) => this.poolKind(p, host));
    // A harness lane is spent from its model's source: an account, a machine, a free tier or an API key.
    const src = sourceOf(lane.provider, lane.model);
    const row = src ? getSource(this.db, src) : undefined;
    if (row) kinds.push(row.kind === 'account' ? 'account' : row.kind === 'local' || row.kind === 'free' ? 'local' : row.kind === 'api' ? 'tokens' : 'unverified');
    if (!ps.length && !row) return isAcp(lane.provider) ? 'unverified' : 'ungoverned';
    for (const k of ['account', 'local', 'tokens'] as const) if (kinds.includes(k)) return k;
    return 'unverified';
  }

  /**
   * Every enabled policy a thread on this lane counts against: those that match its provider and
   * model, and, for a harness model whose source is a subscription account, that account's own
   * policy, so the account's budget and pace cover work that reaches it through any harness.
   */
  policiesFor(provider: string, model: string | null, enabled = listPolicies(this.db, { enabledOnly: true })): ModelPolicy[] {
    const base = matchPolicies(enabled, provider, model);
    const src = sourceOf(provider, model);
    if (!src) return base;
    const row = getSource(this.db, src);
    if (row?.kind === 'account' && row.quota_provider) {
      for (const p of enabled) if (p.provider === row.quota_provider && p.model_pattern === '*' && !base.some((b) => b.id === p.id)) base.push(p);
    }
    return base;
  }

  /** Threads that ran on an account: running now, and charged tokens since a time, with their weights. */
  private accountThreads(account: string, since: number): { running: Set<string>; usage: Map<string, number> } {
    const pol = new Map(listPolicies(this.db).map((p) => [p.id, p]));
    const running = new Set<string>();
    for (const r of this.db
      .prepare(`SELECT lp.thread_id, lp.policy_id, c.host_id FROM lease_policies lp LEFT JOIN thread_class c ON c.thread_id = lp.thread_id`)
      .all() as { thread_id: string; policy_id: string; host_id: string | null }[]) {
      const p = pol.get(r.policy_id);
      if (p && this.accountOf(p, r.host_id ?? null) === account) running.add(r.thread_id);
    }
    const usage = new Map<string, number>();
    for (const r of this.db
      .prepare(
        `SELECT u.thread_id, u.policy_id, c.host_id, SUM(u.tokens_used) AS w FROM usage_ledger u LEFT JOIN thread_class c ON c.thread_id = u.thread_id
         WHERE u.recorded_at > ? GROUP BY u.thread_id, u.policy_id`,
      )
      .all(since) as { thread_id: string; policy_id: string; host_id: string | null; w: number }[]) {
      const p = pol.get(r.policy_id);
      if (p && this.accountOf(p, r.host_id ?? null) === account) usage.set(r.thread_id, Math.max(usage.get(r.thread_id) ?? 0, r.w));
    }
    return { running, usage };
  }

  private runningOn = new Map<string, number>();

  private windowSnapshot(provider: string): Map<string, { pct: number; reset: number | null }> {
    const rows = this.db.prepare(`SELECT label, accepted_pct, accepted_resets_at FROM quota_window_state WHERE provider = ?`).all(provider) as {
      label: string;
      accepted_pct: number | null;
      accepted_resets_at: number | null;
    }[];
    return new Map(rows.filter((r) => r.accepted_pct !== null).map((r) => [r.label, { pct: r.accepted_pct!, reset: r.accepted_resets_at }]));
  }

  /**
   * Learn how much of each window one running thread uses per minute: the rise between two
   * readings over the threads that ran on the account meanwhile (the mean of the counts at both
   * readings). Usage from outside the governor raises it too, which only makes the forecast careful.
   */
  private learnRates(provider: string, before: Map<string, { pct: number; reset: number | null }>, since: number, now: number): void {
    const n = this.accountThreads(provider, now).running.size;
    const prevN = this.runningOn.get(provider);
    this.runningOn.set(provider, n);
    if (prevN === undefined || since <= 0 || now <= since) return;
    const threads = (prevN + n) / 2;
    if (threads <= 0) return;
    const minutes = (now - since) / 60_000;
    for (const [label, after] of this.windowSnapshot(provider)) {
      const b = before.get(label);
      if (!b || b.reset !== after.reset) continue;
      const sample = Math.max(0, after.pct - b.pct) / threads / minutes;
      this.db
        .prepare(
          `INSERT INTO window_rates (provider, label, per_thread_per_min) VALUES (?, ?, ?)
           ON CONFLICT(provider, label) DO UPDATE SET per_thread_per_min = 0.7 * per_thread_per_min + 0.3 * excluded.per_thread_per_min`,
        )
        .run(provider, label, sample);
    }
  }

  /**
   * Split a rise in an account's usage among the threads that ran on it since the last reading,
   * in proportion to the tokens each was charged (equally when none were), for the per-thread
   * daily cap.
   */
  private attributeBurn(provider: string, pct: number, since: number, now: number): void {
    const { running, usage } = this.accountThreads(provider, since);
    let shares = [...usage].map(([thread_id, w]) => ({ thread_id, w }));
    if (!shares.length) shares = [...running].map((thread_id) => ({ thread_id, w: 1 }));
    const total = shares.reduce((t, r) => t + r.w, 0);
    if (!(total > 0)) return;
    const day = accountDayBurn(this.db, provider, now).day;
    const put = this.db.prepare(
      `INSERT INTO thread_day_burn (thread_id, provider, day, pct) VALUES (?, ?, ?, ?)
       ON CONFLICT(thread_id, provider, day) DO UPDATE SET pct = pct + excluded.pct`,
    );
    for (const r of shares) put.run(r.thread_id, provider, day.key, (pct * r.w) / total);
  }

  /**
   * Read a thread's cumulative counters and record what's new against every policy it counts
   * against. Cached input is weighted by cache_read_weight. The first read only sets the
   * baseline. A counter that restarts lower (a new provider session) counts from zero again.
   * Returns the delta.
   */
  async readTokens(threadId: string): Promise<number> {
    const row = this.db.prepare(`SELECT * FROM thread_tokens WHERE thread_id = ?`).get(threadId) as
      | { thread_id: string; policy_id: string; role: string; tokens_seen: number }
      | undefined;
    if (!row) return 0;
    let counters: TokenCounters | null;
    try {
      counters = await this.port.tokenCounters(threadId);
    } catch (err) {
      this.log('warn', `reading tokens for ${threadId} failed: ${msg(err)}`);
      return 0;
    }
    if (counters === null) {
      if (row.tokens_seen < 0) this.db.prepare(`UPDATE thread_tokens SET tokens_seen = 0, updated_at = ? WHERE thread_id = ?`).run(this.clock.now(), threadId);
      return 0;
    }
    const w = this.settings().cache_read_weight;
    const counted = Math.max(0, Math.round(counters.total - (1 - w) * Math.min(counters.cached, counters.total)));
    const now = this.clock.now();
    const delta = row.tokens_seen < 0 ? 0 : counted >= row.tokens_seen ? counted - row.tokens_seen : counted;
    const policies = this.threadPolicies(threadId);
    this.db.transaction(() => {
      if (delta > 0) for (const p of policies.length ? policies : [row.policy_id]) this.recordUsage(p, threadId, row.role, delta, now);
      if (delta > 0) this.noteKeySpend(threadId, delta, now);
      if (counted !== row.tokens_seen) this.db.prepare(`UPDATE thread_tokens SET tokens_seen = ?, updated_at = ? WHERE thread_id = ?`).run(counted, now, threadId);
    })();
    return delta;
  }

  /** Tokens a thread just used, as estimated spend on the paid key (with an estimate reader) that pays for its lane. */
  private noteKeySpend(threadId: string, tokens: number, at: number): void {
    const c = this.db.prepare(`SELECT provider, model, host_id, project_id FROM thread_class WHERE thread_id = ?`).get(threadId) as { provider: string | null; model: string | null; host_id: string | null; project_id: string | null } | undefined;
    if (!c?.provider) return;
    this.db.prepare(`UPDATE key_turns SET tokens = tokens + ? WHERE thread_id = ?`).run(Math.round(tokens), threadId);
    const turn = this.db.prepare(`SELECT key_id, price FROM key_turns WHERE thread_id = ?`).get(threadId) as { key_id: string; price: number | null } | undefined;
    if (turn) {
      // The turn knows which key it was admitted on and at what price, whatever lane the thread has been asked to move to
      // since and whether that key was switched off or removed meanwhile: its spend is counted once, on that key.
      if (turn.price !== null && tokens > 0) this.db.prepare(`INSERT INTO key_spend (key_id, at, usd, tokens) VALUES (?, ?, ?, ?)`).run(turn.key_id, at, (tokens / 1_000_000) * turn.price, tokens);
      return;
    }
    // A native provider is its own source (claude-code pays for claude-code); a harness model is paid by the source in its id.
    const src = this.laneSource(c.provider, c.model);
    for (const k of listKeys(this.db)) {
      if (k.enabled && k.reader === 'estimate' && k.source === src && (k.machine === null || k.machine === c.host_id) && (k.project === null || k.project === c.project_id)) recordEstimatedSpend(this.db, k.id, tokens, at);
    }
  }

  /**
   * Operator feedback or a verified test/review result for the model a thread ran on, kept as a count. The same report for the same
   * turn counts once; a reporting thread is capped per model per day. `reporter` is 'operator' or the reporting thread's id.
   */
  async recordOutcomeSignal(threadId: string, kind: SignalKind, reporter = 'operator'): Promise<{ provider: string; model: string; task: string; result: ReportResult }> {
    const c = this.outcomeLane(threadId);
    if (!c?.provider || !c.model) throw new Error('that thread has not run on a known model yet');
    let ref: string;
    try {
      ref = (await this.port.latestTurnRequestId(threadId)) ?? `day:${Math.floor(this.clock.now() / 86_400_000)}`;
    } catch {
      ref = `day:${Math.floor(this.clock.now() / 86_400_000)}`;
    }
    const result = recordReport(this.db, { threadId, provider: c.provider, model: c.model, task: c.role, kind, ref, reporter, now: this.clock.now() });
    return { provider: c.provider, model: c.model, task: c.role, result };
  }

  /** Every preset with its mode, lanes (why each is there and where it sits), local outcome counts and the catalog reads behind them. */
  autoView(): unknown {
    const now = this.clock.now();
    const presets = listPresets(this.db).map((preset) => {
      const lanes = this.presetCandidates(preset, null, undefined, null, undefined).filter((c) => !c.stepDown).map((c) => {
        const st = statsFor(this.db, c.lane.provider, c.lane.model ?? '', null, now);
        return { lane: c.lane, usable: c.usable, why: c.why, origin: c.auto?.origin ?? 'base', note: c.auto?.note ?? '', rank: c.auto?.rank ?? '', stats: st };
      });
      return { id: preset.id, name: preset.name, mode: preset.mode, order: preset.auto_order, exclude: preset.auto_exclude, lanes };
    });
    const reads = this.db.prepare(`SELECT provider, host, at, status, models FROM catalog_reads ORDER BY provider, host`).all();
    return { presets, reads, thresholds: { minEvidence: MIN_EVIDENCE, margin: MARGIN, halfLifeDays: HALF_LIFE_DAYS } };
  }

  recordUsage(policyId: string, threadId: string, role: string, tokens: number, at = this.clock.now()): void {
    if (!(tokens > 0)) return;
    this.db.prepare(`INSERT INTO usage_ledger (policy_id, thread_id, role, tokens_used, recorded_at) VALUES (?, ?, ?, ?, ?)`).run(policyId, threadId, role, Math.round(tokens), at);
  }

  async recheck(): Promise<void> {
    try {
      await this.port.recheck();
    } catch (err) {
      this.log('warn', `recheck failed: ${msg(err)}`);
    }
  }

  // ---------------------------------------------------------------- reads

  // ---------------------------------------------------------------- reservations from outside

  /**
   * Reserve forecast budget on an account for work that never passes Cloudroom's checkpoint (a
   * Hermes child call). It is judged like a start at this tier on every enabled policy that reads
   * the account (budget, pace line, day cap; slots aside), in the same queue as thread starts, so
   * the two can't both take the last room. It lapses after twice its expected length unless
   * released first.
   */
  async reserve(req: { pool: string; minutes: number; holder: string; priority?: Priority; project?: string | null }): Promise<{ ok: true; id: string; expiresAt: number } | { ok: false; reason: string; retryAt: number | null }> {
    const run = this.decisions.then(() => this.reserveNow(req));
    this.decisions = run.catch(() => undefined);
    return run;
  }

  private reserveNow(req: { pool: string; minutes: number; holder: string; priority?: Priority; project?: string | null }): { ok: true; id: string; expiresAt: number } | { ok: false; reason: string; retryAt: number | null } {
    const now = this.clock.now();
    const s = this.settings();
    const priority: Priority = req.priority ?? 2;
    const policies = listPolicies(this.db, { enabledOnly: true }).filter((p) => this.accountOf(p, null) === req.pool);
    if (!policies.length) return { ok: false, reason: `no enabled policy reads the ${req.pool} account`, retryAt: null };
    const turnMs = Math.max(1, req.minutes) * 60_000;
    for (const p of policies) {
      const load = this.load(p, now, s, null);
      const adm = admit(p, { ...load, active: 0, activeP0: 0, msSinceLastLaunch: Number.MAX_SAFE_INTEGER, intervalFactor: 1 }, now);
      if (!allows(adm, priority)) return { ok: false, reason: `${p.display_name}: ${adm.holdReason ?? 'held'}`, retryAt: adm.retryInMs !== null ? now + adm.retryInMs : null };
    }
    const id = `ext:${req.holder.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 40)}:${now.toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
    // Outside work has no thread, so it is judged as a start on each lane of the account: a project route that does not
    // allow it, or a paid key without budget (or one this reservation cannot place in a scope), refuses it, any tier.
    if (!req.project) {
      for (const r of listRoutes(this.db)) {
        if (!r.enabled || !r.project) continue;
        const names = policies.some((p) => r.steps.some((st) => st.provider === null || st.provider === p.provider));
        // A project route that names the account (its order, urgent-only and budget rules) or excludes it (exclusive) decides it:
        // without the project Optimus cannot apply it, so the request must say which project the work is for.
        if (names || r.exclusive) return { ok: false, reason: `project route ${r.label} covers this account: name the project this work is for`, retryAt: null };
      }
    }
    const asInputs = policies.map((p) => ({ threadId: `${id}#${p.id}`, providerId: p.provider, model: null, projectId: req.project ?? null, hostId: null }) as unknown as DispatchInput);
    for (const inp of asInputs) {
      // A reservation names no model, so a route step that depends on one cannot be judged for it.
      const ref = this.laneRef({ provider: inp.providerId, model: null }, null);
      const unjudged = (this.routeOf(inp)?.steps ?? []).find((st) => (st.model !== null || st.machine !== null || st.source !== null) && (st.provider === null || st.provider === inp.providerId) && !stepMatches(st, ref));
      if (unjudged) return { ok: false, reason: `route step ${unjudged.label} depends on a machine, source or model, which a reservation does not name, so its eligibility cannot be established`, retryAt: null };
      const why = this.gate(inp, priority, now, s);
      if (why) return { ok: false, reason: why, retryAt: now + 60_000 };
    }
    const expiresAt = now + 2 * turnMs;
    this.db.prepare(`INSERT INTO reservations (thread_id, pool, made_at, turn_ms, holder, expires_at) VALUES (?, ?, ?, ?, ?, ?)`).run(id, req.pool, now, turnMs, req.holder, expiresAt);
    for (const inp of asInputs) this.noteKeyTurn(inp, false, now);
    this.event('reserved', { thread_id: id, priority, detail: `${req.minutes} min on ${req.pool} for ${req.holder}` });
    return { ok: true, id, expiresAt };
  }

  /** A reservation ended (released or lapsed): its paid-key reserve is counted as spent and stops being held. */
  private endReservedKeyTurns(id: string): void {
    const now = this.clock.now();
    for (const r of this.db.prepare(`SELECT thread_id FROM key_turns`).all() as { thread_id: string }[]) if (r.thread_id.startsWith(`${id}#`)) endKeyTurn(this.db, r.thread_id, now);
    for (const r of this.db.prepare(`SELECT thread_id FROM turn_lanes`).all() as { thread_id: string }[]) if (r.thread_id.startsWith(`${id}#`)) this.db.prepare(`DELETE FROM turn_lanes WHERE thread_id = ?`).run(r.thread_id);
  }

  /** Release a reservation made with `reserve`. Returns whether there was one. */
  releaseReservation(id: string): boolean {
    const n = this.db.prepare(`DELETE FROM reservations WHERE thread_id = ? AND expires_at IS NOT NULL`).run(id).changes;
    if (n) this.endReservedKeyTurns(id);
    if (n) this.event('reserve_released', { thread_id: id });
    return n > 0;
  }

  /** A policy's expected turn length: learned, else the setting. */
  private turnMs(policy: ModelPolicy, s: GovernorSettings): number {
    const st = this.db.prepare(`SELECT avg_turn_ms FROM model_state WHERE policy_id = ?`).get(policy.id) as { avg_turn_ms: number | null } | undefined;
    return st?.avg_turn_ms ?? s.turn_estimate_ms;
  }

  /**
   * Thread-minutes of work the pool's reservations still hold, in ms: for each running thread,
   * what is left of its expected turn, never less than a quarter of it (turns run long).
   */
  reservedTurns(pool: string, now = this.clock.now()): number {
    let ms = 0;
    for (const r of this.db.prepare(`SELECT made_at, turn_ms FROM reservations WHERE pool = ?`).all(pool) as { made_at: number; turn_ms: number }[]) {
      ms += Math.max(r.turn_ms * RESERVATION_FLOOR, r.turn_ms - (now - r.made_at));
    }
    return ms;
  }

  /** Learned points of a window one running thread uses per minute; null until learned. */
  windowRate(provider: string, label: string): number | null {
    const r = this.db.prepare(`SELECT per_thread_per_min FROM window_rates WHERE provider = ? AND label = ?`).get(provider, label) as { per_thread_per_min: number } | undefined;
    return r ? r.per_thread_per_min : null;
  }

  lease(threadId: string): LeaseRow | undefined {
    return this.db.prepare(`SELECT * FROM leases WHERE thread_id = ?`).get(threadId) as LeaseRow | undefined;
  }

  windowTokens(policy: ModelPolicy, now = this.clock.now()): number {
    return (
      this.db
        .prepare(`SELECT COALESCE(SUM(tokens_used), 0) AS total FROM usage_ledger WHERE policy_id = ? AND recorded_at >= ?`)
        .get(policy.id, now - policy.window_seconds * 1000) as { total: number }
    ).total;
  }

  /** How full a policy's budget is: from the account's usage windows when available, else its token budget. */
  budget(policy: ModelPolicy, now = this.clock.now(), s = this.settings(), host: string | null = null): BudgetState {
    const tokens = this.windowTokens(policy, now) / policy.window_token_budget;
    const qp = this.accountOf(policy, host);
    if (!qp) return { source: 'tokens', fallbackReason: null, utilization: tokens, quota: null, paceMaxPriority: 3, paceReason: null, quotaProvider: null };
    const q = quotaView(this.db, qp, now, s, policy);
    if (q.state === 'ok' && q.utilization !== null) {
      // A level reached stays until usage has been clearly below it for several readings.
      // Threads started on this account since the reading (through any lane) reserve
      // inflight_reserve each, as the reading can't show them yet.
      const startedSince = (
        this.db.prepare(`SELECT COUNT(*) AS n FROM reservations WHERE pool = ? AND made_at > ?`).get(qp, q.observedAt ?? now) as { n: number }
      ).n;
      const inflight = startedSince * s.inflight_reserve;
      // With the pace line on, windows that have one are held to it (P2/P3 by its slack, P1 by
      // the line plus the reserve); the fixed tier thresholds apply to the other windows. Without
      // this a weekly window at 70% on day 6 would hold P2 although the line allows 77%.
      // With a usage reset available, only the hard stop holds: the reset brings the quota back.
      const thresholdUse = q.reset ? (q.utilization >= policy.hard_stop_pct ? q.utilization : 0) : accountPace(s, qp).enabled ? (q.unpacedUtilization ?? 0) : q.utilization;
      const utilization = Math.max(thresholdUse + inflight, q.reset ? 0 : levelFloor(this.db, policy));
      const peak = Math.max(q.utilization + inflight, utilization);
      const full = q.windows.filter((w) => w.applies && w.used >= s.p0_stop_pct).sort((x, y) => (y.resetsAt ?? Infinity) - (x.resetsAt ?? Infinity))[0];
      const exhausted = full
        ? { reason: `the ${qp} ${full.label} window is used up (${Math.round(full.used * 100)}%)${full.resetsAt !== null ? `; it resets at ${new Date(full.resetsAt).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}`, until: full.resetsAt }
        : null;
      return { source: 'account', fallbackReason: null, utilization, peak, inflight, quota: q, paceMaxPriority: q.paceMaxPriority, paceReason: q.paceReason, quotaProvider: qp, exhausted };
    }
    const why = q.state === 'stale' ? `account usage last read ${Math.round((now - (q.observedAt ?? now)) / 60_000)} min ago` : `account usage unavailable (${q.error ?? 'unknown'})`;
    return { source: 'tokens', fallbackReason: `${why}; nothing running is stopped, and new work follows ${tokenCapWords(policy, qp)}`, utilization: tokens, quota: q, paceMaxPriority: 3, paceReason: null, quotaProvider: qp };
  }

  load(policy: ModelPolicy, now = this.clock.now(), s = this.settings(), host: string | null = null): ModelLoad {
    const c = this.db
      .prepare(
        `SELECT COUNT(*) AS active, COALESCE(SUM(CASE WHEN l.priority = 0 THEN 1 ELSE 0 END), 0) AS p0
         FROM leases l JOIN lease_policies lp ON lp.thread_id = l.thread_id WHERE lp.policy_id = ?`,
      )
      .get(policy.id) as { active: number; p0: number };
    const st = this.db.prepare(`SELECT last_launch_at, provider_hold_until, avg_turn_ms FROM model_state WHERE policy_id = ?`).get(policy.id) as
      | { last_launch_at: number; provider_hold_until: number; avg_turn_ms: number | null }
      | undefined;
    const b = this.budget(policy, now, s, host);
    // The pace line of each account window, less what the account's reservations will still use
    // (every running thread on the account, through any lane: its rate x what is left of its
    // turn) and what one more start would use (a turn), so a burst of starts can't run past the
    // line. The tightest window decides.
    let t: (NonNullable<QuotaView['tightest']> & { committed: number }) | null = null;
    const paceSettings = accountPace(s, b.quotaProvider ?? null);
    if (b.source === 'account' && paceSettings.enabled && b.quota) {
      const turnMs = st?.avg_turn_ms ?? s.turn_estimate_ms;
      const held = this.reservedTurns(b.quotaProvider!, now);
      for (const w of b.quota.windows) {
        if (!w.applies || !w.pace) continue;
        const rate = this.windowRate(b.quotaProvider!, w.label);
        const committed = rate !== null ? rate * ((held + turnMs) / 60_000) : (b.inflight ?? 0) * 100;
        if (!t || w.pace.slack - committed < t.slack - t.committed) t = { ...w.pace, label: w.label, committed };
      }
    }
    const slack = t ? t.slack - t.committed : null;
    let dayCap: ModelLoad['dayCap'] = null;
    if (b.source === 'account' && b.quotaProvider && !b.quota?.reset) {
      const d = accountDayBurn(this.db, b.quotaProvider, now);
      if (d.pct >= s.account_day_cap_pct) {
        dayCap = { reason: `${round1(d.pct)} points of the ${b.quotaProvider} account used today (daily cap ${s.account_day_cap_pct}); P2 and P3 wait for tomorrow`, until: d.day.endsAt };
      }
    }
    return {
      active: c.active,
      activeP0: c.p0,
      utilization: b.utilization,
      msSinceLastLaunch: now - (st?.last_launch_at ?? 0),
      providerHoldMs: Math.max(0, (st?.provider_hold_until ?? 0) - now),
      paceMaxPriority: b.paceMaxPriority,
      paceReason: b.paceReason,
      peak: b.peak ?? b.utilization,
      slack,
      p1Slack: slack !== null ? slack + paceSettings.keepPct : null,
      slackLabel: t ? `${b.quotaProvider} ${t.label}` : null,
      slackUsed: t ? t.allowance - t.slack : null,
      slackCommitted: t ? t.committed : null,
      slackAllowance: t ? t.allowance : null,
      // Also when only the spare points or the forecast hold it: the use is still under the line then.
      opensAt: t ? stepOpens(t, t.allowance - t.slack + t.committed + s.min_slack_pct) : null,
      p1OpensAt: t ? stepOpens(t, t.allowance - t.slack + t.committed - paceSettings.keepPct) : null,
      minSlack: s.min_slack_pct,
      intervalFactor: launchIntervalFactor(slack, s.min_slack_pct),
      exhausted: b.exhausted ?? null,
      dayCap,
      ahead: b.source === 'account' && paceSettings.ahead,
      emergencyReserve: b.source === 'account' && paceSettings.ahead && b.quota ? (() => {
        const full = b.quota.windows.filter((w) => w.applies && w.used + (b.inflight ?? 0) >= 1 - paceSettings.keepPct / 100 - 1e-9)
          .sort((a, b) => (b.resetsAt ?? Infinity) - (a.resetsAt ?? Infinity))[0];
        return full ? { reason: `${b.quotaProvider} ${full.label} window is at ${Math.round(full.used * 100)}%; keep ${paceSettings.keepPct}% for emergencies${full.resetsAt !== null ? `; resets at ${new Date(full.resetsAt).toISOString()}` : ''}`, until: full.resetsAt } : null;
      })() : null,
      holdNew: s.hold_new_work,
      degraded: b.fallbackReason,
    };
  }

  /** Called after each event is written (the page's live log). Errors are ignored. */
  onEvent: ((e: GovernorEvent) => void) | null = null;

  event(kind: EventKind, f: Partial<{ policy_id: string | null; thread_id: string | null; priority: number | null; detail: string | null }>): void {
    const at = this.clock.now();
    const row = { policy_id: f.policy_id ?? null, thread_id: f.thread_id ?? null, priority: f.priority ?? null, detail: f.detail ?? null };
    const r = this.db
      .prepare(`INSERT INTO governor_events (at, kind, policy_id, thread_id, priority, detail) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(at, kind, row.policy_id, row.thread_id, row.priority, row.detail);
    if (this.onEvent && !this.db.inTransaction) {
      try {
        this.onEvent({ id: Number(r.lastInsertRowid), at, kind, ...row });
      } catch {
        // a page that isn't listening
      }
    }
  }

  /**
   * Move a thread to another lane by hand, for its next start. It is an explicit choice, so it pins
   * the thread: neither its preset nor a return home moves it again, until it is given a preset.
   * Choosing the lane it is on pins it there. `was` (an undo) puts back the pin and home it had.
   */
  async moveThread(threadId: string, target: Lane, by: string, was?: HandState): Promise<void> {
    const row = this.db.prepare(`SELECT provider, model FROM thread_class WHERE thread_id = ?`).get(threadId) as { provider: string | null; model: string | null } | undefined;
    if (!row?.provider) throw new Error('the governor has not seen this thread start yet');
    const current: Lane = { provider: row.provider, model: row.model };
    if (sameLane(current, target)) {
      this.setHandState(threadId, current, was);
      this.event('lane_manual', { thread_id: threadId, detail: `${was ? 'put back' : 'kept'} on ${laneName(current)} (${by})` });
      return;
    }
    if (this.port.threadCatalog) {
      const catalog = await this.port.threadCatalog(threadId, [target.provider], this.threadHost(threadId));
      this.rememberContextLimits(threadId, catalog);
      const listed = catalog.get(target.provider);
      const models = listed?.length ? listed.filter(m => !m.selectedOnly) : undefined;
      if (!models) throw new Error("Could not verify availability on this thread’s machine");
      const model = target.model ? models?.find(m => m.model === target.model) : models?.find(m => m.isDefault) ?? models?.[0];
      if (!model) throw new Error('Model unavailable on this thread’s machine');
      // A person chose it: check the mode when it is known; when it isn't (a reload since the
      // thread's last message), Cloudroom decides, as it would for a switch in its own picker.
      const mode = this.threadPermissionMode(threadId);
      const refused = mode ? permissionWhy(model.permissionModes, mode) : null;
      if (refused) throw new Error(refused);
      target = { provider: target.provider, model: model.model };
    }
    const pick = await this.concreteLane(target);
    if (!pick) throw new Error(`${target.provider}'s model list hasn't been read yet, so there is no model to pick`);
    target = pick;
    if (!await this.measurePrompt({ threadId })) throw new Error('could not read the whole conversation size');
    const tooBig = this.sizeWhy(target, threadId);
    if (tooBig) throw new Error(tooBig);
    await this.port.updateThread(threadId, target.provider, target.model);
    this.setHandState(threadId, target, was);
    this.event('moved_by_hand', { thread_id: threadId, detail: `${laneName(current)} → ${laneName(target)} (${by})` });
  }

  /** Whether a thread is pinned, and the home it would go back to: what a move by hand replaces. */
  handState(threadId: string): HandState {
    const c = this.db.prepare(`SELECT pinned FROM thread_class WHERE thread_id = ?`).get(threadId) as { pinned: number } | undefined;
    const lane = this.laneRow(threadId);
    return { pinned: c?.pinned === 1, home: lane ? { provider: lane.home_provider, model: lane.home_model } : null };
  }

  private setHandState(threadId: string, lane: Lane, was: HandState = { pinned: true, home: null }): void {
    this.db.transaction(() => {
      this.db.prepare(`UPDATE thread_class SET provider = ?, model = ?, set_provider = ?, set_model = ?, pinned = ?, set_at = ? WHERE thread_id = ?`).run(lane.provider, lane.model, lane.provider, lane.model, was.pinned ? 1 : 0, this.clock.now(), threadId);
      this.db.prepare(`DELETE FROM thread_lanes WHERE thread_id = ?`).run(threadId);
      // A pick ends the move or outage the retry record described; it must not label the held message afterwards.
      this.db.prepare(`DELETE FROM reroute_guard WHERE thread_id = ?`).run(threadId);
      if (was.home && !sameLane(was.home, lane))
        this.db
          .prepare(
            `INSERT INTO thread_lanes (thread_id, home_provider, home_model, current_provider, current_model, since, return_ok_ticks, last_tick_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, 0)`,
          )
          .run(threadId, was.home.provider, was.home.model, lane.provider, lane.model, this.clock.now());
    })();
  }

  /**
   * A lane with its model named: Cloudroom picks a model for an idle session only with the
   * harness and the model together. A provider-only lane (a fallback like "codex") runs the
   * provider's default model, read from its model list.
   */
  async concreteLane(lane: Lane): Promise<Lane | null> {
    if (lane.model) return lane;
    let m = defaultModel(this.db, lane.provider);
    if (!m && this.port.models) {
      try {
        const models = await this.port.models(lane.provider);
        if (models.length) recordCatalog(this.db, lane.provider, models, this.clock.now());
        m = defaultModel(this.db, lane.provider);
      } catch (err) {
        this.log('warn', `reading ${lane.provider}'s models failed: ${msg(err)}`);
      }
    }
    return m ? { provider: lane.provider, model: m } : null;
  }

  /** A thread's lane as last seen, or null. */
  threadLane(threadId: string): Lane | null {
    const row = this.db.prepare(`SELECT provider, model FROM thread_class WHERE thread_id = ?`).get(threadId) as { provider: string | null; model: string | null } | undefined;
    return row?.provider ? { provider: row.provider, model: row.model } : null;
  }

  private prune(now: number, s: GovernorSettings): void {
    const cutoff = now - s.retention_days * 86_400_000;
    const maxWindow = (this.db.prepare(`SELECT COALESCE(MAX(window_seconds), 0) AS w FROM policies`).get() as { w: number }).w * 1000;
    this.db.prepare(`DELETE FROM usage_ledger WHERE recorded_at < ?`).run(Math.min(cutoff, now - maxWindow));
    this.db.prepare(`DELETE FROM governor_events WHERE at < ?`).run(cutoff);
    this.db.prepare(`DELETE FROM recovery_attempts WHERE at < ?`).run(cutoff);
    this.db.prepare(`DELETE FROM lane_blocks WHERE until < ?`).run(cutoff);
    this.db.prepare(`DELETE FROM parent_told WHERE at < ?`).run(cutoff);
    this.db.prepare(`DELETE FROM thread_tokens WHERE updated_at < ? AND thread_id NOT IN (SELECT thread_id FROM leases)`).run(cutoff);
    this.db.prepare(`DELETE FROM quota_samples WHERE at < ?`).run(now - 86_400_000);
    const old = `first_seen_at < ? AND source != 'set by hand' AND pinned = 0
      AND thread_id NOT IN (SELECT thread_id FROM leases UNION SELECT thread_id FROM waiters UNION SELECT thread_id FROM resume_pending)`;
    this.db.transaction(() => {
      // thread_seen is not pruned: a thread comes back with the class it had.
      this.keepClass(old, cutoff);
      this.db.prepare(`DELETE FROM thread_class WHERE ${old}`).run(cutoff);
    })();
  }
}

interface ProviderHealthRow {
  provider: string;
  failures: number;
  first_failure_at: number;
  down_until: number;
  opened: number;
  reason: string | null;
  /** The thread whose turn is trying the provider after a pause, until trial_until. */
  trial_thread: string | null;
  trial_until: number;
}

/** While another turn tries a provider back from a pause, agent work asks again after about this long (±20%). */
const TRIAL_WAIT_MS = 30_000;

/** A pause in plain words: seconds under a minute, else minutes. */
function duration(ms: number): string {
  return ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;
}

interface LaneRow {
  thread_id: string;
  home_provider: string;
  home_model: string | null;
  current_provider: string;
  current_model: string | null;
  since: number;
  return_ok_ticks: number;
  last_tick_at: number;
}

export function sameLane(a: Lane, b: Lane): boolean {
  return a.provider === b.provider && (a.model ?? null) === (b.model ?? null);
}

/** A lane names a provider and, optionally, one model: without one it covers every model of the provider. */
function covers(lane: Lane, actual: Lane): boolean {
  return lane.provider === actual.provider && (lane.model === null || lane.model === actual.model);
}

export function laneName(l: Lane): string {
  return l.model ? `${l.provider} (${l.model})` : l.provider;
}

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}

export function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Who is signed in on a machine is read again this often, even when it matches another account. */
const ACCOUNT_RECHECK_MS = 6 * 3_600_000;

export { accountWords } from './machines.js';

/** 90_000 is "2 min ago"; 7_200_000 is "2 h ago". */
export function agoWords(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 90) return `${min} min ago`;
  return `${Math.round(min / 60)} h ago`;
}

/** Whether two window snapshots hold the same readings. */
function sameWindows(a: Map<string, { pct: number; reset: number | null }>, b: Map<string, { pct: number; reset: number | null }>): boolean {
  if (a.size !== b.size) return false;
  for (const [label, w] of a) {
    const o = b.get(label);
    if (!o || o.pct !== w.pct || o.reset !== w.reset) return false;
  }
  return true;
}
