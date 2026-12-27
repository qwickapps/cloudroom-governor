import { waitInfo } from './src/core/waitkind.js';
import {
  PluginCliError,
  cliCommand,
  defineCli,
  defineRpcContract,
  type ExperimentalPluginRpcHandlersWithContext,
  type MessageDispatchHookContext,
  type MessageDispatchHookDecision,
  type PluginTurnFailedEvent,
  type RoomPluginApi,
} from '@cloudroom-dev/plugin-sdk';
import { readFile } from 'node:fs/promises';
import { availableParallelism, hostname, loadavg, platform } from 'node:os';
import { z } from 'zod';
import { fromMeminfo, type HostPressure } from './src/core/hostload.js';
import { DispatchGate, boundPort, withTimeout } from './src/core/dispatch-deadline.js';
import { clipReason, GovernorCore, laneName, msg, PENDING_SWITCH, REASON_PREFIX, systemClock, type Clock, type CloudroomPort, type DispatchInput, type ListedThread } from './src/core/governor.js';
import { ask, type AskTurn, type Complete } from './src/core/ask.js';
import type { SeenThread } from './src/core/find.js';
import { liveFrom, type ItemEvent } from './src/core/activity.js';
import { applyNew, applyProposed, ChangeError, decide, describe, discard, forecast, listChanges, settlePending, undo, validateOps, type ChangeOp, type ChangeStatus, type NewChange } from './src/core/changes.js';
import { explainThread, laneOpen, modelChoices, pools, simulate, type Change } from './src/core/insight.js';
import { PRIORITY_NAMES, shortTitle } from './src/core/labels.js';
import { listSources, SOURCE_KINDS, sourceLabel, sourceOf } from './src/core/upstreams.js';
import { SIGNAL_KINDS } from './src/core/auto.js';
import { gradeCatalog, type GradeFilter } from './src/core/grades.js';
import { KEY_SECRET_SLOTS, estimateReading, fingerprint, getKey, getReading, keyStatus, listKeys, readOpenRouterKey, saveReading, type FetchLike, type KeyReading } from './src/core/keys.js';
import { listRoutes } from './src/core/routes.js';
import { LOG_GROUPS, queryLogs } from './src/core/logs.js';
import { chooseMode } from './src/core/modes.js';
import { fixForCode, loadErrorWords, machineNames, machineSummary, nameMachines, needsAttention, poolWords, threadFits, type CapacityFit, type MachineCatalog, type MachineProvider, type MachineRef } from './src/core/machines.js';
import { defaultModel, deletePreset, presetThreads, EFFORTS, getPreset, knownContext, laneFits, listPresets, presetLanes, PresetError, tagModel, upsertPreset, type CatalogModel } from './src/core/presets.js';
import { windowWords } from './src/core/quota.js';
import { STORE_MAX_AGE_MS, STORE_METHOD, STORE_PLUGIN, UsageSource } from './src/core/cloudroom-usage.js';
import { MISSING_ACP, type FailedTurn } from './src/core/recovery.js';
import type { OpenItem, TurnActivity } from './src/core/stall.js';
import {
  coercePolicyInput,
  deletePolicy,
  getPolicy,
  listPolicies,
  PolicyError,
  upsertPolicy,
} from './src/core/policies.js';
import { migrationsFor } from './src/core/migration-order.js';
import { type DB, seedPolicies, type SeedPolicy } from './src/core/schema.js';
import { accountPaceWords, type GovernorSettings, DEFAULT_SETTINGS, getSettings, parseSettingValue, SETTING_KEYS, SettingsError, updateSettings } from './src/core/settings.js';
import { snapshot } from './src/core/stats.js';
import { PRIORITY_LABELS, ROLES, type Priority, type Role } from './src/core/types.js';

// Only step down when none of the preset's own lanes can start.
function pickPresetLane<T extends { stepDown: boolean }>(open: T[], preferred?: T): T | undefined {
  return preferred && !preferred.stepDown ? preferred : open.find((c) => !c.stepDown) ?? preferred ?? open[0];
}

/** Realtime channel the pages listen on; the payload is only a nudge to refetch. */
export const CHANGED_CHANNEL = 'changed';
/** A new log event: `{ id, kind }`. The page asks for what came after its newest row. */
export const EVENT_CHANNEL = 'event';

// ------------------------------------------------------------------ RPC contract

const policySchema = z.object({
  id: z.string(),
  display_name: z.string(),
  provider: z.string(),
  model_pattern: z.string(),
  max_concurrent: z.number(),
  reserved_slots: z.number(),
  window_seconds: z.number(),
  window_token_budget: z.number(),
  reserved_budget_pct: z.number(),
  min_launch_interval_ms: z.number(),
  p2_pause_pct: z.number(),
  p3_pause_pct: z.number(),
  hard_stop_pct: z.number(),
  quota_provider: z.string().nullable(),
  upstream: z.enum(['local']).nullable(),
  fallbacks: z.string(),
  enabled: z.number(),
  updated_at: z.number(),
});

const policyPatchSchema = policySchema.partial().omit({ updated_at: true }).extend({ id: z.string().min(1).max(64) }).strict();

// Built from the defaults, so every setting is carried and editable.
const settingsSchema = z.object(
  Object.fromEntries(
    Object.entries(DEFAULT_SETTINGS).map(([k, v]) => [k, k === 'account_pace' ? z.record(z.string(), z.object({ ahead: z.boolean(), keep_pct: z.number().int().min(0).max(50) }).strict()) : typeof v === 'boolean' ? z.boolean() : typeof v === 'number' ? z.number() : k === 'usage_resets' ? z.array(z.any()) : Array.isArray(v) ? z.array(z.string()) : z.string()]),
  ) as unknown as Record<keyof typeof DEFAULT_SETTINGS, z.ZodTypeAny>,
);

const resultSchema = z.object({ ok: z.boolean(), error: z.string().nullable() });

export const rpcContract = defineRpcContract({
  status: { input: z.null(), output: z.any() },
  'policies.list': { input: z.null(), output: z.object({ policies: z.array(policySchema) }) },
  'policies.upsert': { input: policyPatchSchema, output: resultSchema.extend({ policy: policySchema.nullable() }) },
  'policies.delete': { input: z.object({ id: z.string() }).strict(), output: resultSchema },
  'settings.get': { input: z.null(), output: z.object({ settings: settingsSchema, defaults: settingsSchema }) },
  'settings.accountPace': { input: z.object({ account: z.string().min(1).max(160), value: z.object({ ahead: z.boolean(), keep_pct: z.number().int().min(0).max(50) }).strict().nullable() }).strict(), output: resultSchema },
  'settings.update': { input: settingsSchema.partial().strict(), output: resultSchema.extend({ settings: settingsSchema }) },
  /** A usage reset an account's provider granted: its account and when it expires (ms). */
  'resets.add': { input: z.object({ account: z.string().min(1).max(80), expiresAt: z.number(), note: z.string().max(200).nullable().optional() }).strict(), output: resultSchema },
  'resets.used': { input: z.object({ id: z.string().min(1).max(40) }).strict(), output: resultSchema },
  'resets.remove': { input: z.object({ id: z.string().min(1).max(40) }).strict(), output: resultSchema },
  'threads.setPriority': {
    input: z.object({ threadId: z.string().min(1), priority: z.number().int().min(0).max(3), role: z.enum(ROLES).optional(), reason: z.string().max(300).optional() }).strict(),
    output: resultSchema,
  },
  'threads.setPreset': { input: z.object({ threadId: z.string().min(1), preset: z.string().nullable() }).strict(), output: resultSchema },
  'presets.list': {
    // A request is optional: a caller that names how it will start work gets each lane's mode and a pick.
    input: z.union([z.null(), z.object({ mode: z.enum(['accept-edits', 'auto', 'full', 'flexible']), parentMode: z.enum(['accept-edits', 'auto', 'full']).nullable().optional(), launcherModes: z.array(z.enum(['accept-edits', 'auto', 'full'])).nullable().optional() }).strict()]),
    output: z.any(),
  },
  /** Read only: every preset checked against one thread's own machine (its environment's catalog). */
  'presets.forThread': { input: z.object({ threadId: z.string().min(1) }).strict(), output: z.any() },
  /** Read only: every model on the thread's own machine, eligible first, the rest with why not. */
  'threads.modelChoices': { input: z.object({ threadId: z.string().min(1) }).strict(), output: z.any() },
  /** Move a thread to one model of its own machine, checked again first. Names no machine: it never changes one. */
  'threads.chooseModel': { input: z.object({ threadId: z.string().min(1), provider: z.string().min(1), model: z.string().min(1) }).strict(), output: z.any() },
  'models.list': { input: z.null(), output: z.any() },
  'sources.list': { input: z.null(), output: z.any() },
  /** Read only: each paid key with its caps, spend, what is left, resets, where the numbers come from and how fresh they are. */
  'keys.list': { input: z.null(), output: z.any() },
  /** Read only: each project route with its steps. */
  'routes.list': { input: z.null(), output: z.any() },
  /** Reads one key's spend from its provider now (a read of the provider's metadata; the secret never leaves the server). */
  'keys.refresh': { input: z.object({ id: z.string().min(1) }).strict(), output: z.any() },
  'models.tag': { input: z.object({ provider: z.string().min(1), model: z.string().min(1), tags: z.array(z.string().max(40)).max(20) }).strict(), output: resultSchema },
  'presets.upsert': {
    input: z
      .object({
        id: z.string().min(1).max(64),
        name: z.string().optional(),
        description: z.string().optional(),
        lanes: z.string().optional(),
        effort: z.enum(EFFORTS).nullable().optional(),
        needs: z.string().optional(),
        step_down: z.string().nullable().optional(),
        position: z.number().int().optional(),
        mode: z.enum(['auto', 'manual']).optional(),
        auto_order: z.string().optional(),
        auto_exclude: z.string().optional(),
        expected: z.string().nullable().optional(),
      })
      .strict(),
    output: z.any(),
  },
  'presets.delete': { input: z.object({ id: z.string(), replacement: z.string().optional(), expectedThreads: z.number().int().optional(), expectedDefault: z.boolean().optional() }).strict(), output: resultSchema },
  // Read-only: each preset's mode and lanes with why each is there, local outcome counts, and the catalog reads behind them.
  'auto.view': { input: z.null(), output: z.any() },
  // Read-only: the whole catalog graded (with the basis, context and which presets could route to each), filtered and sorted.
  'catalog.grades': { input: z.object({ grade: z.enum(['super-smart', 'smart', 'average', 'lightweight', 'ungraded']).nullable().optional(), provider: z.string().nullable().optional(), query: z.string().max(80).nullable().optional(), minContext: z.number().int().min(0).nullable().optional(), sort: z.enum(['context', 'grade', 'name']).optional(), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(200).optional() }).strict(), output: z.any() },
  'grades.set': { input: z.object({ provider: z.string().min(1), model: z.string().min(1), grade: z.enum(['super-smart', 'smart', 'average', 'lightweight']).nullable() }).strict(), output: resultSchema },
  'outcomes.record': { input: z.object({ threadId: z.string().min(1), kind: z.enum(SIGNAL_KINDS) }).strict(), output: resultSchema },
  recheck: { input: z.null(), output: resultSchema },
  // Read-only: the account pools, why a thread waits, and what a change would do (nothing applies).
  pools: { input: z.null(), output: z.any() },
  'threads.explain': { input: z.object({ threadId: z.string().min(1) }).strict(), output: z.any() },
  /** What each thread is doing now, in plain words, from its newest items. */
  'threads.live': { input: z.object({ threadIds: z.array(z.string().min(1)).max(40) }).strict(), output: z.any() },
  /** Every thread that isn't archived (Cloudroom's list), with its Optimus preset and priority. */
  'threads.descendants': { input: z.object({ threadId: z.string().min(1) }), output: z.any() },
  'threads.archive': { input: z.object({ threadId: z.string().min(1), descendantIds: z.array(z.string()) }), output: z.any() },
  'threads.delete': { input: z.object({ threadId: z.string().min(1), confirmed: z.literal(true), descendantIds: z.array(z.string()) }), output: z.any() },
  'threads.all': { input: z.null(), output: z.any() },
  /** Read only: each Cloudroom machine, its providers and their models, from Cloudroom's own catalog. */
  'machines.catalog': { input: z.object({ refresh: z.boolean().optional() }).strict(), output: z.any() },
  /** Read only: each machine's name and whether it is online, so pages name machines (ids stay internal). */
  'machines.names': { input: z.null(), output: z.any() },
  /** Read only: each machine for one thread, whether its model and permission mode could start there, and why not. Moves nothing. */
  'threads.machines': { input: z.object({ threadId: z.string().min(1), hostId: z.string().min(1).nullable().optional(), provider: z.string().min(1).nullable().optional(), model: z.string().min(1).nullable().optional() }).strict(), output: z.any() },
  /** Read only: which harnesses on one machine can take a task in a permission mode, with needs, now; why not for the rest. */
  'machines.findCapacity': { input: z.object({ hostId: z.string().min(1), mode: z.enum(['accept-edits', 'auto', 'full']), needs: z.array(z.enum(['vision', 'long_context'])).max(2) }).strict(), output: z.any() },
  // The change log: apply now, or preview, propose, apply a proposal, discard, undo.
  'changes.list': {
    input: z.object({ status: z.array(z.enum(['proposed', 'applied', 'undone', 'discarded'])).optional(), before: z.number().int().optional(), limit: z.number().int().optional() }).strict(),
    output: z.any(),
  },
  'changes.preview': { input: z.object({ ops: z.array(z.any()).min(1).max(30) }).strict(), output: z.any() },
  'changes.apply': {
    input: z.union([z.object({ id: z.number().int() }).strict(), z.object({ title: z.string().min(1).max(200), ops: z.array(z.any()).min(1).max(30), note: z.string().max(500).optional() }).strict()]),
    output: z.any(),
  },
  'changes.discard': { input: z.object({ id: z.number().int() }).strict(), output: z.any() },
  'changes.undo': { input: z.object({ id: z.number().int() }).strict(), output: z.any() },
  'logs.query': {
    input: z
      .object({
        groups: z.array(z.string()).max(20).optional(),
        threadId: z.string().optional(),
        policyId: z.string().optional(),
        text: z.string().max(200).optional(),
        since: z.number().optional(),
        before: z.number().int().optional(),
        after: z.number().int().optional(),
        limit: z.number().int().optional(),
      })
      .strict(),
    output: z.any(),
  },
  ask: {
    input: z
      .object({
        text: z.string().min(1).max(2000),
        history: z.array(z.object({ role: z.enum(['you', 'optimus']), text: z.string().max(4000) })).max(12).optional(),
        /** What the page shows, e.g. "the Threads page, thread t1 (Docs cleanup)". */
        looking: z.string().max(300).optional(),
        /** A machine (Cloudroom host id) the question is about: Ask reads its catalog. */
        machineId: z.string().max(100).optional(),
        /** The thread on screen, if any: wins only a tie between threads of the same name. */
        selectedId: z.string().max(100).optional(),
        /** The thread the person picked when Ask asked which one. */
        pickedId: z.string().max(100).optional(),
      })
      .strict(),
    output: z.any(),
  },
  simulate: {
    input: z
      .object({
        settings: settingsSchema.partial().strict().optional(),
        policies: z.array(policyPatchSchema).max(20).optional(),
        deletePolicies: z.array(z.string()).max(20).optional(),
      })
      .strict(),
    output: z.any(),
  },
});

// ------------------------------------------------------------------ Cloudroom port

/** This machine's room: memory and swap from /proc/meminfo on Linux, load on every system. */
export async function readOwnPressure(): Promise<HostPressure | null> {
  const cores = availableParallelism();
  const load = loadavg()[1] ?? 0;
  // Windows reports a load of 0 always: no reading.
  const loadPerCpu = cores > 0 && load > 0 ? load / cores : null;
  let mem: Pick<HostPressure, 'memAvailFrac' | 'swapUsedFrac' | 'memAvailBytes'> = { memAvailFrac: null, swapUsedFrac: null };
  if (platform() === 'linux') {
    try {
      mem = fromMeminfo(await readFile('/proc/meminfo', 'utf8'));
    } catch {
      // no reading
    }
  }
  return loadPerCpu === null && mem.memAvailFrac === null ? null : { ...mem, loadPerCpu };
}

const short = (n: string) => n.trim().toLowerCase().split('.')[0] ?? '';
let ownMachine: { at: number; ids: Set<string> } | null = null;

/** Whether a Cloudroom machine is the one this server runs on: the same name as this computer. */
function ownMachineCheck(bb: RoomPluginApi) {
  return async (hostId: string): Promise<boolean> => {
    const now = Date.now();
    if (!ownMachine || now - ownMachine.at > 300_000) {
      const me = short(hostname());
      const hosts = (await bb.sdk.hosts.list()) as { id: string; name: string }[];
      ownMachine = { at: now, ids: new Set(me ? hosts.filter((h) => short(h.name) === me).map((h) => h.id) : []) };
    }
    return ownMachine.ids.has(hostId);
  };
}

