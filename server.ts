import {
  PluginCliError,
  cliCommand,
  defineCli,
  defineRpcContract,
  type MessageDispatchHookContext,
  type MessageDispatchHookDecision,
  type PluginTurnFailedEvent,
  type RoomPluginApi,
} from '@cloudroom-dev/plugin-sdk';
import { z } from 'zod';
import { GovernorCore, msg, systemClock, type Clock, type CloudroomPort, type DispatchInput } from './src/core/governor.js';
import { explain, pools, simulate, type Change } from './src/core/insight.js';
import { deletePreset, EFFORTS, getPreset, listPresets, PresetError, tagModel, upsertPreset, type CatalogModel } from './src/core/presets.js';
import { readingFromUsageLimits } from './src/core/quota.js';
import type { FailedTurn } from './src/core/recovery.js';
import {
  coercePolicyInput,
  deletePolicy,
  getPolicy,
  listPolicies,
  PolicyError,
  upsertPolicy,
} from './src/core/policies.js';
import { MIGRATIONS, seedPolicies } from './src/core/schema.js';
import { DEFAULT_SETTINGS, getSettings, parseSettingValue, SETTING_KEYS, SettingsError, updateSettings } from './src/core/settings.js';
import { snapshot } from './src/core/stats.js';
import { PRIORITY_LABELS, ROLES, type Priority, type Role } from './src/core/types.js';

/** Realtime channel the pages listen on; the payload is only a nudge to refetch. */
export const CHANGED_CHANNEL = 'changed';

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
    Object.entries(DEFAULT_SETTINGS).map(([k, v]) => [k, typeof v === 'boolean' ? z.boolean() : typeof v === 'number' ? z.number() : Array.isArray(v) ? z.array(z.string()) : z.string()]),
  ) as unknown as Record<keyof typeof DEFAULT_SETTINGS, z.ZodTypeAny>,
);

const resultSchema = z.object({ ok: z.boolean(), error: z.string().nullable() });

export const rpcContract = defineRpcContract({
  status: { input: z.null(), output: z.any() },
  'policies.list': { input: z.null(), output: z.object({ policies: z.array(policySchema) }) },
  'policies.upsert': { input: policyPatchSchema, output: resultSchema.extend({ policy: policySchema.nullable() }) },
  'policies.delete': { input: z.object({ id: z.string() }).strict(), output: resultSchema },
  'settings.get': { input: z.null(), output: z.object({ settings: settingsSchema, defaults: settingsSchema }) },
  'settings.update': { input: settingsSchema.partial().strict(), output: resultSchema.extend({ settings: settingsSchema }) },
  'threads.setPriority': {
    input: z.object({ threadId: z.string().min(1), priority: z.number().int().min(0).max(3), role: z.enum(ROLES).optional(), reason: z.string().max(300).optional() }).strict(),
    output: resultSchema,
  },
  'threads.setPreset': { input: z.object({ threadId: z.string().min(1), preset: z.string().nullable() }).strict(), output: resultSchema },
  'presets.list': { input: z.null(), output: z.any() },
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
      })
      .strict(),
    output: z.any(),
  },
  'presets.delete': { input: z.object({ id: z.string() }).strict(), output: resultSchema },
  recheck: { input: z.null(), output: resultSchema },
  // Read-only: the account pools, why a thread waits, and what a change would do (nothing applies).
  pools: { input: z.null(), output: z.any() },
  'threads.explain': { input: z.object({ threadId: z.string().min(1) }).strict(), output: z.any() },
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

