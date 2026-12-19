import Database from 'better-sqlite3';
import { GovernorCore, type CloudroomPort, type DispatchInput, type TokenCounters } from '../src/core/governor.js';
import type { CatalogModel } from '../src/core/presets.js';
import type { QuotaReading } from '../src/core/quota.js';
import { runMigrations, seedPolicies, type DB } from '../src/core/schema.js';
import type { ModelPolicy } from '../src/core/types.js';

export const T0 = Date.UTC(2026, 11, 18, 12, 0, 0);

export class FakeClock {
  constructor(public t = T0) {}
  now = (): number => this.t;
  advance(ms: number): number {
    this.t += ms;
    return this.t;
  }
}

/** A stand-in for Cloudroom: records what the governor asked it to do. */
export class FakeCloudroom implements CloudroomPort {
  status = new Map<string, string | null>();
  /** Cumulative total tokens per thread. */
  tokens = new Map<string, number>();
  /** Cached input included in the total, per thread. */
  cached = new Map<string, number>();
  quota = new Map<string, QuotaReading>();
  quotaReads: string[] = [];
  stopped: string[] = [];
  sent: { threadId: string; text: string }[] = [];
  rechecks = 0;
  failStop = false;

  async stopThread(threadId: string): Promise<void> {
    this.stopped.push(threadId);
    if (this.failStop) throw new Error('stop refused');
    this.status.set(threadId, 'stopping');
  }
  async sendMessage(threadId: string, text: string): Promise<void> {
    this.sent.push({ threadId, text });
  }
  async threadStatus(threadId: string): Promise<string | null> {
    return this.status.has(threadId) ? (this.status.get(threadId) ?? null) : 'active';
  }
  async tokenCounters(threadId: string): Promise<TokenCounters | null> {
    const total = this.tokens.get(threadId);
    return total === undefined ? null : { total, cached: this.cached.get(threadId) ?? 0 };
  }
  /** Readings per machine (host id); a machine not listed reads like the server's own. */
  hostQuota = new Map<string, Map<string, QuotaReading>>();
  async usageLimits(hostId?: string | null, providerId?: string): Promise<Record<string, QuotaReading>> {
    this.quotaReads.push(providerId ? `${hostId ?? '*'}:${providerId}` : (hostId ?? '*'));
    const all = Object.fromEntries(hostId ? (this.hostQuota.get(hostId) ?? this.quota) : this.quota);
    return providerId ? (all[providerId] ? { [providerId]: all[providerId] } : {}) : all;
  }
  ready: string[] = ['claude-code', 'codex', 'opencode', 'acp-hermes-agent'];
  async providers(): Promise<string[]> {
    return this.ready;
  }
  moved: { threadId: string; providerId: string; model: string | null }[] = [];
  /** Reasoning effort asked for with each move (same order as moved). */
  efforts: (string | null)[] = [];
  failUpdate = false;
  async updateThread(threadId: string, providerId: string, model: string | null, effort?: string | null): Promise<void> {
    if (this.failUpdate) throw new Error('thread is busy');
    // As Cloudroom does: an idle-session pick needs the harness and the model together.
    if (!model) throw new Error('HTTP 400: An idle-session model pick needs a harness and model and cannot resend.');
    this.moved.push({ threadId, providerId, model });
    this.efforts.push(effort ?? null);
  }
  /** Model catalogs per provider. */
  catalog = new Map<string, CatalogModel[]>([
    ['claude-code', [{ model: 'claude-sonnet-5-5', isDefault: true }]],
    ['codex', [{ model: 'gpt-6-astra', isDefault: true }]],
  ]);
  async models(providerId: string): Promise<CatalogModel[]> {
    return this.catalog.get(providerId) ?? [];
  }
  async recheck(): Promise<void> {
    this.rechecks++;
  }
  retries: { threadId: string; turnRequestId: string; sendAt: number; reason: string }[] = [];
  failRetry = false;
  async retryTurn(threadId: string, turnRequestId: string, sendAt: number, reason: string): Promise<void> {
    if (this.failRetry) throw new Error('retry refused');
    this.retries.push({ threadId, turnRequestId, sendAt, reason });
  }
  compacted: string[] = [];
  failCompact = false;
  async compactThread(threadId: string): Promise<void> {
    if (this.failCompact) throw new Error('compaction failed');
    this.compacted.push(threadId);
  }
}

export function memoryDb(seed = true, now = T0): DB {
  const db = new Database(':memory:');
  runMigrations(db);
  if (seed) seedPolicies(db, now);
  return db;
}

export function setup(opts: { seed?: boolean } = {}) {
  const clock = new FakeClock();
  const db = memoryDb(opts.seed ?? true, clock.t);
  const cloud = new FakeCloudroom();
  // Fixed jitter (the middle of its range), so retry waits are exact in tests.
  const core = new GovernorCore(db, cloud, clock, () => undefined, () => 0.5);
  return { clock, db, cloud, core };
}

export function input(threadId: string, over: Partial<DispatchInput> = {}): DispatchInput {
  return {
    threadId,
    attempt: 'start-turn',
    providerId: 'opencode',
    model: 'qwen3-coder-30b',
    fromComposer: false,
    title: threadId,
    projectId: 'proj-1',
    parentThreadId: null,
    originPluginId: null,
    metadata: null,
    ...over,
  };
}

export function policy(over: Partial<ModelPolicy> = {}): ModelPolicy {
  return {
    id: 'p',
    display_name: 'P',
    provider: '*',
    model_pattern: '*',
    max_concurrent: 4,
    reserved_slots: 1,
    window_seconds: 3600,
    window_token_budget: 1_000_000,
    reserved_budget_pct: 0.2,
    min_launch_interval_ms: 0,
    p2_pause_pct: 0.7,
    p3_pause_pct: 0.55,
    hard_stop_pct: 0.98,
    quota_provider: null,
    upstream: null,
    fallbacks: '',
    enabled: 1,
    updated_at: T0,
    ...over,
  };
}