/** The governor's view of Cloudroom, through the plugin SDK. */
export function sdkPort(bb: RoomPluginApi, clock: Clock = systemClock, readRoom: (() => Promise<HostPressure | null>) | null = readOwnPressure): CloudroomPort {
  const isOwnMachine = ownMachineCheck(bb);
  const usage = new UsageSource({
    now: () => clock.now(),
    readStore: () =>
      bb.sdk.plugins.callRpc({
        pluginId: STORE_PLUGIN,
        method: STORE_METHOD,
        input: { force: false, machineIds: null, providerId: null, maxAgeMs: STORE_MAX_AGE_MS },
        outputSchema: z.object({ machines: z.array(z.any()) }).passthrough(),
        signal: AbortSignal.timeout(5_000),
      }),
    askDirect: async (hostId, providerId) => {
      // Without a host: the account the server's own machine is signed in to; with one, that machine's.
      const args = { ...(hostId ? { hostId } : {}), ...(providerId ? { providerId } : {}) };
      return ((await bb.sdk.system.usageLimits(Object.keys(args).length ? args : undefined)) as Record<string, unknown>) ?? {};
    },
  });
  return {
    async stopThread(threadId) {
      await bb.sdk.threads.stop({ threadId });
    },
    async sendMessage(threadId, text) {
      await bb.sdk.threads.send({ threadId, mode: 'auto', input: [{ type: 'text', text, mentions: [] }] } as Parameters<typeof bb.sdk.threads.send>[0]);
    },
    async threadStatus(threadId) {
      try {
        const t = await bb.sdk.threads.get({ threadId });
        return t.archivedAt != null || t.deletedAt != null ? null : t.status;
      } catch (err) {
        if (/\b404\b|not.?found/i.test(msg(err))) return null;
        throw err;
      }
    },
    async threadParent(threadId) {
      const t = await bb.sdk.threads.get({ threadId, signal: AbortSignal.timeout(4000) });
      if (t.archivedAt != null || t.deletedAt != null || !t.parentThreadId || await manuallyStopped(bb, t.parentThreadId)) return null;
      return t.parentThreadId;
    },
    async waiterState(threadId) {
      return bb.sdk.threads.get({ threadId, signal: AbortSignal.timeout(4_000) });
    },
    async tokenCounters(threadId) {
      const rows = await bb.sdk.threads.events.list({ threadId, types: ['thread/tokenUsage/updated'], order: 'desc', limit: '1' });
      const data = (rows[0] as { data?: { tokenUsage?: { total?: Record<string, unknown> } } } | undefined)?.data;
      const t = data?.tokenUsage?.total;
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
      const total = num(t?.totalTokens);
      if (total === null) return null;
      // Providers report cache reads as cachedInputTokens and/or cacheReadInputTokens; take the larger, never both.
      const cached = Math.max(num(t?.cachedInputTokens) ?? 0, num(t?.cacheReadInputTokens) ?? 0);
      return { total, cached };
    },
    async usageLimits(hostId, providerId) {
      // Cloudroom's own usage store first (no extra asks of the provider), else ask through Cloudroom.
      return usage.read(hostId ?? null, providerId);
    },
    async providerHosts() {
      const hosts = (await bb.sdk.hosts.list()) as { id: string; name: string; status?: string }[];
      return hosts.filter((h) => h.status === undefined || h.status === 'connected').map((h) => ({ id: h.id, name: h.name }));
    },
    async providers(hostId) {
      const r = (await bb.sdk.system.providerStates(hostId ? { hostId } : undefined)) as { providers?: { providerId: string; status: string }[] };
      if (!Array.isArray(r.providers)) throw new Error('provider states unavailable');
      return r.providers.filter((p) => p.status === 'ready').map((p) => p.providerId);
    },
    async providerInfo() {
      const list = (await bb.sdk.providers.list()) as {
        id: string;
        displayName?: string;
        logoUrl?: string | null;
        pluginId?: string;
        icon?: { glyph?: string } | null;
        strings?: { iconTint?: { light: string; dark: string } };
        capabilities?: { permissionModes?: string[] };
      }[];
      return list.map((p) => ({
        id: p.id,
        name: p.displayName?.trim() || p.id,
        logoUrl: p.logoUrl ?? null,
        pluginId: p.pluginId ?? null,
        glyph: p.icon?.glyph ?? null,
        tint: p.strings?.iconTint ?? null,
        modes: p.capabilities?.permissionModes ?? null,
      }));
    },
    async fleetProviders() {
      const hosts = await bb.sdk.hosts.list();
      if (!hosts.length || hosts.some(h => h.status !== 'connected')) return null;
      const catalogs = await Promise.all(hosts.map(h => bb.sdk.providers.list({ hostId: h.id })));
      if (catalogs.some(list => !list.length)) return null;
      return new Set(catalogs.flat().map(provider => provider.id));
    },
    async allProviders() {
      const r = (await bb.sdk.system.providerStates()) as { providers?: { providerId: string; status: string }[] };
      return (r.providers ?? []).map((p) => p.providerId);
    },
    async updateThread(threadId, providerId, model, effort) {
      if (!model) throw new Error(`no model to pick on ${providerId}`);
      let current = await bb.sdk.threads.get({ threadId });
      if (current.status === 'stopping') {
        await bb.sdk.threads.wait({ threadId, status: 'idle', timeoutMs: 4000 });
        current = await bb.sdk.threads.get({ threadId });
      }
      if (current.archivedAt != null || current.deletedAt != null || current.status === 'stopping') throw new Error('thread is gone or still stopping');
      // A thread whose first turn hasn't run yet (pending) can't be switched at all: Cloudroom answers
      // 409 "Wait until the agent finishes, then switch" for as long as its first message waits, so
      // asking only fills the log (rupa, Dec 24: every few seconds for three held cards). Say so here.
      if (current?.status === 'pending') throw new Error(PENDING_SWITCH);
      const sameHarness = !current?.providerId || current.providerId === providerId;
      // The move to another harness goes without idleSessionOnly, which is what refused a busy
      // thread. Refuse it here as Cloudroom would: it counts starting and active as running.
      if (!sameHarness && (current?.status === 'active' || current?.status === 'starting')) throw new Error('thread is busy; it moves to another harness only when idle');
      // Same harness: Cloudroom's idle-session shortcut changes the model on the live session, so
      // nothing is carried over. Another harness: Cloudroom moves the thread in place (its ADR 0211),
      // a new session of that harness that reads the earlier conversation; the shortcut refuses that
      // with 409 "The thread changed. Choose a model from its current harness." Cloudroom's own
      // picker and its Director plugin switch harnesses this way too.
      await bb.sdk.threads.update({
        threadId,
        providerId,
        model,
        ...(effort ? { reasoningLevel: effort } : {}),
        ...(sameHarness ? { idleSessionOnly: true, resend: false } : {}),
      } as Parameters<typeof bb.sdk.threads.update>[0]);
    },
    async listThreads(status) {
      if (!status) return bb.sdk.threads.list({ archived: false, sort: 'updated', limit: 500 });
      // One page of failed subagents, newest first. The server sorts by 'updated' or 'created' only and has no 'beforeId', whatever the SDK types
      // allow (asking for sort 'id' failed every pass on the live install, Dec 26).
      return bb.sdk.threads.list({ archived: false, hasParent: true, includeHidden: true, status, sort: 'created', limit: 500, signal: AbortSignal.timeout(4000) });
    },
    async recoveryPending(threadId) {
      const signal = AbortSignal.timeout(4000);
      const t = await bb.sdk.threads.get({ threadId, signal });
      if (t.archivedAt != null || t.deletedAt != null || t.status !== 'error' || t.dispatchingMessageCount) return true;
      if (t.queuedMessageCount) {
        const queue = await bb.sdk.threads.queuedMessages.list({ threadId, signal });
        if (queue.some(q => q.pausedByStop || q.payload.kind === 'retry')) return true;
      }
      return await manuallyStopped(bb, threadId);
    },
    async threadCatalog(threadId, providers, hostId) {
      const signal = AbortSignal.timeout(5000);
      const thread = await bb.sdk.threads.get({ threadId, signal });
      const result = new Map<string, CatalogModel[]>();
      if (!thread.environmentId && !hostId) return result;
      const scope = thread.environmentId ? { environmentId: thread.environmentId } : { hostId: hostId! };
      await Promise.all(providers.map(async providerId => {
        try {
          const options = await bb.sdk.providers.models({ ...scope, projectId: thread.projectId, providerId, signal });
          if (options.modelLoadError) return;
          const info = options.providers.find(p => p.id === providerId && p.available);
          if (!info) {
            result.set(providerId, []);
            return;
          }
          const permissionModes = (info as { capabilities?: { permissionModes?: string[] } }).capabilities?.permissionModes ?? null;
          // routeProviderId identifies the upstream inside the harness (e.g. Pi).
          // The scoped execution-options query identifies the Cloudroom provider.
          const convert = (m: typeof options.models[number], selectedOnly: boolean): CatalogModel => ({
            model: m.model, isDefault: m.isDefault, selectedOnly,
            vision: m.modelInfo?.vision, contextWindow: m.modelInfo?.contextWindow, permissionModes,
          });
          // Cloudroom may list a model twice (GitHub Copilot's 'auto'): one entry each.
          const all = [...options.models.map(m => convert(m, false)), ...(options.selectedOnlyModels ?? []).map(m => convert(m, true))];
          result.set(providerId, all.filter((m, i) => all.findIndex(x => x.model === m.model) === i));
        } catch {
          // No verified catalog for this provider on this machine.
        }
      }));
      return result;
    },
    async models(providerId) {
      const r = (await bb.sdk.providers.models({ providerId })) as {
        models?: { model: string; displayName?: string; isDefault?: boolean; parameterCount?: string; modelInfo?: { vision?: boolean; contextWindow?: number; parameters?: string; creator?: string }; localOnly?: boolean; supportedReasoningEfforts?: { reasoningEffort: string }[] }[];
      };
      return (r.models ?? []).map(
        (m): CatalogModel => ({
          model: m.model,
          displayName: m.displayName ?? null,
          isDefault: m.isDefault ?? null,
          vision: m.modelInfo?.vision ?? null,
          contextWindow: m.modelInfo?.contextWindow ?? null,
          parameters: m.modelInfo?.parameters ?? m.parameterCount ?? null,
          creator: m.modelInfo?.creator ?? null,
          localOnly: m.localOnly ?? null,
          efforts: (m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort),
        }),
      );
    },
    async recheck() {
      await bb.experimental_hooks.recheck('message.dispatch');
    },
    async retryTurn(threadId, turnRequestId, sendAt, reason) {
      const t = await bb.sdk.threads.get({ threadId, signal: AbortSignal.timeout(4000) });
      if (t.archivedAt != null || t.deletedAt != null || t.status !== 'error' || await manuallyStopped(bb, threadId)) throw new Error('thread no longer failed or was stopped');
      await bb.sdk.threads.retry({ threadId, turnRequestId, sendAt, reason });
    },
    async compactThread(threadId) {
      await bb.sdk.threads.compact({ threadId });
    },
    async hostPressure(hostId) {
      // Only the server's own machine can be read: a thread with no machine, or one whose machine
      // has this machine's name. Another machine can't be read from here, so it keeps today's behaviour.
      if (!readRoom || (hostId !== null && !(await isOwnMachine(hostId)))) return null;
      return readRoom();
    },
    async turnActivity(threadId) {
      const [progress, watchdog, started, items] = await Promise.all([
        bb.sdk.threads.events.list({ threadId, types: PROGRESS_EVENTS, order: 'desc', limit: '1' }),
        bb.sdk.threads.events.list({ threadId, types: ['system/provider-turn-watchdog'], order: 'desc', limit: '1' }),
        bb.sdk.threads.events.list({ threadId, types: ['item/started'], order: 'desc', limit: String(EVENT_PAGE) }),
        bb.sdk.threads.events.list({ threadId, types: ['item/started', ...ITEM_EVENTS], order: 'desc', limit: String(EVENT_PAGE) }),
      ]);
      // Is the newest item that started still open? Read what came after it (its completion, or the
      // end or replacement of its turn) in pages of at most 100, Cloudroom's limit.
      const step = (started as { data?: { item?: { type?: string } } }[]).find((e) => e.data?.item?.type !== 'userMessage');
      const newest = step as { seq?: unknown; data?: { item?: { id?: unknown } } } | undefined;
      const after: unknown[] = [];
      if (newest && typeof newest.seq === 'number') {
        let from = newest.seq;
        for (let page = 0; page < EVENT_PAGES; page++) {
          const rows = (await bb.sdk.threads.events.list({ threadId, types: STEP_ENDS, afterSeq: String(from), order: 'asc', limit: String(EVENT_PAGE) })) as { seq?: unknown }[];
          after.push(...rows);
          if (rows.length < EVENT_PAGE || openItemFrom(step, after) === null) break;
          const last = rows[rows.length - 1]?.seq;
          if (typeof last !== 'number' || last <= from) break;
          from = last;
        }
      }
      // Output is any item but the echo of the message the turn was given.
      const output = (items as { createdAt?: unknown; data?: { item?: { type?: string } } }[]).find((e) => e.data?.item?.type !== 'userMessage');
      // A full page of echoes says nothing about what came before it: not known, so never called silent.
      const unknown = !output && items.length >= EVENT_PAGE;
      return { ...turnActivityFrom(progress[0], watchdog[0]), openItem: openItemFrom(step, after), itemAt: unknown ? undefined : finite(output?.createdAt) };
    },
    async latestTurnRequestId(threadId) {
      const rows = await bb.sdk.threads.events.list({ threadId, types: ['client/turn/requested'], order: 'desc', limit: '20' });
      return turnRequestIdFrom(rows);
    },
    async contextUsage(threadId) {
      const rows = await bb.sdk.threads.events.list({ threadId, types: ['thread/contextWindowUsage/updated'], order: 'desc', limit: '1' });
      const latest = rows[0] as { seq?: number; data?: { contextWindowUsage?: { snapshot?: { categories?: { kind?: string; tokens?: number }[] } } } } | undefined;
      const cats = latest?.data?.contextWindowUsage?.snapshot?.categories;
      let used = Array.isArray(cats) ? cats.filter((c) => c.kind === 'used' && typeof c.tokens === 'number' && Number.isFinite(c.tokens)).reduce((n, c) => n + Math.max(0, c.tokens ?? 0), 0) : 0;
      // Include every completed item after the usage snapshot (or all history when no snapshot
      // exists). Paging is essential: a long conversation must never be measured by its tail.
      let after = latest?.seq;
      for (;;) {
        const items = await bb.sdk.threads.events.list({ threadId, types: ['item/completed'], order: 'asc', limit: '100', ...(after !== undefined ? { afterSeq: String(after) } : {}) });
        for (const event of items) {
          const item = (event as { data?: { item?: unknown } }).data?.item;
          if (item) used += Math.ceil(JSON.stringify(item).length / 4);
        }
        const last = items.at(-1)?.seq;
        if (items.length < 100 || last === undefined || (after !== undefined && last <= after)) break;
        after = last;
      }
      return used > 0 ? used : null;
    },
    async turnWaitingOn(threadId) {
      const [thread, pending] = await Promise.all([bb.sdk.threads.get({ threadId }), bb.sdk.threads.interactions.list({ threadId })]);
      return waitingOnFrom(thread, pending);
    },
    async threadGoal(threadId) {
      const rows = await bb.sdk.threads.events.list({ threadId, types: ['thread/goal/updated', 'thread/goal/cleared'], order: 'desc', limit: '1' });
      return goalFrom(rows[0]);
    },
    async restartTurn(threadId, turnRequestId, sendAt, reason) {
      const r = await bb.sdk.threads.retry({ threadId, ...(turnRequestId ? { turnRequestId } : {}), sendAt, reason });
      const id = (r as { turnRequestId?: unknown } | undefined)?.turnRequestId;
      return typeof id === 'string' && id !== '' ? id : null;
    },
  };
}

/**
 * Thread events that show a turn moving: items starting and finishing, streamed output, tool and
 * background progress, token use, turn events. The watchdog's own event and other system events
 * are left out, so they never count as progress.
 */
const PROGRESS_EVENTS = [
  'item/started',
  'item/completed',
  'item/agentMessage/delta',
  'item/reasoning/textDelta',
  'item/reasoning/summaryTextDelta',
  'item/commandExecution/outputDelta',
  'item/fileChange/outputDelta',
  'item/mcpToolCall/progress',
  'item/toolCall/progress',
  'item/plan/delta',
  'item/backgroundTask/progress',
  'item/backgroundTask/completed',
  'item/delegation/progress',
  'item/delegation/completed',
  'turn/started',
  'turn/completed',
  'turn/input/accepted',
  'turn/diff/updated',
  'turn/plan/updated',
  'thread/tokenUsage/updated',
  'thread/contextWindowUsage/updated',
  'thread/compacted',
] as const;

const ITEM_EVENTS = PROGRESS_EVENTS.filter((t): t is Extract<(typeof PROGRESS_EVENTS)[number], `item/${string}`> => t.startsWith('item/'));

/** Cloudroom's most events per threads.events.list page, and how many pages a progress read may take. */
const EVENT_PAGE = 100;
const EVENT_PAGES = 50;
/** What ends a step: its own completion, the end of its turn, or a newer turn that replaced it. */
const STEP_ENDS = ['item/completed', 'turn/completed', 'system/thread/interrupted', 'client/turn/requested'] as const;

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Read the newest progress event and the newest watchdog event of a thread into a `TurnActivity`. */
export function turnActivityFrom(progress: unknown, watchdog: unknown): TurnActivity {
  const p = progress as { seq?: unknown; createdAt?: unknown } | undefined;
  const w = watchdog as { type?: unknown; data?: { firedAt?: unknown; lastActivityEventSequence?: unknown; thresholdMs?: unknown } } | undefined;
  const wd = w?.type === 'system/provider-turn-watchdog' ? w.data : undefined;
  const firedAt = finite(wd?.firedAt);
  const lastActivitySeq = finite(wd?.lastActivityEventSequence);
  return {
    progressSeq: finite(p?.seq),
    progressAt: finite(p?.createdAt),
    watchdog: firedAt !== null && lastActivitySeq !== null ? { firedAt, lastActivitySeq, thresholdMs: finite(wd?.thresholdMs) ?? 0 } : null,
  };
}