/** The governor's view of Cloudroom, through the plugin SDK. */
export function sdkPort(bb: RoomPluginApi): CloudroomPort {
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
        return t.archivedAt || t.deletedAt ? null : t.status;
      } catch (err) {
        if (/\b404\b|not.?found/i.test(msg(err))) return null;
        throw err;
      }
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
    async usageLimits(hostId) {
      // Without a host: the account the server's own machine is signed in to; with one, that machine's.
      const all = (await bb.sdk.system.usageLimits(hostId ? { hostId } : undefined)) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(all ?? {}).map(([id, entry]) => [id, readingFromUsageLimits(entry)]));
    },
    async providers() {
      const r = (await bb.sdk.system.providerStates()) as { providers?: { providerId: string; status: string }[] };
      return (r.providers ?? []).filter((p) => p.status === 'ready').map((p) => p.providerId);
    },
    async updateThread(threadId, providerId, model, effort) {
      await bb.sdk.threads.update({ threadId, providerId, ...(model ? { model } : {}), ...(effort ? { reasoningLevel: effort } : {}), idleSessionOnly: true } as Parameters<typeof bb.sdk.threads.update>[0]);
    },
    async models(providerId) {
      const r = (await bb.sdk.providers.models({ providerId })) as {
        models?: { model: string; modelInfo?: { vision?: boolean; contextWindow?: number }; localOnly?: boolean; supportedReasoningEfforts?: { reasoningEffort: string }[] }[];
      };
      return (r.models ?? []).map(
        (m): CatalogModel => ({
          model: m.model,
          vision: m.modelInfo?.vision ?? null,
          contextWindow: m.modelInfo?.contextWindow ?? null,
          localOnly: m.localOnly ?? null,
          efforts: (m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort),
        }),
      );
    },
    async recheck() {
      await bb.experimental_hooks.recheck('message.dispatch');
    },
    async retryTurn(threadId, turnRequestId, sendAt, reason) {
      await bb.sdk.threads.retry({ threadId, turnRequestId, sendAt, reason });
    },
    async compactThread(threadId) {
      await bb.sdk.threads.compact({ threadId });
    },
  };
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
    turnStartedBeforeBoot: event.turnStartedBeforeBoot === true,
  };
}

/** Map Cloudroom's checkpoint context onto the governor's input. */
export function toDispatchInput(ctx: MessageDispatchHookContext, metadata: Record<string, unknown> | null): DispatchInput {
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
    // A provider or model chosen explicitly for this message is never moved to another lane.
    pinned: ctx.executionSources?.providerId === 'explicit' || ctx.executionSources?.model === 'explicit',
    initiator: ctx.initiator ?? null,
    hostId: ctx.host?.id ?? null,
  };
}

// ------------------------------------------------------------------ plugin factory

export interface PluginOptions {
  clock?: Clock;
  port?: (bb: RoomPluginApi) => CloudroomPort;
}