/**
 * Item kinds that are the model's own output (its message, reasoning, plan) or the person's
 * message: an open one of these is not a step the turn waits on, so it never stretches the limit.
 */
const MODEL_ITEMS = new Set(['userMessage', 'agentMessage', 'reasoning', 'plan', 'planSteps']);

/**
 * The newest `item/started` event, unless an `item/completed` for the same item id came after it
 * (`completedAfter` holds the completions written after it): the step still running, or null.
 */
export function openItemFrom(started: unknown, completedAfter: unknown): OpenItem | null {
  const s = started as { type?: unknown; createdAt?: unknown; data?: { item?: { id?: unknown; type?: unknown } } } | undefined;
  if (s?.type !== 'item/started') return null;
  const id = s.data?.item?.id;
  if (typeof id !== 'string' || id === '') return null;
  const kind = typeof s.data?.item?.type === 'string' ? s.data.item.type : null;
  if (kind !== null && MODEL_ITEMS.has(kind)) return null;
  // Done when it completed, its turn ended (completed or interrupted), or a newer turn replaced it
  // (a steer joins the running turn, so it doesn't).
  const done = Array.isArray(completedAfter)
    ? completedAfter.some((r) => {
        const c = r as { type?: unknown; data?: { item?: { id?: unknown }; target?: { kind?: unknown } } } | undefined;
        if (c?.type === 'item/completed') return c.data?.item?.id === id;
        if (c?.type === 'turn/completed' || c?.type === 'system/thread/interrupted') return true;
        return c?.type === 'client/turn/requested' && c.data?.target?.kind !== 'steer';
      })
    : false;
  return done ? null : { id, kind, startedAt: finite(s.createdAt) };
}

/**
 * The request id of the thread's newest turn, from its `client/turn/requested` events (newest
 * first). A steer joins the turn that is running, so it is skipped: the turn's own request is the
 * one `threads.retry` re-runs.
 */
export function turnRequestIdFrom(rows: unknown): string | null {
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    const r = row as { type?: unknown; data?: { requestId?: unknown; target?: { kind?: unknown } } } | undefined;
    if (r?.type !== 'client/turn/requested') continue;
    if (r.data?.target?.kind === 'steer') continue;
    const id = r.data?.requestId;
    if (typeof id === 'string' && id !== '') return id;
  }
  return null;
}

/** Why a quiet thread may be waiting rather than stuck, from its DTO and its pending interactions. */
export function waitingOnFrom(thread: unknown, pending: unknown): string | null {
  if (Array.isArray(pending) && pending.length > 0) {
    return `${pending.length === 1 ? 'a question or approval' : `${pending.length} questions or approvals`} waiting for a person`;
  }
  const t = thread as
    | { runtime?: { displayStatus?: unknown }; activeBackgroundAgentCount?: unknown; activeBackgroundCommandCount?: unknown; activeWorkflowCount?: unknown }
    | null
    | undefined;
  const shown = t?.runtime?.displayStatus;
  if (shown === 'host-reconnecting' || shown === 'waiting-for-host') return 'its machine is reconnecting';
  if (shown === 'provisioning') return 'its environment is being set up';
  const count = (v: unknown) => (typeof v === 'number' && v > 0 ? v : 0);
  const counts: [number, string][] = [
    [count(t?.activeBackgroundAgentCount), 'background agent'],
    [count(t?.activeBackgroundCommandCount), 'background command'],
    [count(t?.activeWorkflowCount), 'workflow'],
  ];
  const parts = counts.filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}${n === 1 ? '' : 's'}`);
  return parts.length ? `waiting on ${parts.join(', ')}` : null;
}

/** The thread's goal from its newest goal event, while it has one that isn't complete. */
export function goalFrom(row: unknown): string | null {
  const r = row as { type?: unknown; data?: { objective?: unknown; status?: unknown } } | undefined;
  if (r?.type !== 'thread/goal/updated' || r.data?.status === 'complete') return null;
  const o = r.data?.objective;
  return typeof o === 'string' && o.trim() !== '' ? o.trim() : null;
}

/** The error a failed thread shows, from its newest events (turn.failed carries no words), or null. */
async function failureDetails(bb: RoomPluginApi, threadId: string): Promise<Pick<FailedTurn, 'text' | 'failedAt'>> {
  try {
    const [last] = (await bb.sdk.threads.events.list({ threadId, types: ['system/error', 'provider/error', 'client/turn/rejected', 'client/turn/requested'], order: 'desc', limit: '1', signal: AbortSignal.timeout(4000) })) as {
      type: string;
      createdAt?: number;
      data?: { message?: string; detail?: string };
    }[];
    if (last?.type && last.type !== 'client/turn/requested') {
      const { message, detail } = last.data ?? {};
      return { text: [message, detail].filter(Boolean).join(': ') || null, failedAt: last.createdAt };
    }
  } catch {
    // No error words. Use the last activity time for the age guard.
  }
  const t = await bb.sdk.threads.get({ threadId, signal: AbortSignal.timeout(4000) });
  return { text: null, failedAt: t.lastActivityAt ?? t.updatedAt };
}

export async function failureText(bb: RoomPluginApi, threadId: string): Promise<string | null> {
  return failureDetails(bb, threadId).then(f => f.text ?? null, () => null);
}

async function hasStarted(bb: RoomPluginApi, threadId: string): Promise<boolean> {
  const rows = await bb.sdk.threads.events.list({ threadId, types: ['thread/started', 'turn/started'], order: 'desc', limit: '1', signal: AbortSignal.timeout(4000) });
  return rows.length > 0;
}

async function manuallyStopped(bb: RoomPluginApi, threadId: string): Promise<boolean> {
  const [last] = await bb.sdk.threads.events.list({ threadId, types: ['system/thread/interrupted', 'client/turn/requested'], order: 'desc', limit: '1', signal: AbortSignal.timeout(4000) });
  return last?.type === 'system/thread/interrupted' && (last.data as { reason?: string }).reason === 'manual-stop';
}

function isQuotaReply(text: string | null | undefined): boolean {
  return /^Error: You have exceeded your monthly quota( \(Request ID: [^)]*\))?\.?$/.test(text?.trim() ?? '');
}

/** The newest turn's reply, when all it says is the provider's quota error (GitHub Copilot ends such a turn as completed); else null. */
export async function quotaReplyId(bb: RoomPluginApi, threadId: string): Promise<string | null> {
  try {
    const rows = (await bb.sdk.threads.events.list({ threadId, types: ['item/completed', 'client/turn/requested'], order: 'desc', limit: '20' })) as {
      id?: string;
      seq?: number;
      type: string;
      data?: { item?: { type?: string; text?: string } };
    }[];
    for (const e of rows) {
      if (e.type === 'client/turn/requested') return null;
      if (e.data?.item?.type !== 'agentMessage') continue;
      return isQuotaReply(e.data.item.text) ? String(e.id ?? `${threadId}:${e.seq}`) : null;
    }
    return null;
  } catch {
    return null;
  }
}

/** Map Cloudroom's `turn.failed` event onto recovery's input. */
export function failedTurn(event: PluginTurnFailedEvent): FailedTurn {
  return {
    threadId: event.threadId,
    requestId: event.requestId,
    category: event.errorInfo?.category ?? null,
    httpStatus: event.errorInfo?.httpStatusCode ?? null,
    inputAccepted: event.inputAccepted === true,
    attemptNumber: typeof event.attemptNumber === 'number' && event.attemptNumber >= 1 ? event.attemptNumber : 1,
    interruptionReason: event.interruptionReason ?? null,
    providerCode: event.errorInfo?.providerCode ?? null,
    turnStartedBeforeBoot: event.turnStartedBeforeBoot === true,
  };
}

/** Map Cloudroom's checkpoint context onto the governor's input. */
export function toDispatchInput(ctx: MessageDispatchHookContext, metadata: Record<string, unknown> | null, originMetadata: DispatchInput['originMetadata'] = null): DispatchInput {
  return {
    threadId: ctx.thread.id,
    attempt: ctx.attempt === 'join-turn' ? 'join-turn' : 'start-turn',
    providerId: ctx.requestedExecution.providerId,
    model: ctx.requestedExecution.model,
    fromComposer: ctx.fromComposer === true,
    title: ctx.thread.title ?? null,
    projectId: ctx.thread.projectId ?? null,
    parentThreadId: ctx.thread.parentThreadId ?? ctx.parentThreadId ?? null,
    originPluginId: ctx.thread.originPluginId ?? (typeof ctx.originPluginId === 'string' && ctx.originPluginId !== 'mixed' ? ctx.originPluginId : null),
    metadata,
    originMetadata,
    // A provider or model chosen explicitly for this message is never moved to another lane.
    pinned: ctx.executionSources?.providerId === 'explicit' || ctx.executionSources?.model === 'explicit',
    initiator: ctx.initiator ?? null,
    hostId: ctx.host?.id ?? null,
    permissionMode: ctx.requestedExecution.permissionMode ?? null,
    messageTokens: Math.ceil(ctx.input.text.length / 4),
  };
}

/**
 * Every machine Cloudroom knows and what it can run. Only machines that are connected and active
 * are asked (a suspended one is never woken). One provider failing hides nothing else: its list
 * is reported as unknown with a plain reason, never Cloudroom's raw error detail.
 */
export async function machineCatalogs(bb: RoomPluginApi): Promise<MachineCatalog[]> {
  let hosts: Awaited<ReturnType<RoomPluginApi['sdk']['hosts']['list']>>;
  try {
    hosts = await bb.sdk.hosts.list();
  } catch (err) {
    throw new Error(`Couldn't list Cloudroom's machines: ${msg(err)}`);
  }
  return Promise.all(
    hosts.map(async (h): Promise<MachineCatalog> => {
      const base = { id: h.id, name: h.name?.trim() || 'Unnamed machine' };
      const phase = h.lifecycle?.phase ?? 'active';
      if (h.status !== 'connected') return { ...base, online: false, reason: `${base.name} is disconnected`, providers: [] };
      if (phase !== 'active') return { ...base, online: false, reason: `${base.name} is ${phase}`, providers: [] };
      let list: { id: string; displayName?: string }[];
      try {
        list = (await bb.sdk.providers.list({ hostId: h.id, signal: AbortSignal.timeout(5000) })) as { id: string; displayName?: string }[];
      } catch {
        return { ...base, online: true, reason: `Couldn't list the providers on ${base.name}`, providers: [] };
      }
      const providers = await Promise.all(
        list.map(async (p): Promise<MachineProvider> => {
          const row: MachineProvider = { id: p.id, name: p.displayName?.trim() || p.id, available: false, scope: null, error: null, models: [] };
          try {
            const r = (await bb.sdk.providers.models({ hostId: h.id, providerId: p.id, signal: AbortSignal.timeout(5000) })) as {
              modelLoadError?: { code: string; hostUnavailable?: string } | null;
              providers?: { id: string; available?: boolean; capabilities?: { modelCatalogScope?: 'host' | 'workspace'; permissionModes?: string[] } }[];
              models?: { model: string; displayName?: string; isDefault?: boolean }[];
              selectedOnlyModels?: { model: string; displayName?: string; isDefault?: boolean }[];
            };
            if (r.modelLoadError) return { ...row, error: loadErrorWords(r.modelLoadError), fix: fixForCode(r.modelLoadError.code) };
            const entry = r.providers?.find((x) => x.id === p.id);
            const model = (m: { model: string; displayName?: string; isDefault?: boolean }, selectedOnly: boolean) => ({ model: m.model, displayName: m.displayName?.trim() || null, isDefault: m.isDefault === true, selectedOnly });
            // Cloudroom may list a model twice (GitHub Copilot's 'auto'): one entry each.
            const all = [...(r.models ?? []).map((m) => model(m, false)), ...(r.selectedOnlyModels ?? []).map((m) => model(m, true))];
            return {
              ...row,
              available: entry ? entry.available !== false : true,
              scope: entry?.capabilities?.modelCatalogScope ?? null,
              modes: entry?.capabilities?.permissionModes ?? null,
              models: all.filter((m, i) => all.findIndex((x) => x.model === m.model) === i),
            };
          } catch {
            return { ...row, error: "its model list couldn't be read", fix: 'recheck' };
          }
        }),
      );
      return { ...base, online: true, reason: null, providers };
    }),
  );
}

/**
 * Which harnesses on one machine could take a task now, read only: listed there and readable, with
 * the permission mode, a model with the needs, and room in Optimus's lanes for Normal work.
 */
export function findCapacity(core: GovernorCore, m: MachineCatalog, mode: string, needs: string[]): CapacityFit[] {
  const out = m.providers.map((p): CapacityFit => {
    const no = (why: string): CapacityFit => ({ provider: p.id, name: p.name, ok: false, model: null, why });
    if (!m.online) return no(m.reason ?? `${m.name} is offline`);
    if (m.reason) return no(m.reason);
    const bad = needsAttention(p);
    if (bad) return no(bad.error);
    if (p.modes?.length && !p.modes.includes(mode)) return no(`${p.name} doesn't offer ${mode} permission on ${m.name}`);
    const models = p.models.filter((x) => !x.selectedOnly);
    const fitting = models.filter((x) => laneFits(core.db, { provider: p.id, model: x.model }, needs, { model: x.model }).ok);
    if (!fitting.length) return no(`no model of ${p.name} there is known to have ${needs.map((n) => n.replace('_', ' ')).join(' and ')}`);
    const now = core.clock.now();
    const s = core.settings();
    for (const x of fitting) if (core.laneCapacity({ provider: p.id, model: x.model }, '', 1, now, s, m.id).ok) return { provider: p.id, name: p.name, ok: true, model: x.model, why: `ready now on ${x.displayName ?? x.model}` };
    return no('no room now for Normal work on its models');
  });
  return out.sort((a, b) => Number(b.ok) - Number(a.ok) || a.name.localeCompare(b.name));
}

// ------------------------------------------------------------------ plugin factory

/** How many paid-key secrets Optimus can hold. Cloudroom plugin settings are declared up front, so each key names one slot. */
export { KEY_SECRET_SLOTS };

export interface PluginOptions {
  /** Reads the secret in a key's slot (tests pass a fake). Default: this plugin's own secret settings. */
  keySecret?: (slot: string) => Promise<string | undefined>;
  /** How long the dispatch checkpoint may take before it defers the message (default 6 s; Cloudroom's own limit is 10 s). Tests shorten it. */
  dispatchDeadlineMs?: number;
  /** Jitter source for deferrals (tests pass a fixed one). */
  rand?: () => number;
  /** The HTTP call to a provider's key endpoint (tests pass a fake). Default: fetch. */
  keyFetch?: FetchLike;
  clock?: Clock;
  port?: (bb: RoomPluginApi) => CloudroomPort;
  /** The model call Ask uses (tests pass a fake). Default: Cloudroom's completion service, when the host has it. */
  complete?: Complete | null;
  /** The policies a new install starts with (tests seed an example fleet). Default: SEED_POLICIES. */
  seedPolicies?: readonly SeedPolicy[];
  /** Tests only: fixture rows written once the database is open (catalog reads, outcome counts). */
  seed?: (db: DB) => void;
  /** Reads the server's own machine's room (tests pass null, so the test machine's load never counts). Default: readOwnPressure. */
  hostRoom?: (() => Promise<HostPressure | null>) | null;
}

/** Cloudroom's one-shot JSON completion, when this host offers it. */
function hostComplete(bb: RoomPluginApi): Complete | null {
  const ai = (bb as { experimental_aiServices?: { complete?: unknown } }).experimental_aiServices;
  if (!ai || typeof ai.complete !== 'function') return null;
  return (args) => (ai.complete as Complete)(args);
}

/**
 * What another installed plugin may not do through Optimus's rpc: change settings, policies,
 * presets, threads or tags, apply or undo changes, or use Ask. Those answer Optimus's own pages,
 * and Cloudroom's CLI and agents through the CLI. The host names a plugin caller with a per-load
 * token only it knows. Reads stay open.
 */
export const WRITE_RPCS: Record<string, string> = {
  'keys.refresh': 'Reading a paid key',
  'policies.upsert': 'Changing a lane',
  'policies.delete': 'Deleting a lane',
  'settings.update': 'Changing settings',
  'settings.accountPace': 'Changing account pace',
  'resets.add': 'Adding a usage reset',
  'resets.used': 'Marking a usage reset used',
  'resets.remove': 'Removing a usage reset',
  'threads.archive': 'Archiving a thread',
  'threads.delete': 'Deleting a thread',
  'threads.setPriority': "Changing a thread's priority",
  'threads.setPreset': "Changing a thread's preset",
  'threads.chooseModel': "Changing a thread's model",
  'models.tag': 'Tagging a model',
  'grades.set': 'Correcting a model\'s grade',
  'outcomes.record': 'Recording feedback or a verified result for a model',
  'presets.upsert': 'Changing a preset',
  'presets.delete': 'Deleting a preset',
  'changes.apply': 'A change',
  'changes.discard': 'Discarding a change',
  'changes.undo': 'Undoing a change',
  ask: 'Ask',
};

export function refusePluginCaller(ctx: { readonly experimental_caller?: { readonly kind: string } } | undefined, what: string): void {
  if (ctx?.experimental_caller?.kind === 'plugin') throw new Error(`${what} is only for Optimus's own pages and Cloudroom, not for other plugins`);
}

type AnyHandler = (input: unknown, ctx?: { readonly experimental_caller?: { readonly kind: string } }) => unknown;

/** A Cloudroom machine as messages need it: its name and whether it is online. Never woken. */
function machineRef(h: { id: string; name?: string | null; status?: string; lifecycle?: { phase?: string } | null }): MachineRef {
  return { id: h.id, name: h.name?.trim() ?? '', online: h.status === 'connected' && (h.lifecycle?.phase ?? 'active') === 'active' };
}

/** The first list of machine names being read, per governor: callers wait for it, once. */
const firstMachines = new WeakMap<GovernorCore, Promise<void>>();

/**
 * Cloudroom's machine names, so every message names a machine and never shows its id. Listed at
 * most once a minute (hosts.list asks no machine anything). Only the first list is waited for (at
 * most 3 s); later ones refresh in the background. A failed list keeps the last one.
 */
export async function knowMachines(bb: RoomPluginApi, core: GovernorCore, maxAgeMs = 60_000): Promise<void> {
  const now = core.clock.now();
  if (now - core.machinesReadAt >= maxAgeMs) {
    core.machinesReadAt = now;
    const read = Promise.race([(async () => bb.sdk.hosts.list())(), new Promise<never>((_, no) => setTimeout(() => no(new Error('timed out')), 3000).unref?.())])
      .then((hosts) => {
        core.machines = hosts.map(machineRef);
      })
      .catch(() => undefined);
    if (!firstMachines.has(core)) firstMachines.set(core, read);
  }
  await firstMachines.get(core);
}

/** A page of the log with each machine named: details written before a name was known show no id. */
function namedLogs<P extends { events: { detail: string | null }[] }>(page: P, machines: readonly MachineRef[]): P {
  return { ...page, events: page.events.map((e) => (e.detail ? { ...e, detail: nameMachines(e.detail, machines) } : e)) };
}

/** Every handler or command first makes sure the machine names are fresh. */
function withMachineNames<H extends object>(know: () => Promise<void>, handlers: H): H {
  const out: Record<string, unknown> = {};
  for (const [name, h] of Object.entries(handlers as Record<string, unknown>)) {
    if (typeof h === 'function')
      out[name] = async (...args: unknown[]) => {
        await know();
        return (h as (...a: unknown[]) => unknown)(...args);
      };
    else if (h && typeof h === 'object' && typeof (h as { run?: unknown }).run === 'function') {
      const run = (h as { run: (...a: unknown[]) => unknown }).run;
      out[name] = { ...h, run: async (...args: unknown[]) => (await know(), run(...args)) };
    } else out[name] = h;
  }
  return out as H;
}

function guardWrites<H extends object>(handlers: H): H {
  const all = handlers as unknown as Record<string, AnyHandler>;
  const out: Record<string, AnyHandler> = { ...all };
  for (const [name, what] of Object.entries(WRITE_RPCS)) {
    const h = all[name];
    if (!h) continue;
    out[name] = (input, ctx) => {
      refusePluginCaller(ctx, what);
      return h(input, ctx);
    };
  }
  return out as H;
}