export function createPlugin(options: PluginOptions = {}) {
  return async function plugin(bb: RoomPluginApi): Promise<void> {
    const clock = options.clock ?? systemClock;
    const db = bb.storage.database();
    bb.storage.migrate(db, MIGRATIONS);
    seedPolicies(db, clock.now());
    const port = (options.port ?? sdkPort)(bb);
    const core = new GovernorCore(db, port, clock, (level, m) => bb.log[level](m));
    const changed = () => {
      try {
        bb.realtime.publish(CHANGED_CHANNEL, null);
      } catch {
        // no clients connected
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

    bb.experimental_hooks.on('message.dispatch', async (ctx): Promise<MessageDispatchHookDecision> => {
      try {
        let metadata: Record<string, unknown> | null = null;
        const known = db.prepare(`SELECT 1 FROM thread_class WHERE thread_id = ?`).get(ctx.thread.id);
        if (!known && ctx.attempt !== 'join-turn') {
          try {
            metadata = (await bb.sdk.threads.getPluginMetadata({ threadId: ctx.thread.id })) as Record<string, unknown>;
          } catch {
            metadata = null;
          }
        }
        const decision = await core.decide(toDispatchInput(ctx, metadata));
        changed();
        return decision;
      } catch (err) {
        bb.log.error(`dispatch decision failed, letting the message through: ${msg(err)}`);
        return { action: 'proceed' };
      }
    });

    const ended = (why: string, gone = false) => async ({ thread }: { thread: { id: string } }) => {
      try {
        await core.threadEnded(thread.id, why, { gone });
        changed();
      } catch (err) {
        bb.log.warn(`releasing ${thread.id} failed: ${msg(err)}`);
      }
    };
    bb.events.on('thread.idle', ended('thread idle'));
    bb.events.on('thread.failed', ended('thread failed'));
    bb.events.on('thread.archived', ended('thread archived', true));
    bb.events.on('thread.deleted', ended('thread deleted', true));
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
        await core.turnFailed(failedTurn(event), windows);
      } catch (err) {
        bb.log.warn(`handling the failed turn on ${event.threadId} failed: ${msg(err)}`);
      }
      changed();
    });

    bb.background.service('control-loop', {
      async start(signal) {
        while (!signal.aborted) {
          try {
            await core.tick();
            changed();
          } catch (err) {
            bb.log.warn(`control loop pass failed: ${msg(err)}`);
          }
          await sleep(getSettings(db).tick_interval_ms, signal);
        }
      },
    });

    bb.rpc.register(rpcContract, {
      status: async () => snapshot(core, { hostProviders: await hostProviders() }),
      'policies.list': () => ({ policies: listPolicies(db) }),
      'policies.upsert': async (input) => {
        try {
          const policy = upsertPolicy(db, input, clock.now());
          core.event('policy_updated', { policy_id: policy.id, detail: JSON.stringify(input).slice(0, 1000) });
          await core.recheck();
          changed();
          return { ok: true, error: null, policy };
        } catch (err) {
          if (err instanceof PolicyError) return { ok: false, error: err.message, policy: null };
          throw err;
        }
      },
      'policies.delete': ({ id }) => {
        try {
          deletePolicy(db, id);
          core.event('policy_deleted', { policy_id: id });
          changed();
          return { ok: true, error: null };
        } catch (err) {
          if (err instanceof PolicyError) return { ok: false, error: err.message };
          throw err;
        }
      },
      'settings.get': () => ({ settings: getSettings(db), defaults: DEFAULT_SETTINGS }),
      'settings.update': async (patch) => {
        try {
          const settings = updateSettings(db, patch);
          core.event('settings_updated', { detail: JSON.stringify(patch).slice(0, 1000) });
          await core.recheck();
          changed();
          return { ok: true, error: null, settings };
        } catch (err) {
          if (err instanceof SettingsError) return { ok: false, error: err.message, settings: getSettings(db) };
          throw err;
        }
      },
      'threads.setPriority': async ({ threadId, priority, role, reason }) => {
        core.setThreadPriority(threadId, priority as Priority, role as Role | undefined, reason ?? null);
        await core.recheck();
        changed();
        return { ok: true, error: null };
      },
      recheck: async () => {
        await core.recheck();
        return { ok: true, error: null };
      },
      pools: () => ({ pools: pools(core) }),
      'threads.setPreset': async ({ threadId, preset }) => {
        if (preset !== null && !getPreset(db, preset)) return { ok: false, error: `no preset named ${preset}` };
        core.setThreadPreset(threadId, preset, 'from the page');
        await core.recheck();
        changed();
        return { ok: true, error: null };
      },
      'presets.list': () => ({ presets: listPresets(db).map((p) => ({ ...p, lanes_detail: core.presetCandidates(p) })) }),
      'presets.upsert': (input) => {
        try {
          const preset = upsertPreset(db, input, clock.now());
          core.event('preset_updated', { detail: JSON.stringify(input).slice(0, 1000) });
          changed();
          return { ok: true, error: null, preset };
        } catch (err) {
          if (err instanceof PresetError) return { ok: false, error: err.message, preset: null };
          throw err;
        }
      },
      'presets.delete': ({ id }) => {
        try {
          deletePreset(db, id);
          core.event('preset_updated', { detail: `deleted ${id}` });
          changed();
          return { ok: true, error: null };
        } catch (err) {
          if (err instanceof PresetError) return { ok: false, error: err.message };
          throw err;
        }
      },
      'threads.explain': ({ threadId }) => explain(core, threadId),
      simulate: (change) => simulate(core, change as Change),
    });

    bb.cli.register(buildCli(bb, core, clock, hostProviders));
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
    throw new PluginCliError(`${what} is not allowed from inside a thread; ask the user to do it from the Usage governor page or a terminal`, {
      code: 'operator_only',
    });
  }
}