export function createPlugin(options: PluginOptions = {}) {
  return async function plugin(bb: RoomPluginApi): Promise<void> {
    const clock = options.clock ?? systemClock;
    const db = bb.storage.database();
    bb.storage.migrate(db, migrationsFor(db));
    seedPolicies(db, clock.now(), options.seedPolicies);
    options.seed?.(db);
    const port = boundPort(options.port ? options.port(bb) : sdkPort(bb, clock, options.hostRoom));
    async function descendants(threadId: string) {
      const r = await bb.sdk.threads.experimental_listDescendants({ threadIds: [threadId], includeArchived: true, includeHidden: true });
      const family = r.threads.find(t => t.threadId === threadId);
      if (!family) throw new Error('Thread no longer exists.');
      return family.descendantIds;
    }
    async function checkChildren(threadId: string, expected: string[]) {
      const current = await descendants(threadId);
      const shown = new Set(expected);
      if (current.length !== shown.size || current.some(id => !shown.has(id))) throw new Error('The thread family changed. Review the action again.');
    }
    const core = new GovernorCore(db, port, clock, (level, m) => bb.log[level](m));
    const changed = () => {
      try {
        bb.realtime.publish(CHANGED_CHANNEL, null);
      } catch {
        // no clients connected
      }
    };
    core.onEvent = (e) => {
      try {
        bb.realtime.publish(EVENT_CHANNEL, { id: e.id, kind: e.kind });
      } catch {
        // no clients connected
      }
    };
    const complete = options.complete !== undefined ? options.complete : hostComplete(bb);
    /** Apply a change from the page now, and record it so History can undo it. */
    const fromPage = async (title: string, ops: ChangeOp[]) => {
      const c = await applyNew(core, { title, ops, who: 'you', source: 'page' });
      await core.recheck();
      changed();
      return c;
    };
    // Machines' catalogs, read at most once a minute and once at a time: pages reload on every change.
    let machinesRead: { at: number; value: Promise<{ readAt: number; machines: MachineCatalog[] }> } | null = null;
    const readMachines = (refresh: boolean) => {
      const now = clock.now();
      if (!refresh && machinesRead && now - machinesRead.at < 60_000) return machinesRead.value;
      const value = machineCatalogs(bb).then((machines) => {
        core.machines = machines.map((m) => ({ id: m.id, name: m.name, online: m.online }));
        core.machinesReadAt = clock.now();
        return { readAt: clock.now(), machines };
      });
      machinesRead = { at: now, value };
      value.catch(() => {
        if (machinesRead?.value === value) machinesRead = null;
      });
      return value;
    };
    /** Every thread Cloudroom lists (pages of 200, up to 2000), by id: a row that moved up mid-read appears once. */
    const readThreads = async (archived: boolean, cap = 2000) => {
      const PAGE = 200;
      const byId = new Map<string, ListedThread>();
      let full = true;
      for (let offset = 0; offset < cap && full; offset += PAGE) {
        const page = (await bb.sdk.threads.list({ archived, sort: 'updated', limit: PAGE, offset } as Parameters<typeof bb.sdk.threads.list>[0])) as unknown as ListedThread[];
        for (const t of page) if (!byId.has(t.id)) byId.set(t.id, t);
        full = page.length === PAGE;
      }
      for (const t of byId.values()) if (t.title ?? t.titleFallback) core.listedTitles.set(t.id, (t.title ?? t.titleFallback)!);
      return [...byId.values()];
    };

    const seenOf = (t: ListedThread): SeenThread => ({ id: t.id, title: t.title ?? t.titleFallback ?? null, status: t.status, providerId: t.providerId, model: t.model ?? null, parentThreadId: t.parentThreadId ?? null });
    /** What a change saved for each thread it set the priority or preset of, read back from the record. */
    const readback = (change: { ops: unknown[] } | null) => {
      if (!change) return [];
      const ids = [...new Set((change.ops as { kind: string; threadId?: string }[]).filter((o) => (o.kind === 'threadPriority' || o.kind === 'threadPreset') && o.threadId).map((o) => o.threadId!))];
      return ids.map((id) => {
        const c = db.prepare(`SELECT title, priority, preset FROM thread_class WHERE thread_id = ?`).get(id) as { title: string | null; priority: number; preset: string | null } | undefined;
        return { threadId: id, title: c?.title ?? core.listedTitles.get(id) ?? 'A thread', priority: c ? PRIORITY_NAMES[c.priority as Priority] : null, preset: c?.preset ? (getPreset(db, c.preset)?.name ?? c.preset) : null };
      });
    };
    const threadTitle = (id: string) => (db.prepare(`SELECT title FROM thread_class WHERE thread_id = ?`).get(id) as { title: string | null } | undefined)?.title ?? 'A thread';
    const changeResult = async <T>(f: () => Promise<T> | T) => {
      try {
        const change = await f();
        await core.recheck();
        changed();
        return { ok: true, error: null, change };
      } catch (err) {
        if (err instanceof ChangeError) return { ok: false, error: err.message, change: null };
        throw err;
      }
    };

    // The checkpoint every message passes through. Fail open: a governor bug must never stall the fleet.
    // Providers the host offers, for the "not governed" list. Cached; refreshed every 10 minutes.
    let providersCache: { at: number; ids: string[] } | null = null;
    const hostProviders = async (): Promise<string[]> => {
      if (providersCache && clock.now() - providersCache.at < 600_000) return providersCache.ids;
      try {
        const ids = await port.providers();
        providersCache = { at: clock.now(), ids };
        return ids;
      } catch {
        return providersCache?.ids ?? [];
      }
    };

    // Answers inside Cloudroom's 10 s limit: a decision still running is deferred with a jittered sendAt, never failed.
    const gate = new DispatchGate({ now: () => clock.now(), deadlineMs: options.dispatchDeadlineMs, rand: options.rand, onLateEnded: (id, e) => core.threadEnded(id, 'ended while its dispatch was being decided', e), log: (level, text) => (level === 'warn' ? bb.log.warn(text) : bb.log.info(text)) });
    bb.experimental_hooks.on('message.dispatch', async (ctx): Promise<MessageDispatchHookDecision> => {
      try {
        const decision = await gate.answer(ctx.thread.id, async () => {
        let metadata: Record<string, unknown> | null = null;
        let originMetadata: DispatchInput['originMetadata'] = null;
        // Metadata is read only for a thread never classified, so it can't change a class later.
        if (core.firstSeen(ctx.thread.id) && ctx.attempt !== 'join-turn') {
          try {
            metadata = (await withTimeout(() => bb.sdk.threads.getPluginMetadata({ threadId: ctx.thread.id }) as Promise<unknown>, 4_000, 'thread metadata')) as Record<string, unknown>;
          } catch {
            metadata = null;
          }
          // The origin stamped on the thread, not the message's. Whoever starts a thread can claim
          // an origin, so this is routing, not a security boundary (and never priority 0).
          const origin = ctx.thread.originPluginId ?? null;
          if (origin && getSettings(db).tier_metadata_plugins.includes(origin)) {
            try {
              const data = (await withTimeout(() => bb.sdk.threads.getPluginMetadata({ threadId: ctx.thread.id, pluginId: origin }) as Promise<unknown>, 4_000, 'thread metadata')) as unknown;
              if (data && typeof data === 'object' && !Array.isArray(data)) originMetadata = { pluginId: origin, data: data as Record<string, unknown> };
            } catch {
              originMetadata = null;
            }
          }
        }
        await withTimeout(() => syncKeyFps(), 4_000, 'key fingerprints');
        const d = await core.decide(toDispatchInput(ctx, metadata, originMetadata));
        changed();
        return d;
      });
      // Cloudroom fails a message whose wait reason is over 200 characters: never send one.
        return decision.action === 'wait' ? { ...decision, reason: clipReason(decision.reason) } : decision;
      } catch (err) {
        // Fail open for ordinary work, so a governor bug never stalls the fleet. Not for work a route or a paid key
        // decides, any tier and any retry: if its eligibility cannot be checked, it waits and is asked again.
        let guarded = true;
        try {
          guarded = core.eligibilityGoverned(toDispatchInput(ctx, null, null));
        } catch {
          guarded = true;
        }
        if (guarded) {
          bb.log.error(`dispatch decision failed, holding a route- or key-governed message: ${msg(err)}`);
          return { action: 'wait', reason: clipReason(`${REASON_PREFIX}: its route or paid budget could not be checked, so it waits`), sendAt: clock.now() + 60_000 };
        }
        bb.log.error(`dispatch decision failed, letting the message through: ${msg(err)}`);
        return { action: 'proceed' };
      }
    });

    const ended = (why: string, gone = false, deleted = false) => async ({ thread }: { thread: { id: string } }) => {
      if (gone || deleted) gate.noteEnded(thread.id, { gone, deleted });
      try {
        await core.threadEnded(thread.id, why, { gone, deleted });
        changed();
      } catch (err) {
        bb.log.warn(`releasing ${thread.id} failed: ${msg(err)}`);
      }
    };
    const idle = ended('thread idle');
    bb.events.on('thread.idle', async (event) => {
      // A quota-only reply must neither count as a completion nor reopen the provider.
      if (event.thread.providerId !== 'acp-gh-copilot') return idle(event);
      const reply = await quotaReplyId(bb, event.thread.id)
        ?? (isQuotaReply(event.lastAssistantText) ? `${event.thread.id}:${event.thread.updatedAt}` : null);
      if (!reply) return idle(event);
      await ended('quota exceeded')(event);
      try {
        await core.quotaReply(event.thread.id, reply, event.thread.lastActivityAt ?? event.thread.updatedAt);
        changed();
      } catch (err) {
        bb.log.warn(`handling the quota reply on ${event.thread.id} failed: ${msg(err)}`);
      }
    });
    const failed = ended('thread failed');
    // A first thread.start can fail before Cloudroom has a turn to emit turn.failed for.
    bb.events.on('thread.failed', async event => {
      await failed(event);
      if (!event.error || !MISSING_ACP.test(event.error)) return;
      const threadId = event.thread.id;
      const failedAt = event.thread.lastActivityAt ?? event.thread.updatedAt;
      try {
        // Never retry a request from a previous, completed turn when the launch left no request.
        const [last] = await bb.sdk.threads.events.list({
          threadId, types: ['client/turn/requested', 'turn/completed', 'system/thread/interrupted'],
          order: 'desc', limit: '1', signal: AbortSignal.timeout(4000),
        });
        const request = last?.data as { requestId?: string; retryAttempt?: number; reason?: string; target?: { kind?: string } } | undefined;
        if (last?.type === 'system/thread/interrupted' && request?.reason === 'manual-stop') return;
        const requestId = last?.type === 'client/turn/requested' && request?.target?.kind === 'thread-start' ? request.requestId : null;
        await core.turnFailed({
          threadId, failedAt, requestId: requestId ?? `launch:${threadId}:${failedAt}`, noRequest: !requestId, text: event.error,
          threadStarted: await hasStarted(bb, threadId).catch(() => false), inputAccepted: false, attemptNumber: request?.retryAttempt ?? 1,
          category: null, httpStatus: null, interruptionReason: null, turnStartedBeforeBoot: false,
        });
      } catch (err) {
        bb.log.warn(`checking the failed launch of ${threadId} failed: ${msg(err)}`);
      }
    });
    bb.events.on('thread.archived', ended('thread archived', true));
    bb.events.on('thread.deleted', ended('thread deleted', true, true));
    bb.events.on('message.cancelled', ({ entry }) => {
      const w = entry.waitingOn as { kind?: string; pluginId?: string } | null;
      if (w?.kind === 'plugin' && w.pluginId === bb.pluginId) {
        core.messageCancelled(entry.threadId);
        changed();
      }
    });
    bb.events.on('turn.failed', async (event) => {
      const windows = (event.rateLimits?.windows ?? []).map((w) => ({ status: (w.status as string | undefined) ?? null, resetsAtMs: w.resetsAtMs ?? null }));
      try {
        const failure = { ...failedTurn(event), ...await failureDetails(bb, event.threadId) };
        if (!failure.inputAccepted && MISSING_ACP.test(failure.text ?? '')) {
          failure.threadStarted = await hasStarted(bb, event.threadId).catch(() => false);
        }
        await core.turnFailed(failure, windows);
      } catch (err) {
        bb.log.warn(`handling the failed turn on ${event.threadId} failed: ${msg(err)}`);
      }
      changed();
    });

    // Paid keys: each key's secret sits in one of this plugin's own secret settings (only this server code can read it).
    let secretSettings: { get(): Promise<Record<string, unknown>> } | null = null;
    if (!options.keySecret) {
      try {
        secretSettings = bb.settings.define(
          Object.fromEntries(
            KEY_SECRET_SLOTS.map((slot, n) => [slot, { type: 'string', label: `Paid key secret ${n + 1} (the inference key itself)`, secret: true, description: 'Paste the exact API key your harness uses for inference. The provider reports usage for each key separately, so a different key would report different spend. Optimus only reads the key\'s own usage with it, never to run models. Name this slot on the key in Settings.' }]),
          ) as Record<string, { type: 'string'; label: string; secret: true; description: string }>,
        ) as unknown as { get(): Promise<Record<string, unknown>> };
      } catch (err) {
        bb.log.warn(`paid-key secret settings are unavailable: ${msg(err)}`);
      }
    }
    const keySecret = options.keySecret ?? (async (slot: string) => {
      const v = (await secretSettings?.get())?.[slot];
      return typeof v === 'string' && v ? v : undefined;
    });
    const keyFetch: FetchLike = options.keyFetch ?? ((url, init) => fetch(url, init) as unknown as ReturnType<FetchLike>);
    /** Reads one key's spend: from its provider (with the secret held only here), or from Optimus's own estimate. */
    const refreshKey = async (id: string): Promise<KeyReading | null> => {
      const key = getKey(db, id);
      if (!key || !key.enabled) return null;
      await syncKeyFps();
      const now = clock.now();
      let reading: KeyReading | null = null;
      if (key.reader === 'estimate') reading = estimateReading(db, id, now);
      else if (key.reader === 'openrouter') {
        const secret = key.secret_slot ? await keySecret(key.secret_slot).catch(() => undefined) : undefined;
        reading = secret
          ? { ...(await readOpenRouterKey(keyFetch, secret, id, now, AbortSignal.timeout(5000))), secret_fp: fingerprint(secret) }
          : { ...estimateReading(db, id, now), origin: 'provider', usage_daily: null, usage_weekly: null, usage_monthly: null, error: key.secret_slot ? `no secret is set in Optimus's ${key.secret_slot} setting` : 'no secret slot is named for this key' };
      }
      if (reading) saveReading(db, reading);
      return reading;
    };
    /** What each secret slot holds right now, as one-way fingerprints, so a changed or shared secret is noticed before any reading is trusted. */
    const syncKeyFps = async () => {
      const fps = new Map<string, string | null>();
      if (listKeys(db).some((k) => k.reader === 'openrouter')) {
        for (const slot of KEY_SECRET_SLOTS) {
          const secret = await keySecret(slot).catch(() => undefined);
          fps.set(slot, secret ? fingerprint(secret) : null);
        }
      }
      core.setKeyFingerprints(fps);
    };
    let keysPolledAt = 0;
    const pollKeys = async () => {
      const now = clock.now();
      const st = getSettings(db);
      // Readings must be taken more often than they go stale, whatever the two settings say.
      const every = Math.min(st.quota_poll_ms, Math.max(10_000, Math.floor(st.quota_stale_ms / 2)));
      if (now - keysPolledAt < every) return;
      keysPolledAt = now;
      await syncKeyFps();
      for (const k of listKeys(db)) await refreshKey(k.id).catch((err) => bb.log.warn(`reading paid key ${k.id} failed: ${msg(err)}`));
    };

    bb.background.service('control-loop', {
      async start(signal) {
        // Proposals from before Optimus decided changes itself are settled once, at the start.
        try {
          if (await settlePending(core)) changed();
        } catch (err) {
          bb.log.warn(`settling waiting changes failed: ${msg(err)}`);
        }
        // Every message still waiting on Optimus is asked again once at start. Cloudroom never re-asks a row it already marked failed (those need their sender to queue them again).
        await core.recheck();
        while (!signal.aborted) {
          try {
            await knowMachines(bb, core, 5 * 60_000);
            await core.tick();
            await pollKeys();
            changed();
          } catch (err) {
            bb.log.warn(`control loop pass failed: ${msg(err)}`);
          }
          await sleep(getSettings(db).tick_interval_ms, signal);
        }
      },
    });

    const handlers: ExperimentalPluginRpcHandlersWithContext<typeof rpcContract> = {
      status: async () => snapshot(core, { hostProviders: await hostProviders() }),
      'policies.list': () => ({ policies: listPolicies(db) }),
      'policies.upsert': async (input) => {
        try {
          const existed = !!getPolicy(db, input.id);
          await fromPage(`${existed ? 'Changed' : 'Added'} lane ${input.display_name ?? getPolicy(db, input.id)?.display_name ?? input.id}`, [{ kind: 'policy', input }]);
          const policy = getPolicy(db, input.id)!;
          core.event('policy_updated', { policy_id: policy.id, detail: JSON.stringify(input).slice(0, 1000) });
          return { ok: true, error: null, policy };
        } catch (err) {
          if (err instanceof PolicyError || err instanceof ChangeError) return { ok: false, error: err.message, policy: null };
          throw err;
        }
      },
      'policies.delete': async ({ id }) => {
        try {
          if (!getPolicy(db, id)) throw new PolicyError(`no policy named ${id}`);
          await fromPage(`Deleted lane ${getPolicy(db, id)?.display_name ?? id}`, [{ kind: 'policyDelete', id }]);
          core.event('policy_deleted', { policy_id: id });
          return { ok: true, error: null };
        } catch (err) {
          if (err instanceof PolicyError || err instanceof ChangeError) return { ok: false, error: err.message };
          throw err;
        }
      },
      'settings.get': () => ({ settings: getSettings(db), defaults: DEFAULT_SETTINGS }),
      'settings.accountPace': async ({ account, value }) => {
        try {
          await fromPage(`Changed pace for ${account}`, [{ kind: 'accountPace', account, value }]);
          return { ok: true, error: null };
        } catch (err) {
          if (err instanceof SettingsError || err instanceof ChangeError) return { ok: false, error: err.message };
          throw err;
        }
      },
      'settings.update': async (patch) => {
        try {
          if (!Object.keys(patch).length) return { ok: true, error: null, settings: getSettings(db) };
          const lines = describe(core, [{ kind: 'settings', patch }]);
          await fromPage(lines.length === 1 ? `${lines[0]!.label}: ${lines[0]!.after}` : `Changed ${lines.length} settings`, [{ kind: 'settings', patch }]);
          core.event('settings_updated', { detail: JSON.stringify(patch).slice(0, 1000) });
          return { ok: true, error: null, settings: getSettings(db) };
        } catch (err) {
          if (err instanceof SettingsError || err instanceof ChangeError) return { ok: false, error: err.message, settings: getSettings(db) };
          throw err;
        }
      },
      'resets.add': async ({ account, expiresAt, note }) => {
        const now = core.clock.now();
        if (!(expiresAt > now)) return { ok: false, error: 'That time has passed: give when the reset expires.' };
        const list = getSettings(db).usage_resets;
        const id = `r${now.toString(36)}`;
        try {
          await fromPage(`Usage reset for ${account} until ${new Date(expiresAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`, [
            { kind: 'settings', patch: { usage_resets: [...list, { id, account, expiresAt, note: note?.trim() || null, usedAt: null }] } },
          ]);
          return { ok: true, error: null };
        } catch (err) {
          if (err instanceof SettingsError || err instanceof ChangeError) return { ok: false, error: err.message };
          throw err;
        }
      },
      'resets.used': async ({ id }) => {
        const list = getSettings(db).usage_resets;
        const r = list.find((x) => x.id === id);
        if (!r) return { ok: false, error: 'no such reset' };
        await fromPage(`Usage reset for ${r.account} used`, [{ kind: 'settings', patch: { usage_resets: list.map((x) => (x.id === id ? { ...x, usedAt: core.clock.now() } : x)) } }]);
        return { ok: true, error: null };
      },
      'resets.remove': async ({ id }) => {
        const list = getSettings(db).usage_resets;
        const r = list.find((x) => x.id === id);
        if (!r) return { ok: false, error: 'no such reset' };
        await fromPage(`Usage reset for ${r.account} removed`, [{ kind: 'settings', patch: { usage_resets: list.filter((x) => x.id !== id) } }]);
        return { ok: true, error: null };
      },
      'threads.setPriority': async ({ threadId, priority, role, reason }) => {
        if (role !== undefined || !core.threadLane(threadId)) {
          // A role, or a thread the governor hasn't seen start: set directly (nothing to undo to).
          core.setThreadPriority(threadId, priority as Priority, role as Role | undefined, reason ?? null);
          await core.recheck();
          changed();
          return { ok: true, error: null };
        }
        const r = await changeResult(() =>
          fromPage(`${threadTitle(threadId)}: priority ${PRIORITY_NAMES[priority as Priority]}`, [{ kind: 'threadPriority', threadId, priority: priority as Priority, reason: reason ?? null }]),
        );
        return { ok: r.ok, error: r.error };
      },
      recheck: async () => {
        await core.recheck();
        return { ok: true, error: null };
      },
      pools: () => ({ pools: pools(core) }),
      'threads.setPreset': async ({ threadId, preset }) => {
        if (preset !== null && !getPreset(db, preset)) return { ok: false, error: `no preset named ${preset}` };
        if (!core.threadLane(threadId) && !db.prepare(`SELECT 1 FROM thread_class WHERE thread_id = ?`).get(threadId)) {
          core.setThreadPreset(threadId, preset, 'from the page');
          await core.recheck();
          changed();
          return { ok: true, error: null };
        }
        const r = await changeResult(() => fromPage(`${threadTitle(threadId)}: preset ${preset ? (getPreset(db, preset)?.name ?? preset) : 'none'}`, [{ kind: 'threadPreset', threadId, preset }]));
        return { ok: r.ok, error: r.error };
      },
      'presets.list': (request) => ({
        presets: listPresets(db).map((p) => {
          const modesOf = (provider: string) => core.providerInfoList?.find((i) => i.id === provider)?.modes ?? null;
          // room: for a person's message (P1); room_agent: for an agent's work (P2), which daily caps and pace
          // lines hold first. Jarvis starts cards (P2) and read room alone, so it moved held cards onto a lane
          // over its daily cap (rupa, Dec 24: Gemini at 18 of 14 points).
          const lanes_detail = core.presetCandidates(p).map((c) => {
            const modes = modesOf(c.lane.provider);
            // Modes Cloudroom hasn't reported are not guessed: a caller is told, not given a mode that may be refused.
            const choice = request ? (modes?.length ? chooseMode(modes, request) : { mode: null, why: 'its harness’s permission modes have not been read yet' }) : null;
            const room_agent = c.usable && laneOpen(core, c.lane, '', 2, null).ok;
            // start: the mode to enqueue this lane with, or null with the reason it can't start now.
            const start = choice ? { mode: choice.mode, ok: room_agent && choice.mode !== null, why: choice.mode === null ? choice.why : room_agent ? null : c.usable ? 'has no room for an agent’s work now' : c.why } : undefined;
            return { ...c, kind: core.laneKind(c.lane), room: c.usable && laneOpen(core, c.lane, '', 1, null).ok, room_agent, modes, ...(start ? { start } : {}) };
          });
          const pick = request ? pickPresetLane(lanes_detail.filter((l) => l.start?.ok)) : undefined;
          const thread_count = presetThreads(db, p.id).length;
          const referenced_by = listPresets(db).filter((other) => other.step_down === p.id).map((other) => other.name);
          const protected_preset = ['super-smart', 'smart', 'average', 'lightweight', 'scientist', 'engineer', 'builder', 'worker', 'leader', 'director'].includes(p.id);
          return { ...p, revision: JSON.stringify(p), route_names: listRoutes(db).filter((r) => r.preset === p.id).map((r) => r.label), thread_count, referenced_by, protected_preset, lanes_detail, ...(request ? { pick: pick ? { lane: pick.lane, mode: pick.start!.mode } : null, wait: pick ? null : lanes_detail.length ? `No lane can start now: ${lanes_detail.map((l) => `${l.lane.provider}${l.lane.model ? `:${l.lane.model}` : ''} ${l.start?.why ?? ''}`.trim()).join('; ')}` : 'the preset has no lanes' } : {}) };
        }),
      }),
      'models.list': () => ({
        models: (
          db.prepare(`SELECT provider, model, in_catalog, vision, context_window, tags, display_name, is_default FROM model_caps ORDER BY provider, model`).all() as { provider: string; model: string; context_window: number | null }[]
        ).map((m) => ({ ...m, source: sourceOf(m.provider, m.model), context_window: m.context_window ?? knownContext(m.model) })),
        ready: [...(core.readyProviderList() ?? [])],
        providers: core.providerInfoList ?? [],
      }),
      'keys.list': async () => {
        await syncKeyFps();
        const now = clock.now();
        const stale = getSettings(db).quota_stale_ms;
        return {
          now,
          staleMs: stale,
          keys: listKeys(db).map((key) => ({ key, reading: ((r) => (r ? JSON.parse(JSON.stringify({ ...r, secret_fp: undefined })) : null))(getReading(db, key.id)), status: keyStatus(key, core.readingOf(key, now), now, { inflight: core.keyInflight(key), staleMs: stale }) })),
        };
      },
      'routes.list': () => ({ routes: listRoutes(db) }),
      'keys.refresh': async ({ id }) => {
        if (!getKey(db, id)) return { ok: false, error: 'no such key' };
        const r = await refreshKey(id);
        changed();
        return { ok: true, error: r?.error ?? null };
      },
      'sources.list': () => ({
        sources: listSources(db).map((u) => ({ ...u, label: sourceLabel(u.source.id) })),
        kinds: SOURCE_KINDS,
      }),
      'models.tag': async ({ provider, model, tags }) => {
        tagModel(db, provider, model, tags);
        core.event('preset_updated', { detail: `tagged ${provider}:${model} ${tags.join(', ') || 'with no tags'}` });
        await core.recheck();
        changed();
        return { ok: true, error: null };
      },
      'auto.view': () => core.autoView(),
      'catalog.grades': (f) => gradeCatalog(db, f as GradeFilter),
      'grades.set': async ({ provider, model, grade }) => {
        try {
          await fromPage(`Set the grade of ${model}`, [{ kind: 'modelGrade', provider, model, grade }]);
          return { ok: true, error: null };
        } catch (err) {
          if (err instanceof ChangeError) return { ok: false, error: err.message };
          throw err;
        }
      },
      'outcomes.record': async ({ threadId, kind }) => {
        try {
          const r = await core.recordOutcomeSignal(threadId, kind, 'operator');
          changed();
          return r.result === 'recorded' ? { ok: true, error: null } : { ok: false, error: 'That result is already recorded for this thread\'s latest turn.' };
        } catch (err) {
          return { ok: false, error: msg(err) };
        }
      },
      'presets.upsert': async ({ expected, ...input }) => {
        try {
          const existed = getPreset(db, input.id);
          if (expected === null && (existed || listPresets(db).some((p) => p.name.toLowerCase() === (input.name ?? input.id).trim().toLowerCase()))) throw new PresetError('A preset with this name already exists.');
          if (typeof expected === 'string' && (!existed || JSON.stringify(existed) !== expected)) throw new PresetError('This preset changed or was deleted. Close it and open it again before saving.');
          // Restore only the seed list. Current overrides/exclusions, and explicit
          // caller-supplied seeds, remain authoritative. No extra storage is needed.
          if (existed?.mode === 'manual' && input.mode === 'auto' && input.lanes === undefined) {
            const history = db.prepare('SELECT undo_ops FROM changes WHERE undo_ops IS NOT NULL AND status = ? ORDER BY id DESC').all('applied') as { undo_ops: string }[];
            for (const row of history) {
              const previous = (JSON.parse(row.undo_ops) as ChangeOp[]).find((op) => op.kind === 'preset' && op.input.id === input.id && op.input.mode === 'auto');
              if (previous?.kind !== 'preset') continue;
              input.lanes = previous.input.lanes;
              break;
            }
          }
          await fromPage(`${existed ? 'Changed' : 'Added'} preset ${input.name ?? existed?.name ?? input.id}`, [{ kind: 'preset', input }]);
          core.event('preset_updated', { detail: JSON.stringify(input).slice(0, 1000) });
          return { ok: true, error: null, preset: getPreset(db, input.id)! };
        } catch (err) {
          if (err instanceof PresetError || err instanceof ChangeError) return { ok: false, error: err.message, preset: null };
          throw err;
        }
      },
      'presets.delete': async ({ id, replacement, expectedThreads, expectedDefault }) => {
        try {
          const p = getPreset(db, id);
          if (!p) throw new PresetError(`no preset named ${id}`);
          if (['super-smart', 'smart', 'average', 'lightweight', 'scientist', 'engineer', 'builder', 'worker', 'leader', 'director'].includes(id)) throw new PresetError("Jarvis uses this preset, so it can't be deleted.");
          const threads = presetThreads(db, id);
          const isDefault = getSettings(db).default_preset === id;
          if ((expectedThreads !== undefined && expectedThreads !== threads.length) || (expectedDefault !== undefined && expectedDefault !== isDefault)) throw new PresetError('What uses this preset changed. Close this warning and try again.');
          const dependents = listPresets(db).filter((other) => other.step_down === id);
          if ((threads.length || isDefault || dependents.length) && (!replacement || replacement === id || !getPreset(db, replacement))) throw new PresetError('Choose another preset for the work that uses it.');
          const ids = (table: 'thread_class' | 'thread_seen') => (db.prepare(`SELECT thread_id FROM ${table} WHERE preset = ?`).all(id) as { thread_id: string }[]).map((r) => r.thread_id);
          const ops: ChangeOp[] = [
            ...(replacement ? [{ kind: 'presetTransfer' as const, from: id, to: replacement, active: ids('thread_class'), seen: ids('thread_seen'), fallbacks: dependents.map((p) => p.id), isDefault }] : []),
            { kind: 'presetDelete', id },
          ];
          await fromPage(`Deleted preset ${p.name}`, ops);
          core.event('preset_updated', { detail: `deleted ${id}` });
          return { ok: true, error: null };
        } catch (err) {
          if (err instanceof PresetError || err instanceof ChangeError) return { ok: false, error: err.message };
          throw err;
        }
      },
      'threads.explain': ({ threadId }) => explainThread(core, threadId),
      'threads.descendants': ({ threadId }) => descendants(threadId),
      'threads.archive': async ({ threadId, descendantIds }) => {
        await checkChildren(threadId, descendantIds);
        return bb.sdk.threads.archive({ threadId });
      },
      'threads.delete': async ({ threadId, descendantIds }) => {
        await checkChildren(threadId, descendantIds);
        return bb.sdk.threads.delete({ threadId, childThreadsConfirmed: descendantIds.length > 0 });
      },
      'threads.all': async () => {
        // Cloudroom pages its list (limit and offset): read pages until one comes back short, up to a cap.
        const PAGE = 200;
        const CAP = 2000;
        // By id: when a thread becomes the newest mid-read, offsets shift and a row can repeat.
        const byId = new Map<string, ListedThread>();
        const read = (limit: number, offset: number) => bb.sdk.threads.list({ archived: false, sort: 'updated', limit, offset } as Parameters<typeof bb.sdk.threads.list>[0]) as unknown as Promise<ListedThread[]>;
        let full = true;
        for (let offset = 0; offset < CAP && full; offset += PAGE) {
          const page = await read(PAGE, offset);
          for (const t of page) if (!byId.has(t.id)) byId.set(t.id, t);
          full = page.length === PAGE;
        }
        // Only a full read to the cap can leave threads unread: one more row says whether it did.
        const more = full && (await read(1, CAP)).length > 0;
        const listed = [...byId.values()];
        const classOf = db.prepare(`SELECT title, provider, model, priority, preset, host_id FROM thread_class WHERE thread_id = ?`);
        const held = new Map<string, { governed: 'running' | 'waiting' | 'stopping'; since: number }>();
        const turnOf = new Map<string, { provider: string | null; model: string | null }>();
        for (const l of db.prepare(`SELECT thread_id, status, acquired_at, turn_provider, turn_model FROM leases`).all() as { thread_id: string; status: string; acquired_at: number; turn_provider: string | null; turn_model: string | null }[]) {
          held.set(l.thread_id, { governed: l.status === 'preempting' ? 'stopping' : 'running', since: l.acquired_at });
          if (l.turn_provider) turnOf.set(l.thread_id, { provider: l.turn_provider, model: l.turn_model });
        }
        const waitReason = new Map<string, string | null>();
        const kinds = waitInfo(db, core.settings().waiter_stale_ms, core.clock.now());
        for (const w of db.prepare(`SELECT thread_id, first_seen_at, reason, stuck FROM waiters`).all() as { thread_id: string; first_seen_at: number; reason: string | null; stuck: number }[]) {
          if (!held.has(w.thread_id)) held.set(w.thread_id, { governed: 'waiting', since: w.first_seen_at });
          waitReason.set(w.thread_id, w.reason);
        }
        // What Optimus did about each thread's latest failed turn (a stall's record is not one).
        const failures = new Map<string, string>();
        for (const a of db.prepare(`SELECT thread_id, detail FROM recovery_attempts WHERE request_id NOT LIKE 'stall:%' ORDER BY at, rowid`).all() as { thread_id: string; detail: string | null }[])
          if (a.detail) failures.set(a.thread_id, a.detail);
        type C = { title: string | null; provider: string | null; model: string | null; priority: number; preset: string | null; host_id: string | null };
        const row = (id: string, t: Partial<ListedThread> | null) => {
          core.listedThreads.add(id);
          if (t?.title ?? t?.titleFallback) core.listedTitles.set(id, (t.title ?? t.titleFallback)!);
          const c = classOf.get(id) as C | undefined;
          const h = held.get(id);
          return {
            id,
            title: t?.title ?? t?.titleFallback ?? c?.title ?? null,
            status: t?.status ?? (h ? 'active' : 'idle'),
            provider: t?.providerId ?? c?.provider ?? null,
            model: t?.model ?? c?.model ?? null,
            updatedAt: t?.lastActivityAt ?? t?.updatedAt ?? h?.since ?? null,
            child: !!t?.parentThreadId,
            parentThreadId: t?.parentThreadId ?? null,
            priority: c?.priority ?? null,
            preset: c?.preset ?? null,
            governed: h?.governed ?? null,
            since: h?.since ?? null,
            hostId: t?.environmentHostId ?? c?.host_id ?? null,
            // Cloudroom waits on the person (a question or a permission to grant).
            needsYou: (t as { hasPendingInteraction?: boolean } | null)?.hasPendingInteraction === true,
            reason: h?.governed === 'waiting' ? (waitReason.get(id) ?? null) : null,
            stuck: h?.governed === 'waiting' && kinds.get(id)?.kind === 'stuck',
            // The lane this turn was requested on, which the thread's own setting (provider, model) may differ from.
            turnProvider: turnOf.get(id)?.provider ?? null,
            turnModel: turnOf.get(id)?.model ?? null,
            retry: h?.governed === 'waiting' && kinds.get(id)?.kind === 'retry',
            unverified: h?.governed === 'waiting' && kinds.get(id)?.kind === 'unverified',
            moving: h?.governed === 'waiting' && kinds.get(id)?.kind === 'moving',
            refusals: h?.governed === 'waiting' ? (kinds.get(id)?.refusals ?? 0) : 0,
            retryAt: h?.governed === 'waiting' ? (kinds.get(id)?.nextAt ?? null) : null,
            ahead: h?.governed === 'waiting' && kinds.get(id)?.kind === 'capacity' ? kinds.get(id)!.ahead : null,
            ignored: h?.governed === 'waiting' && kinds.get(id)?.kind === 'capacity' ? kinds.get(id)!.ignored : null,
            permissionMode: core.threadPermissionMode(id),
            failure: t?.status === 'error' ? (failures.get(id) ?? null) : null,
          };
        };
        const seen = new Set(listed.map((t) => t.id));
        // A thread Optimus holds that the list leaves out (hidden, or past its first page) still shows.
        // Lifecycle events may arrive after this read. A missing list entry alone also describes a
        // paginated or hidden live thread, so consult Cloudroom before showing it: all at once.
        const missing = [...held.keys()].filter((id) => !seen.has(id));
        const got = await Promise.all(
          missing.map(async (id) => {
            try {
              const thread = await bb.sdk.threads.get({ threadId: id });
              return !thread.archivedAt && !thread.deletedAt ? row(id, thread) : null;
            } catch (err) {
              if (!/\b404\b|not.?found/i.test(msg(err))) throw err;
              return null;
            }
          }),
        );
        const extra = got.filter((x): x is NonNullable<typeof x> => x !== null);
        return { threads: [...listed.map((t) => row(t.id, t)), ...extra], more, blocks: core.blockLines() };
      },
      'machines.catalog': ({ refresh }) => readMachines(refresh === true),
      'machines.names': () => ({ machines: core.machines }),
      'threads.machines': async ({ threadId, hostId: listedHost, provider, model }) => {
        const c = db.prepare(`SELECT provider, model, host_id FROM thread_class WHERE thread_id = ?`).get(threadId) as { provider: string | null; model: string | null; host_id: string | null } | undefined;
        // Its model: Optimus's record, else the one the thread list gave the page, else Cloudroom's thread.
        let lane = c?.provider ? { provider: c.provider, model: c.model } : provider ? { provider, model: model ?? null } : null;
        // Its machine: Optimus's record, else the one the thread list gave the page, else Cloudroom's thread.
        let hostId = c?.host_id ?? listedHost ?? null;
        if (!lane || !hostId) {
          const t = (await Promise.resolve()
            .then(() => bb.sdk.threads.get({ threadId }))
            .catch(() => null)) as { providerId?: string | null; model?: string | null; environmentHostId?: string | null } | null;
          if (!lane && t?.providerId) lane = { provider: t.providerId, model: t.model ?? null };
          hostId ??= t?.environmentHostId ?? null;
        }
        const read = await readMachines(false);
        if (!lane) return { lane: null, mode: null, machines: [] };
        const mode = core.threadPermissionMode(threadId);
        return { lane, mode, machines: threadFits(read.machines, lane, mode, hostId) };
      },
      'machines.findCapacity': async ({ hostId, mode, needs }) => {
        const m = (await readMachines(false)).machines.find((x) => x.id === hostId);
        if (!m) return { machine: null, harnesses: [] };
        return { machine: { id: m.id, name: m.name, online: m.online }, harnesses: findCapacity(core, m, mode, needs) };
      },
      'threads.modelChoices': ({ threadId }) => modelChoices(core, threadId),
      'threads.chooseModel': async ({ threadId, provider, model }) => {
        // Checked again now: the machine, its list, the room and the permission mode may have changed.
        const r = await modelChoices(core, threadId);
        if (r.error) return { ok: false, error: r.error, change: null };
        const pick = r.choices.find((c) => c.provider === provider && c.model === model);
        if (!pick) return { ok: false, error: `${model} is not on this thread’s machine now`, change: null };
        if (!pick.ok) return { ok: false, error: `Can't use ${model} now: ${pick.why}`, change: null };
        const title = (db.prepare(`SELECT title FROM thread_class WHERE thread_id = ?`).get(threadId) as { title: string | null } | undefined)?.title ?? threadId;
        return changeResult(() =>
          applyNew(core, { title: `${shortTitle(title) ?? threadId}: moved to ${provider} (${model}) by hand`, ops: [{ kind: 'threadMove', threadId, provider, model }], note: null, who: 'you', source: 'page' } satisfies NewChange),
        );
      },
      'presets.forThread': async ({ threadId }) => {
        const c = db.prepare(`SELECT provider, model, host_id FROM thread_class WHERE thread_id = ?`).get(threadId) as { provider: string | null; model: string | null; host_id: string | null } | undefined;
        const host = c?.host_id ?? null;
        const current = c?.provider ? { provider: c.provider, model: c.model } : null;
        const all = listPresets(db);
        const providers = [...new Set(all.flatMap((p) => presetLanes(p).map((l) => l.provider)))];
        // One read of the thread's own catalog for every preset; none read means the global lists.
        let catalog: Map<string, CatalogModel[]> | undefined;
        if (port.threadCatalog && providers.length) catalog = await port.threadCatalog(threadId, providers, host).catch(() => new Map<string, CatalogModel[]>());
        return {
          hostId: host,
          scoped: !!catalog,
          presets: all.map((p) => {
            // A list that couldn't be read is unknown, never absent: it is counted apart.
            const lanes = core.presetCandidates(p, host, catalog, current, core.threadPermissionMode(threadId)).filter((x) => !x.stepDown).map((x) => ({ lane: x.lane, usable: x.usable, why: x.why, unknown: !x.usable && /^Could not verify/.test(x.why ?? '') }));
            return { id: p.id, name: p.name, usable: lanes.filter((l) => l.usable).length, unknown: lanes.filter((l) => l.unknown).length, total: lanes.length, lanes };
          }),
        };
      },
      'threads.live': async ({ threadIds }) => {
        const live = await Promise.all(
          threadIds.map(async (threadId) => {
            try {
              const rows = await bb.sdk.threads.events.list({ threadId, types: ['item/started', 'item/completed', 'turn/completed', 'system/thread/interrupted', 'client/turn/requested'], order: 'desc', limit: '40' });
              return [threadId, liveFrom(rows as ItemEvent[])] as const;
            } catch {
              return [threadId, null] as const;
            }
          }),
        );
        return { live: Object.fromEntries(live) };
      },
      'changes.list': (q) => listChanges(core, { status: q.status as ChangeStatus[] | undefined, before: q.before, limit: q.limit }),
      'changes.preview': ({ ops }) => {
        try {
          const valid = validateOps(core, ops);
          return { ok: true, error: null, lines: describe(core, valid), forecast: forecast(core, valid) };
        } catch (err) {
          if (err instanceof ChangeError) return { ok: false, error: err.message, lines: [], forecast: null };
          throw err;
        }
      },
      'changes.apply': async (input) => {
        const r = await changeResult(() =>
          'id' in input ? applyProposed(core, input.id) : applyNew(core, { title: input.title, ops: input.ops as ChangeOp[], note: input.note ?? null, who: 'you', source: 'page' } satisfies NewChange),
        );
        // What was saved, read back: the page says it from the record, not from what was asked.
        return { ...r, readback: r.ok ? readback(r.change as { ops: unknown[] } | null) : [] };
      },
      'changes.discard': ({ id }) => changeResult(() => discard(core, id)),
      'changes.undo': ({ id }) => changeResult(() => undo(core, id)),
      'logs.query': (q) => ({ ...namedLogs(queryLogs(db, q), core.machines), groups: Object.entries(LOG_GROUPS).map(([id, g]) => ({ id, name: g.name })) }),
      ask: async ({ text, history, looking, machineId, selectedId, pickedId }) => {
        // An unknown machine, or a catalog that can't be read, just gives Ask no note.
        const m = machineId ? (await readMachines(false).catch(() => null))?.machines.find((x) => x.id === machineId) : undefined;
        // Every thread the person can see, idle ones too, so a name is found wherever it is; archived ones only to say so.
        const [visible, archived] = await Promise.all([readThreads(false).catch(() => [] as ListedThread[]), readThreads(true, 200).catch(() => [] as ListedThread[])]);
        for (const t of visible) core.listedThreads.add(t.id);
        const answer = await ask(core, complete, text, (history ?? []) as AskTurn[], { by: 'you' }, looking ?? null, m ? machineSummary(m) : null, {
          visible: visible.map(seenOf),
          archived: archived.map(seenOf),
          selected: selectedId ?? null,
          picked: pickedId ?? null,
        });
        if (answer.change) {
          if (answer.change.status === 'applied') await core.recheck();
          changed();
          // Applied at once: read back what was saved, as Apply did.
          if (answer.change.status === 'applied') return { ...answer, readback: readback(answer.change as { ops: unknown[] }) };
        }
        return answer;
      },
      simulate: (change) => simulate(core, change as Change),
    };
    bb.rpc.register(rpcContract, guardWrites(withMachineNames(() => knowMachines(bb, core), handlers)));

    bb.cli.register(buildCli(bb, core, clock, hostProviders, complete));
  };
}

export default createPlugin();

// ------------------------------------------------------------------ CLI

const POLICY_FLAGS = {
  'display-name': 'display_name',
  provider: 'provider',
  model: 'model_pattern',
  'max-concurrent': 'max_concurrent',
  'reserved-slots': 'reserved_slots',
  'window-seconds': 'window_seconds',
  'window-token-budget': 'window_token_budget',
  'reserved-budget-pct': 'reserved_budget_pct',
  'min-launch-interval-ms': 'min_launch_interval_ms',
  'p2-pause-pct': 'p2_pause_pct',
  'p3-pause-pct': 'p3_pause_pct',
  'hard-stop-pct': 'hard_stop_pct',
  'quota-provider': 'quota_provider',
  upstream: 'upstream',
  enabled: 'enabled',
} as const;

const policyOptions = Object.fromEntries(
  Object.entries(POLICY_FLAGS).map(([flag, field]) => [flag, { type: 'string' as const, description: `Set ${field}` }]),
) as Record<keyof typeof POLICY_FLAGS, { type: 'string'; description: string }>;

function fmtTokens(n: number): string {
  return n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
}

function json(v: unknown) {
  return { exitCode: 0, stdout: `${JSON.stringify(v, null, 2)}\n` };
}

/**
 * Changes that widen what a thread may do (P0, policies, settings) are refused from inside a thread,
 * so an agent cannot raise its own priority or loosen the limits. Cloudroom tells the plugin which
 * thread a command runs in; a call from a terminal or the app carries none. This is a guard against
 * agents doing it by accident or on a prompt, not a security boundary: an agent that can run any
 * shell command as the user can also call room-cli without its thread id.
 */
function operatorOnly(ctx: { threadId?: string }, what: string): void {
  if (ctx.threadId) {
    throw new PluginCliError(`${what} is not allowed from inside a thread; ask the user to do it from the Optimus page or a terminal`, {
      code: 'operator_only',
    });
  }
}