export function buildCli(bb: RoomPluginApi, core: GovernorCore, clock: Clock, hostProviders: () => Promise<string[]> = async () => []) {
  const db = core.db;
  return defineCli({
    name: 'usage-governor',
    summary: 'Per-model thread caps, pacing, budgets and P0 reserve',
    description:
      'Every thread start passes through the governor automatically. Use these commands to see capacity, set a thread\'s tier, or start a thread at a chosen tier.',
    commands: {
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
              `${pol.id} (${pol.provider} / ${pol.model_pattern})${pol.enabled ? '' : ' disabled'}${p.auto ? ' · added automatically' : ''}${p.poolKind === 'unverified' ? ' · account unknown: runs only when picked, never a fallback' : p.poolKind === 'local' ? ' · local' : ''}`,
              `  slots    ${p.active}/${pol.max_concurrent}  [P0 ${p.activeByPriority[0]} P1 ${p.activeByPriority[1]} P2 ${p.activeByPriority[2]} P3 ${p.activeByPriority[3]}]  ${pol.reserved_slots} kept for P0`,
              `  waiting  P0 ${p.waitingByPriority[0]}  P1 ${p.waitingByPriority[1]}  P2 ${p.waitingByPriority[2]}  P3 ${p.waitingByPriority[3]}`,
              p.budgetSource === 'account'
                ? `  budget   account usage ${(p.utilization * 100).toFixed(1)}% (${(p.quota?.windows ?? []).map((w) => `${w.label} ${(w.used * 100).toFixed(0)}%`).join(', ')})`
                : `  budget   ${fmtTokens(p.windowTokens)}/${fmtTokens(pol.window_token_budget)} tokens (${(p.utilization * 100).toFixed(1)}%) per ${pol.window_seconds}s${p.budgetNote ? ` · ${p.budgetNote}` : ''}`,
              ...(p.pace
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
          lines.push('', 'The governor holds turn starts; a turn already running is not cut short except at a hard stop (P2/P3).');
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
          return json(positionals.key ? s[positionals.key] : s);
        },
      }),
      'settings set': cliCommand({
        summary: `Change a global setting (${SETTING_KEYS.join(', ')})`,
        positionals: [
          { name: 'key', description: 'Setting name', required: true },
          { name: 'value', description: 'New value; lists are comma separated', required: true },
        ] as const,
        run({ positionals }, ctx) {
          operatorOnly(ctx, 'Changing a setting');
          try {
            const s = updateSettings(db, { [positionals.key]: parseSettingValue(positionals.key, positionals.value) });
            core.event('settings_updated', { detail: `${positionals.key}=${positionals.value}` });
            return json((s as unknown as Record<string, unknown>)[positionals.key]);
          } catch (err) {
            if (err instanceof SettingsError) throw new PluginCliError(err.message, { code: 'invalid_setting' });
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
            const used = p.reading?.utilization != null ? ` · ${(p.reading.utilization * 100).toFixed(1)}% used` : p.reading ? ` · reading ${p.reading.state}` : '';
            lines.push(
              `${p.key}${p.email ? ` (${p.email})` : ''} · ${p.kind}${used} · ${p.running} running`,
              `  ${p.note}`,
              `  lanes: ${p.lanes.map((l) => `${l.id} (${l.provider}/${l.model})`).join(', ')}`,
              ...(p.hosts.some((h) => h !== '') ? [`  machines: ${p.hosts.map((h) => h || 'this server').join(', ')}`] : []),
            );
          }
          return { exitCode: 0, stdout: `${lines.join('\n')}\n` };
        },
      }),
      explain: cliCommand({
        summary: 'Why a thread is running, waiting or idle, and where it could run instead',
        positionals: [{ name: 'thread', description: 'Thread id, or "self" for the calling thread', required: true }] as const,
        options: { json: { type: 'boolean', description: 'Print JSON' } },
        run({ positionals, options }, ctx) {
          const threadId = positionals.thread === 'self' ? ctx.threadId : positionals.thread;
          if (!threadId) throw new PluginCliError('"self" only works from inside a thread', { code: 'no_thread' });
          const e = explain(core, threadId);
          if (options.json) return json(e);
          const lines = [e.summary];
          for (const p of e.policies) lines.push(`  ${p.admits ? 'ok  ' : 'held'} ${p.name} (${p.kind}: ${p.pool})${p.reason ? `: ${p.reason}` : ''}`);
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
        },
        async run({ options }, ctx) {
          if (options.priority === 0) operatorOnly(ctx, 'A P0 reservation');
          const r = await core.reserve({ pool: options.pool, minutes: options.minutes, holder: options.holder, priority: (options.priority ?? 2) as Priority });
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
        summary: 'Start a thread at a chosen tier (it waits for a slot like any other)',
        options: {
          project: { type: 'string', description: 'Project id (default: the calling thread\'s project)' },
          provider: { type: 'string', description: 'Provider id, e.g. opencode, claude-code, codex', required: true },
          model: { type: 'string', description: 'Model id' },
          priority: { type: 'integer', min: 0, max: 3, description: 'Tier 0-3 (0 needs trust_metadata_p0)', required: true },
          role: { type: 'enum', values: ROLES, description: 'Role to record' },
          title: { type: 'string', description: 'Thread title' },
          prompt: { type: 'string', description: 'The task', required: true },
          'parent-self': { type: 'boolean', description: 'Make the calling thread its parent' },
          tag: { type: 'string', description: 'Label to find the thread later (cleanup --tag)' },
          preset: { type: 'string', description: 'Preset: the governor picks the model from it (leave out --model to let it)' },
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
          if (options.preset) {
            if (!getPreset(db, options.preset)) throw new PluginCliError(`no preset named ${options.preset}`, { code: 'invalid_preset' });
            metadata.preset = options.preset;
          }
          const thread = await bb.sdk.threads.spawn({
            projectId,
            environment: { type: 'project-default' },
            providerId: options.provider,
            ...(options.model ? { model: options.model } : {}),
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
    },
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