export function buildCli(bb: RoomPluginApi, core: GovernorCore, clock: Clock, hostProviders: () => Promise<string[]> = async () => [], complete: Complete | null = null) {
  const db = core.db;
  return defineCli({
    name: 'usage-governor',
    summary: 'Per-model thread caps, pacing, budgets and P0 reserve',
    description:
      'Every thread start passes through the governor automatically. Use these commands to see capacity, set a thread\'s tier, or start a thread at a chosen tier.',
    commands: withMachineNames(() => knowMachines(bb, core), {
      status: cliCommand({
        summary: 'Slots, waiting threads and budget use per model',
        options: { json: { type: 'boolean', description: 'Print JSON' } },
        async run({ options }) {
          const s = snapshot(core, { eventsLimit: 20, hostProviders: await hostProviders() });
          if (options.json) return json(s);
          const lines = [`running ${s.totals.running} · waiting ${s.totals.waiting} · last 24h: ${s.totals.admitted24h} started, ${s.totals.preempted24h} preempted, ${s.totals.rateLimited24h} rate limited`, ''];
          for (const p of s.policies) {
            const pol = p.policy;
            lines.push(
              `${pol.id} (${pol.provider} / ${pol.model_pattern})${pol.enabled ? '' : ' disabled'}${p.auto ? ' · added automatically' : ''}${!p.routable ? ' · account unknown: runs only when picked, never a fallback' : p.poolKind === 'local' ? ' · local' : ''}${p.source ? ` · source ${p.source.kind}${p.source.setBy ? ` (set by ${p.source.setBy})` : ''}` : ''}`,
              `  slots    ${p.active}/${pol.max_concurrent}  [P0 ${p.activeByPriority[0]} P1 ${p.activeByPriority[1]} P2 ${p.activeByPriority[2]} P3 ${p.activeByPriority[3]}]  ${pol.reserved_slots} kept for P0`,
              `  waiting  P0 ${p.waitingByPriority[0]}  P1 ${p.waitingByPriority[1]}  P2 ${p.waitingByPriority[2]}  P3 ${p.waitingByPriority[3]}`,
              p.budgetSource === 'account'
                ? `  budget   account usage${p.quota?.measured ? ` ${(p.utilization * 100).toFixed(1)}%` : ' not measured'} (${(p.quota?.windows ?? []).map((w) => windowWords(p.quota!, w, clock.now())).join(', ')})`
                : `  budget   ${fmtTokens(p.windowTokens)}/${fmtTokens(pol.window_token_budget)} tokens (${(p.utilization * 100).toFixed(1)}%) per ${pol.window_seconds}s${p.quota?.state === 'stale' ? ` · account: ${p.quota.windows.map((w) => windowWords(p.quota!, w, clock.now())).join(', ')}` : ''}${p.budgetNote ? ` · ${p.budgetNote}` : ''}`,
              ...(p.pace && p.quota?.measured
                ? [
                    `  pace     ${p.pace.label}: ${p.pace.used.toFixed(1)}% of ${p.pace.allowance.toFixed(1)}% allowed by now${p.pace.committed > 0 ? `, ${p.pace.committed.toFixed(1)} more forecast` : ''}${p.pace.intervalFactor > 1 ? ` · starts ${p.pace.intervalFactor.toFixed(1)}x slower` : ''}`,
                  ]
                : []),
              ...(p.today ? [`  today    ${p.today.pct.toFixed(1)} of ${p.today.cap} points of the ${p.quotaProvider} account`] : []),
              ...(pol.fallbacks ? [`  lanes    held work may move to: ${pol.fallbacks}`] : []),
              `  state    ${p.holdReason ?? 'admitting'}`,
            );
          }
          if (s.lanes.length) {
            lines.push('', 'moved to another model:');
            for (const l of s.lanes) lines.push(`  ${l.title ?? l.thread_id}: ${l.home} → ${l.current}${l.returnTicks ? ` (home has room, ${l.returnTicks} checks)` : ''}`);
          }
          if (s.ungoverned.length) {
            lines.push('', 'not governed (no policy covers every model; the governor adds one by itself unless auto_policies is off or you deleted it):');
            for (const u of s.ungoverned) lines.push(`  ${u.provider}${u.models.length ? ` · seen: ${u.models.join(', ')}` : ''}`);
          }
          lines.push('', 'The governor holds turn starts; a turn already running is not cut short except at a hard stop (P2/P3) or when it has stalled (restarted).');
          return { exitCode: 0, stdout: `${lines.join('\n')}\n` };
        },
      }),
      'policy list': cliCommand({
        summary: 'List model policies',
        options: { json: { type: 'boolean', description: 'Print JSON' } },
        run({ options }) {
          const ps = listPolicies(db);
          if (options.json) return json(ps);
          return {
            exitCode: 0,
            stdout: `${ps
              .map((p) => `${p.enabled ? ' ' : '-'} ${p.id.padEnd(16)} ${`${p.provider}/${p.model_pattern}`.padEnd(28)} max ${p.max_concurrent} (P0 ${p.reserved_slots})  budget ${fmtTokens(p.window_token_budget)}/${p.window_seconds}s  pacing ${p.min_launch_interval_ms}ms`)
              .join('\n')}\n`,
          };
        },
      }),
      'policy set': cliCommand({
        summary: 'Create or update a policy',
        positionals: [{ name: 'id', description: 'Policy id, e.g. local-qwen', required: true }] as const,
        options: policyOptions,
        run({ positionals, options }, ctx) {
          operatorOnly(ctx, 'Changing a policy');
          const input: Record<string, unknown> = { id: positionals.id };
          for (const [flag, field] of Object.entries(POLICY_FLAGS)) {
            const v = (options as Record<string, string | undefined>)[flag];
            if (v !== undefined) input[field] = v;
          }
          try {
            const p = upsertPolicy(db, coercePolicyInput(input), clock.now());
            core.event('policy_updated', { policy_id: p.id, detail: JSON.stringify(input).slice(0, 1000) });
            void core.recheck();
            return json(p);
          } catch (err) {
            if (err instanceof PolicyError) throw new PluginCliError(err.message, { code: 'invalid_policy' });
            throw err;
          }
        },
      }),
      'policy show': cliCommand({
        summary: 'Show one policy as JSON',
        positionals: [{ name: 'id', description: 'Policy id', required: true }] as const,
        run({ positionals }) {
          const p = getPolicy(db, positionals.id);
          if (!p) throw new PluginCliError(`no policy named ${positionals.id}`, { code: 'not_found' });
          return json(p);
        },
      }),
      'policy delete': cliCommand({
        summary: 'Delete a policy (refused while threads use it)',
        positionals: [{ name: 'id', description: 'Policy id', required: true }] as const,
        run({ positionals }, ctx) {
          operatorOnly(ctx, 'Deleting a policy');
          try {
            deletePolicy(db, positionals.id);
          } catch (err) {
            if (err instanceof PolicyError) throw new PluginCliError(err.message, { code: 'policy_busy' });
            throw err;
          }
          core.event('policy_deleted', { policy_id: positionals.id });
          return { exitCode: 0, stdout: `deleted ${positionals.id}\n` };
        },
      }),
      'settings get': cliCommand({
        summary: 'Show global settings as JSON',
        positionals: [{ name: 'key', description: 'One setting (optional)' }] as const,
        run({ positionals }) {
          const s = getSettings(db) as unknown as Record<string, unknown>;
          if (positionals.key === 'account_pace') return { exitCode: 0, stdout: `${accountPaceWords(s.account_pace as GovernorSettings['account_pace'])}\n` };
          return json(positionals.key ? s[positionals.key] : { ...s, account_pace_words: accountPaceWords(s.account_pace as GovernorSettings['account_pace']) });
        },
      }),
      'settings set': cliCommand({
        summary: `Change a global setting (${SETTING_KEYS.join(', ')})`,
        positionals: [
          { name: 'key', description: 'Setting name', required: true },
          { name: 'value', description: 'New value; lists are comma separated', required: true },
        ] as const,
        async run({ positionals }, ctx) {
          operatorOnly(ctx, 'Changing a setting');
          try {
            const patch = { [positionals.key]: parseSettingValue(positionals.key, positionals.value) };
            if (positionals.key === 'account_pace') {
              await applyNew(core, { title: 'Changed per-account pacing', ops: [{ kind: 'settings', patch }], who: 'you', source: 'cli' });
            } else updateSettings(db, patch);
            const s = getSettings(db);
            core.event('settings_updated', { detail: `${positionals.key}=${positionals.value}` });
            return json((s as unknown as Record<string, unknown>)[positionals.key]);
          } catch (err) {
            if (err instanceof SettingsError || err instanceof ChangeError) throw new PluginCliError(err.message, { code: 'invalid_setting' });
            throw err;
          }
        },
      }),
      pools: cliCommand({
        summary: 'Accounts and other pools, the lanes that draw on each, and how full each is',
        options: { json: { type: 'boolean', description: 'Print JSON' } },
        run({ options }) {
          const ps = pools(core);
          if (options.json) return json(ps);
          const lines: string[] = [];
          for (const p of ps) {
            const used = p.reading?.utilization != null ? ` · ${(p.reading.utilization * 100).toFixed(1)}% used` : p.reading ? ` · ${p.reading.words}` : '';
            lines.push(
              `${p.kind === 'account' ? poolWords(p.key, core.machines) : p.key}${p.email ? ` (${p.email})` : ''} · ${p.kind}${used} · ${p.running} running`,
              `  ${p.note}`,
              `  lanes: ${p.lanes.map((l) => `${l.id} (${l.provider}/${l.model})`).join(', ')}`,
              ...(p.hosts.some((h) => h !== '') ? [`  machines: ${machineNames(p.hosts, core.machines)}`] : []),
            );
          }
          return { exitCode: 0, stdout: `${lines.join('\n')}\n` };
        },
      }),
      logs: cliCommand({
        summary: "The governor's log, newest first, with filters and paging",
        options: {
          group: { type: 'string', description: `Comma-separated groups: ${Object.keys(LOG_GROUPS).join(', ')}` },
          thread: { type: 'string', description: 'Only this thread ("self" for the calling thread)' },
          lane: { type: 'string', description: 'Only this lane (policy id)' },
          find: { type: 'string', description: 'Words to find in the detail or the thread title' },
          before: { type: 'string', description: 'Only events older than this id (the next page)' },
          limit: { type: 'string', description: 'Rows per page (default 30, at most 200)' },
          json: { type: 'boolean', description: 'Print JSON' },
        },
        run({ options }, ctx) {
          const threadId = options.thread === 'self' ? ctx.threadId : options.thread;
          const page = namedLogs(queryLogs(db, {
            groups: options.group ? options.group.split(',').map((x) => x.trim()).filter(Boolean) : undefined,
            threadId: threadId || undefined,
            policyId: options.lane || undefined,
            text: options.find || undefined,
            before: options.before ? Number(options.before) : undefined,
            limit: options.limit ? Number(options.limit) : 30,
          }), core.machines);
          if (options.json) return json(page);
          const lines = page.events.map((e) => `#${e.id} ${new Date(e.at).toISOString()} ${e.kind}${e.title ? ` "${e.title}"` : e.thread_id ? ` ${e.thread_id}` : ''}${e.detail ? `: ${e.detail}` : ''}`);
          lines.push(`${page.total} match${page.nextBefore ? `; next page: --before ${page.nextBefore}` : ''}`);
          return { exitCode: 0, stdout: `${lines.join('\n')}\n` };
        },
      }),
      sources: cliCommand({
        summary: 'Where harness models are spent: each source (opencode-free, anthropic, custom:qwen4-think…) and the harnesses that use it',
        options: { json: { type: 'boolean', description: 'Print JSON' } },
        run({ options }) {
          const list = listSources(db);
          if (options.json) return json(list);
          return {
            exitCode: 0,
            stdout: `${list.map((u) => `${u.source.id} · ${sourceLabel(u.source.id)} · ${u.source.kind}${u.source.quota_provider ? ` (${u.source.quota_provider})` : ''} · via ${u.routes.map((r) => `${r.provider} (${r.models})`).join(', ') || 'nothing yet'}`).join('\n') || 'no sources seen yet'}\n`,
          };
        },
      }),
      'source set': cliCommand({
        summary: 'Say where a source is spent: account (with --account claude-code|codex), local, free, api or unknown',
        positionals: [
          { name: 'id', description: 'The source id from `sources`', required: true },
          { name: 'kind', description: 'account, local, free, api or unknown', required: true },
        ] as const,
        options: { account: { type: 'string', description: 'For kind account: the provider whose usage is read' } },
        async run({ positionals, options }, ctx) {
          operatorOnly(ctx, 'Setting a source');
          try {
            const c = await applyNew(core, { title: `${sourceLabel(positionals.id)}: ${positionals.kind}`, ops: [{ kind: 'source', id: positionals.id, sourceKind: positionals.kind as never, quota_provider: options.account ?? null }], who: 'you', source: 'the CLI' });
            await core.recheck();
            bb.realtime.publish(CHANGED_CHANNEL, null);
            return { exitCode: 0, stdout: `${c.lines.map((l) => `${l.label}: ${l.before} → ${l.after}`).join('\n')}\n` };
          } catch (err) {
            if (err instanceof ChangeError) throw new PluginCliError(err.message, { code: 'invalid_change' });
            throw err;
          }
        },
      }),
      changes: cliCommand({
        summary: 'Changes to the governor: proposed, applied, undone',
        options: {
          status: { type: 'string', description: 'Comma-separated: proposed, applied, undone, discarded' },
          json: { type: 'boolean', description: 'Print JSON' },
        },
        run({ options }) {
          const r = listChanges(core, { status: options.status ? (options.status.split(',').map((x) => x.trim()) as ChangeStatus[]) : undefined, limit: 30 });
          if (options.json) return json(r);
          const lines = r.changes.map((c) => `#${c.id} ${c.status} ${new Date(c.at).toISOString()} ${c.title} (${c.who}, ${c.source})${c.lines.map((l) => `\n    ${l.label}: ${l.before} → ${l.after}`).join('')}`);
          return { exitCode: 0, stdout: `${lines.join('\n') || 'no changes yet'}\n` };
        },
      }),
      propose: cliCommand({
        summary: 'Make a change: Optimus applies it at once (undo it with `changes undo`); one that deletes a lane or preset waits on the page',
        options: {
          title: { type: 'string', description: 'The change in a few plain words', required: true },
          ops: { type: 'string', description: 'JSON array of operations, e.g. [{"kind":"threadPriority","threadId":"...","priority":2,"reason":"..."}]', required: true },
          why: { type: 'string', description: 'One sentence: why, and what it costs' },
          json: { type: 'boolean', description: 'Print JSON' },
        },
        async run({ options }, ctx) {
          let ops: unknown;
          try {
            ops = JSON.parse(options.ops);
          } catch {
            throw new PluginCliError('--ops must be a JSON array', { code: 'invalid_change' });
          }
          try {
            const c = await decide(core, { title: options.title, ops: ops as ChangeOp[], who: ctx.threadId ? 'agent' : 'you', source: ctx.threadId ? 'an agent' : 'the CLI', threadId: ctx.threadId ?? null, note: options.why ?? null });
            if (c.status === 'applied') await core.recheck();
            bb.realtime.publish(CHANGED_CHANNEL, null);
            if (options.json) return json(c);
            const head = c.status === 'applied' ? `Applied #${c.id}: ${c.title}. Undo it with \`changes undo ${c.id}\`.` : `#${c.id}: ${c.title} waits on the Optimus page: ${c.note ?? 'it needs the owner'}`;
            return { exitCode: 0, stdout: `${head}\n${c.lines.map((l) => `  ${l.label}: ${l.before} → ${l.after}`).join('\n')}\n` };
          } catch (err) {
            if (err instanceof ChangeError) throw new PluginCliError(err.message, { code: 'invalid_change' });
            throw err;
          }
        },
      }),
      undo: cliCommand({
        summary: 'Undo an applied change by its number',
        positionals: [{ name: 'id', description: 'The change number from `changes`', required: true }] as const,
        async run({ positionals }, ctx) {
          operatorOnly(ctx, 'Undoing a change');
          try {
            const c = await undo(core, Number(positionals.id));
            await core.recheck();
            bb.realtime.publish(CHANGED_CHANNEL, null);
            return { exitCode: 0, stdout: `Undid #${c.id}: ${c.title}\n` };
          } catch (err) {
            if (err instanceof ChangeError) throw new PluginCliError(err.message, { code: 'invalid_change' });
            throw err;
          }
        },
      }),
      ask: cliCommand({
        summary: 'Ask Optimus a question, or describe a change in your own words (a change waits on the page)',
        positionals: [{ name: 'text', description: 'Your question or change, in quotes', required: true }] as const,
        options: { json: { type: 'boolean', description: 'Print JSON' } },
        async run({ positionals, options }, ctx) {
          const a = await ask(core, complete, positionals.text, [], { by: ctx.threadId ? 'agent' : 'you', threadId: ctx.threadId ?? null });
          if (a.change) bb.realtime.publish(CHANGED_CHANNEL, null);
          if (options.json) return json(a);
          const lines = [a.reply];
          if (a.change) lines.push(`Proposed #${a.change.id}: ${a.change.title}. It waits on the Optimus page.`, ...a.change.lines.map((l) => `  ${l.label}: ${l.before} → ${l.after}`));
          if (a.fallback) lines.push(`(${a.fallback})`);
          return { exitCode: 0, stdout: `${lines.join('\n')}\n` };
        },
      }),
      explain: cliCommand({
        summary: 'Why a thread is running, waiting or idle, and where it could run instead',
        positionals: [{ name: 'thread', description: 'Thread id, or "self" for the calling thread', required: true }] as const,
        options: { json: { type: 'boolean', description: 'Print JSON' } },
        async run({ positionals, options }, ctx) {
          const threadId = positionals.thread === 'self' ? ctx.threadId : positionals.thread;
          if (!threadId) throw new PluginCliError('"self" only works from inside a thread', { code: 'no_thread' });
          const e = await explainThread(core, threadId);
          if (options.json) return json(e);
          const lines = [e.summary];
          for (const p of e.policies) lines.push(`  ${p.admits ? 'ok  ' : 'held'} ${p.name} (${p.kind}: ${nameMachines(p.kind === 'account' ? poolWords(p.pool, core.machines) : p.pool, core.machines)})${p.reason ? `: ${p.reason}` : ''}`);
          for (const a of e.alternatives) lines.push(`  ${a.ok ? 'could move to' : 'not'} ${a.lane.model ? `${a.lane.provider}:${a.lane.model}` : a.lane.provider}: ${a.why}`);
          return { exitCode: 0, stdout: `${lines.join('\n')}\n` };
        },
      }),
      simulate: cliCommand({
        summary: 'What a change to settings or policies would do now, without applying it',
        options: {
          change: { type: 'string', description: 'JSON: {"settings":{...},"policies":[{"id":...}],"deletePolicies":["id"]}', required: true },
          json: { type: 'boolean', description: 'Print JSON' },
        },
        run({ options }) {
          let change: Change;
          try {
            change = JSON.parse(options.change) as Change;
          } catch {
            throw new PluginCliError('--change must be JSON', { code: 'invalid_change' });
          }
          const r = simulate(core, { ...change, policies: (change.policies ?? []).map((p) => coercePolicyInput(p as unknown as Record<string, unknown>)) });
          if (options.json) return json(r);
          if (!r.ok) throw new PluginCliError(r.error ?? 'invalid change', { code: 'invalid_change' });
          const lines = ['Nothing was applied. With this change, now:'];
          for (const a of r.after?.pools ?? []) {
            const b = r.before.pools.find((x) => x.key === a.key);
            if (a.slack !== null) lines.push(`  ${a.key}: ${b?.slack != null ? `${b.slack.toFixed(1)} → ` : ''}${a.slack.toFixed(1)} points under the ${a.label} pace line`);
          }
          lines.push(`  would start: ${r.effects.starts.join(', ') || 'none'}`, `  would be held: ${r.effects.held.join(', ') || 'none'}`, `  would be stopped: ${r.effects.stops.join(', ') || 'none'}`);
          return { exitCode: 0, stdout: `${lines.join('\n')}\n` };
        },
      }),
      'preset list': cliCommand({
        summary: 'Presets: the models each allows, best first, and which can be used now',
        options: { json: { type: 'boolean', description: 'Print JSON' } },
        run({ options }) {
          const ps = listPresets(db);
          if (options.json) return json(ps.map((p) => ({ ...p, lanes_detail: core.presetCandidates(p) })));
          const lines: string[] = [];
          for (const p of ps) {
            lines.push(`${p.id} · ${p.name}${p.effort ? ` · effort ${p.effort}` : ''}${p.needs ? ` · needs ${p.needs}` : ''}${p.step_down ? ` · may step down to ${p.step_down}` : ''}`);
            for (const c of core.presetCandidates(p)) {
              const name = c.lane.model ? `${c.lane.provider}:${c.lane.model}` : c.lane.provider;
              lines.push(`  ${c.usable ? 'ok ' : 'no '} ${c.stepDown ? `(${c.preset}) ` : ''}${name}${c.why ? `: ${c.why}` : ''}`);
            }
          }
          return { exitCode: 0, stdout: `${lines.join('\n')}\n` };
        },
      }),
      'preset set': cliCommand({
        summary: 'Create or change a preset',
        positionals: [{ name: 'id', description: 'Preset id, e.g. smart', required: true }] as const,
        options: {
          name: { type: 'string', description: 'Display name' },
          description: { type: 'string', description: 'What it is for' },
          lanes: { type: 'string', description: 'Models best first: provider or provider:model, comma separated' },
          effort: { type: 'string', description: `Reasoning effort when moving a thread onto it (${EFFORTS.join(', ')}), or empty` },
          needs: { type: 'string', description: 'What each model must have: vision, long_context or your tags, comma separated' },
          'step-down': { type: 'string', description: 'Preset it may step down to when none of its models has room, or empty' },
        },
        run({ positionals, options }, ctx) {
          operatorOnly(ctx, 'Changing a preset');
          try {
            const p = upsertPreset(
              db,
              {
                id: positionals.id,
                name: options.name,
                description: options.description,
                lanes: options.lanes,
                effort: options.effort === undefined ? undefined : ((options.effort || null) as never),
                needs: options.needs,
                step_down: options['step-down'] === undefined ? undefined : options['step-down'] || null,
              },
              clock.now(),
            );
            core.event('preset_updated', { detail: `${p.id}: ${p.lanes}` });
            return json(p);
          } catch (err) {
            if (err instanceof PresetError) throw new PluginCliError(err.message, { code: 'invalid_preset' });
            throw err;
          }
        },
      }),
      'preset delete': cliCommand({
        summary: 'Delete a preset (refused while threads use it)',
        positionals: [{ name: 'id', description: 'Preset id', required: true }] as const,
        run({ positionals }, ctx) {
          operatorOnly(ctx, 'Deleting a preset');
          try {
            deletePreset(db, positionals.id);
          } catch (err) {
            if (err instanceof PresetError) throw new PluginCliError(err.message, { code: 'preset_busy' });
            throw err;
          }
          return { exitCode: 0, stdout: `deleted ${positionals.id}\n` };
        },
      }),
      outcome: cliCommand({
        summary: 'Record operator feedback or a verified test/review result for the model a thread ran on (counts only, no text is kept)',
        positionals: [
          { name: 'thread', description: 'Thread id the result is about', required: true },
          { name: 'kind', description: `One of ${SIGNAL_KINDS.join(', ')}`, required: true },
        ] as const,
        async run({ positionals }, ctx) {
          const kind = positionals.kind as (typeof SIGNAL_KINDS)[number];
          if (!(SIGNAL_KINDS as readonly string[]).includes(kind)) throw new PluginCliError(`kind is one of ${SIGNAL_KINDS.join(', ')}`, { code: 'invalid_kind' });
          // A thread may report a verified test or review of another thread, never praise (or blame) itself or give feedback.
          if (ctx.threadId) {
            if (kind.startsWith('feedback')) operatorOnly(ctx, 'Operator feedback');
            if (positionals.thread === ctx.threadId) operatorOnly(ctx, 'A result about its own work');
            // And only about work it started: a thread cannot score a thread it has no part in.
            let up: string | null = positionals.thread;
            let startedIt = false;
            for (let depth = 0; up && depth < 8 && !startedIt; depth++) {
              const got = (await bb.sdk.threads.get({ threadId: up }).catch(() => null)) as { parentThreadId?: string | null } | null;
              const parent: string | null = got?.parentThreadId ?? null;
              startedIt = parent === ctx.threadId;
              up = parent;
            }
            if (!startedIt) operatorOnly(ctx, 'A result about a thread it did not start');
          }
          try {
            const r = await core.recordOutcomeSignal(positionals.thread, kind, ctx.threadId ?? 'operator');
            if (r.result === 'duplicate') return { exitCode: 0, stdout: `already recorded: ${kind} for this turn of ${positionals.thread} counts once\n` };
            if (r.result === 'capped') throw new PluginCliError(`this thread already added the most reports allowed today for ${r.provider}:${r.model}`, { code: 'rate_limited' });
            return { exitCode: 0, stdout: `recorded ${kind} for ${r.provider}:${r.model} (${r.task})\n` };
          } catch (err) {
            if (err instanceof PluginCliError) throw err;
            throw new PluginCliError(msg(err), { code: 'no_model' });
          }
        },
      }),
      'thread-preset': cliCommand({
        summary: "Set a thread's preset (or none); the governor then picks its model from it on its next start",
        positionals: [
          { name: 'thread', description: 'Thread id, or "self" for the calling thread', required: true },
          { name: 'preset', description: 'Preset id, or none', required: true },
        ] as const,
        async run({ positionals }, ctx) {
          const threadId = positionals.thread === 'self' ? ctx.threadId : positionals.thread;
          if (!threadId) throw new PluginCliError('"self" only works from inside a thread', { code: 'no_thread' });
          const target = positionals.preset === 'none' ? null : positionals.preset;
          const next = target ? getPreset(db, target) : null;
          if (target && !next) throw new PluginCliError(`no preset named ${target}`, { code: 'invalid_preset' });
          if (ctx.threadId) {
            // From inside a thread: only the thread itself, and only to a preset no more capable than its own.
            if (threadId !== ctx.threadId) operatorOnly(ctx, "Changing another thread's preset");
            const cur = core.threadPreset(threadId);
            const curP = cur ? getPreset(db, cur) : undefined;
            if (!next || !curP || next.position < curP.position) operatorOnly(ctx, 'Moving a thread to a more capable preset (or off its preset)');
          }
          core.setThreadPreset(threadId, target, ctx.threadId ? 'by the thread' : 'by hand');
          await core.recheck();
          return { exitCode: 0, stdout: `${threadId}: preset ${target ?? 'none'}\n` };
        },
      }),
      models: cliCommand({
        summary: "What each provider's catalog says of its models, and your tags",
        options: { provider: { type: 'string', description: 'Only this provider' }, json: { type: 'boolean', description: 'Print JSON' } },
        run({ options }) {
          const rows = (options.provider
            ? db.prepare(`SELECT * FROM model_caps WHERE provider = ? ORDER BY provider, model`).all(options.provider)
            : db.prepare(`SELECT * FROM model_caps ORDER BY provider, model`).all()) as { provider: string; model: string; in_catalog: number; vision: number | null; context_window: number | null; tags: string }[];
          if (options.json) return json(rows);
          return {
            exitCode: 0,
            stdout: `${rows.map((r) => `${r.provider}:${r.model}${r.in_catalog ? '' : ' (not listed now)'}${r.vision ? ' · vision' : ''}${r.context_window ? ` · ${Math.round(r.context_window / 1000)}k context` : ''}${r.tags ? ` · tags ${r.tags}` : ''}`).join('\n') || 'no models read yet'}\n`,
          };
        },
      }),
      'model tag': cliCommand({
        summary: 'Set your tags on a model (vision, long_context, or any word a preset needs)',
        positionals: [
          { name: 'lane', description: 'provider:model', required: true },
          { name: 'tags', description: 'Comma separated; empty to clear', required: true },
        ] as const,
        run({ positionals }, ctx) {
          operatorOnly(ctx, "Tagging a model");
          const i = positionals.lane.indexOf(':');
          if (i < 1) throw new PluginCliError('lane must be provider:model', { code: 'invalid_lane' });
          tagModel(db, positionals.lane.slice(0, i), positionals.lane.slice(i + 1), positionals.tags.split(','));
          return { exitCode: 0, stdout: `${positionals.lane}: ${positionals.tags || 'no tags'}\n` };
        },
      }),
      reserve: cliCommand({
        summary: 'Reserve account budget for work that runs outside a thread (a Hermes child call); release it when done',
        options: {
          pool: { type: 'string', description: 'Account, as `pools` lists it (e.g. claude-code)', required: true },
          minutes: { type: 'integer', min: 1, max: 600, description: 'Expected length; it lapses after twice this', required: true },
          holder: { type: 'string', description: 'Who holds it, e.g. hermes:coder', required: true },
          priority: { type: 'integer', min: 0, max: 3, description: 'Tier (default 2)' },
          project: { type: 'string', description: 'The project the work is for (its route and paid keys apply; a paid account needs it)' },
        },
        async run({ options }, ctx) {
          if (options.priority === 0) operatorOnly(ctx, 'A P0 reservation');
          const r = await core.reserve({ pool: options.pool, minutes: options.minutes, holder: options.holder, priority: (options.priority ?? 2) as Priority, project: options.project ?? null });
          if (!r.ok) return { exitCode: 75, stdout: `${JSON.stringify(r)}\n` };
          return json(r);
        },
      }),
      release: cliCommand({
        summary: 'Release a reservation made with reserve',
        positionals: [{ name: 'id', description: 'The id reserve printed', required: true }] as const,
        run({ positionals }) {
          const had = core.releaseReservation(positionals.id);
          return { exitCode: 0, stdout: had ? `released ${positionals.id}\n` : `${positionals.id} was not held (released or lapsed)\n` };
        },
      }),
      priority: cliCommand({
        summary: "Set a thread's tier (0-3); applies from its next start",
        positionals: [
          { name: 'thread', description: 'Thread id, or "self" for the calling thread', required: true },
          { name: 'priority', description: '0 director/emergency, 1 interactive, 2 subagent, 3 loop', required: true },
        ] as const,
        options: {
          role: { type: 'enum', values: ROLES, description: 'Role to record (director or emergency for P0)' },
          reason: { type: 'string', description: 'Why, shown with the thread' },
        },
        async run({ positionals, options }, ctx) {
          const threadId = positionals.thread === 'self' ? ctx.threadId : positionals.thread;
          if (!threadId) throw new PluginCliError('"self" only works from inside a thread', { code: 'no_thread' });
          const p = Number(positionals.priority);
          if (![0, 1, 2, 3].includes(p)) throw new PluginCliError('priority must be 0, 1, 2 or 3', { code: 'invalid_priority' });
          if (ctx.threadId) {
            // From inside a thread: only the thread itself, and only to a less important tier.
            if (threadId !== ctx.threadId) operatorOnly(ctx, "Changing another thread's tier");
            const current = core.threadPriority(threadId);
            if (p === 0 || (current !== null && p < current)) operatorOnly(ctx, `Raising a thread to P${p}`);
          }
          core.setThreadPriority(threadId, p as Priority, options.role as Role | undefined, options.reason ?? null);
          await core.recheck();
          return { exitCode: 0, stdout: `${threadId} is now ${PRIORITY_LABELS[p as Priority]}\n` };
        },
      }),
      spawn: cliCommand({
        summary: 'Start a thread at a chosen tier. With --preset, require an open lane first.',
        options: {
          project: { type: 'string', description: 'Project id (default: the calling thread\'s project)' },
          provider: { type: 'string', description: 'Provider id (optional with --preset)' },
          model: { type: 'string', description: 'Model id' },
          priority: { type: 'integer', min: 0, max: 3, description: 'Tier 0-3 (0 needs trust_metadata_p0)', required: true },
          role: { type: 'enum', values: ROLES, description: 'Role to record' },
          title: { type: 'string', description: 'Thread title' },
          prompt: { type: 'string', description: 'The task', required: true },
          'parent-self': { type: 'boolean', description: 'Make the calling thread its parent' },
          tag: { type: 'string', description: 'Label to find the thread later (cleanup --tag)' },
          preset: { type: 'string', description: 'Pick a lane with room before creating the thread' },
          hidden: { type: 'boolean', description: 'Start as a hidden background thread' },
          json: { type: 'boolean', description: 'Print JSON' },
        },
        async run({ options }, ctx) {
          const projectId = options.project ?? ctx.projectId;
          if (!projectId) throw new PluginCliError('--project is required outside a thread', { code: 'no_project' });
          if (options.priority === 0) operatorOnly(ctx, 'Starting a P0 thread');
          const metadata: Record<string, string | number> = { priority: options.priority };
          if (options.role) metadata.role = options.role;
          if (options.tag) metadata.tag = options.tag;
          let { provider, model } = options;
          if (options.preset) {
            const preset = getPreset(db, options.preset);
            if (!preset) throw new PluginCliError(`no preset named ${options.preset}`, { code: 'invalid_preset' });
            // A pending first turn cannot switch. Check the same lanes as presets.list at the requested tier.
            const priority = options.priority as Priority;
            const lanes = core.presetCandidates(preset).flatMap((c) => {
              if (!c.usable || c.lane.model) return [c];
              // A provider-only entry covers the requested model as well as the provider's default.
              const fallback = { ...c, lane: { ...c.lane, model: defaultModel(db, c.lane.provider) } };
              if (!model || provider !== c.lane.provider) return [fallback];
              const lane = { provider, model };
              if (!laneFits(db, lane, []).ok || core.laneKind(lane) === 'unverified') return [fallback];
              return [{ ...c, lane }, ...(fallback.lane.model ? [fallback] : [])];
            });
            const open = lanes.filter((c) => c.usable && laneOpen(core, c.lane, '', priority, null).ok);
            const preferred = open.find(({ lane }) => (!provider || provider === lane.provider) && (!model || model === lane.model));
            const pick = pickPresetLane(open, preferred);
            if (!pick) {
              const first = lanes.find((c) => c.usable) ?? lanes[0];
              const why = first ? `${laneName(first.lane)} ${first.why ?? core.laneWhyNot(first.lane, '', priority) ?? laneOpen(core, first.lane, '', priority, null).why}` : 'the preset has no lanes';
              throw new PluginCliError(`No ${preset.name} lane has room for P${priority}. ${why}. No thread created. Retry in 30 seconds or when a lane opens.`, { code: 'no_room' });
            }
            provider = pick.lane.provider;
            model = pick.lane.model ?? undefined;
            metadata.preset = options.preset;
          }
          if (!provider) throw new PluginCliError('--provider is required without --preset', { code: 'no_provider' });
          const thread = await bb.sdk.threads.spawn({
            projectId,
            environment: { type: 'project-default' },
            providerId: provider,
            ...(model ? { model } : {}),
            ...(options.title ? { title: options.title } : {}),
            ...(options['parent-self'] && ctx.threadId ? { parentThreadId: ctx.threadId } : {}),
            ...(options.hidden ? { visibility: 'hidden' as const } : {}),
            prompt: options.prompt,
            pluginMetadata: metadata,
          } as Parameters<typeof bb.sdk.threads.spawn>[0]);
          if (options.json) return json({ threadId: thread.id, priority: options.priority });
          return { exitCode: 0, stdout: `started ${thread.id} at P${options.priority}; it runs when the governor admits it\n` };
        },
      }),
      cleanup: cliCommand({
        summary: 'Stop and archive threads started with spawn --tag',
        options: {
          tag: { type: 'string', description: 'The tag given to spawn', required: true },
          project: { type: 'string', description: 'Project id (default: the calling thread\'s project)' },
        },
        async run({ options }, ctx) {
          const projectId = options.project ?? ctx.projectId;
          if (!projectId) throw new PluginCliError('--project is required outside a thread', { code: 'no_project' });
          const threads = await bb.sdk.threads.list({ projectId, originPluginId: bb.pluginId, includeHidden: true, limit: 200 } as Parameters<typeof bb.sdk.threads.list>[0]);
          const ids = (threads as unknown as { id: string }[]).map((t) => t.id);
          const done: string[] = [];
          for (const threadId of ids) {
            const meta = (await bb.sdk.threads.getPluginMetadata({ threadId }).catch(() => ({}))) as Record<string, unknown>;
            if (meta.tag !== options.tag) continue;
            await bb.sdk.threads.stop({ threadId }).catch(() => undefined);
            await bb.sdk.threads.archive({ threadId }).catch(() => undefined);
            done.push(threadId);
          }
          return { exitCode: 0, stdout: `stopped and archived ${done.length} threads${done.length ? `: ${done.join(' ')}` : ''}\n` };
        },
      }),
    }),
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });
}
