// The real plugin server in the SDK's fake host, with no DOM: used by the page tests (jsdom) and the
// live Chrome check (test/e2e/live.e2e.mjs), which loads it in Node.
import { createFakePluginHost, makeHostResponse, makeMessageDispatchHookContext, makeThreadResponse } from '@cloudroom-dev/plugin-sdk/testing';
import type { PluginRpcTestHandlers } from '@cloudroom-dev/plugin-sdk/testing/app';
import { createPlugin, type rpcContract } from '../../server.js';
import type { FetchLike } from '../../src/core/keys.js';
import { FakeClock } from '../helpers.js';
import type { Complete } from '../../src/core/ask.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';

type HostEntry = ReturnType<typeof makeHostResponse>;
type BackendOptions = {
  machine?: boolean;
  /** Explicit readiness in synthetic browser fixtures. */
  readyProviders?: string[];
  /** Synthetic provider catalogs for the live design checks. */
  catalogModels?: Record<string, import('../../src/core/presets.js').CatalogModel[]>;
  activityReads?: string[];
  actions?: unknown[];
  removed?: Set<string>;
  keptLive?: boolean;
  refuse?: boolean;
  complete?: Complete | null;
  harnesses?: boolean;
  hermes?: boolean;
  events?: Record<string, unknown[]>;
  /** The newest error event of a failed thread, as Cloudroom lists it. */
  errors?: Record<string, unknown[]>;
  listed?: Record<string, unknown>[];
  hosts?: Record<string, HostEntry>;
  hostProviders?: Record<string, unknown[]>;
  hostModels?: Record<string, Record<string, unknown>>;
  /** Every providers.models and providers.list call with a hostId or environmentId, as made. */
  catalogCalls?: unknown[];
  /** Descendants Cloudroom reports that the thread list leaves out (hidden or archived forks). */
  hiddenDescendants?: Record<string, string[]>;
  /** The status threads.get reports (default active, which can't move to another harness). */
  threadStatus?: string;
  /** Model lists in the thread's environment, per provider, instead of the default ones. */
  envModels?: Record<string, { model: string; displayName?: string }[]>;
  /** Permission modes each harness supports in the thread's environment (Cloudroom's capabilities). */
  envModes?: Record<string, string[]>;
  /** Every model list in the thread's environment fails to load (Cloudroom's modelLoadError). */
  envModelError?: boolean;
  /** Cloudroom takes this long to archive or delete, so a test can act while the request runs. */
  actionDelayMs?: number;
  /** Cloudroom takes this long to list its machines. */
  hostsDelayMs?: number;
  /** Called before each threads.list page is served, e.g. to move a thread to the top mid-read. */
  beforeListPage?: (offset: number, listed: Record<string, unknown>[]) => void;
  /** The email Codex's usage reading names (the same account on every machine). Default: none. */
  accountEmail?: string;
  /** A paid key's secret and the HTTP call to its provider (fakes; never a real key or call). */
  keySecret?: (slot: string) => Promise<string | undefined>;
  keyFetch?: FetchLike;
  /** Fixture rows written once the database is open. */
  seed?: (db: import('../../src/core/schema.js').DB) => void;
  /** Claude Code lists a replacement of Sonnet 5.5 (5.6) in its catalog. */
  claudeModels?: boolean;
  /** The server's own machine's room (none read by default). */
  room?: { memAvailFrac: number | null; swapUsedFrac: number | null; loadPerCpu: number | null };
};

/** A real plugin backend in the SDK's fake host; the pages talk to it through rpc. */
async function backend(opts: BackendOptions = {}) {
  const clock = new FakeClock(Date.now());
  // Cloudroom's GET /threads: ThreadResponse-shaped entries plus the picked model (domain/thread.ts threadListEntrySchema).
  const listed: Record<string, unknown>[] = [...(opts.listed ?? [])];
  const queued = new Set<string>();
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: {
        get: ({ threadId }) => {
          if (opts.removed?.has(threadId)) throw new Error('404 thread not found');
          const waiting = queued.has(threadId);
          const status = opts.threadStatus ?? (waiting ? 'idle' : 'active');
          return { ...makeThreadResponse({ id: threadId, status: status as 'idle' | 'active', queuedMessageCount: waiting ? 1 : 0, dispatchingMessageCount: 0 }), ...(opts.machine ? { environmentId: 'env-worker', projectId: 'project-worker' } : {}) };
        },
        experimental_listDescendants: ({threadIds}) => ({threads: threadIds.map(threadId => ({threadId, descendantIds: [...listed.filter(t => t.parentThreadId === threadId).map(t => String(t.id)), ...(opts.hiddenDescendants?.[threadId] ?? [])]}))}),
        archive: async (args) => { if (opts.actionDelayMs) await new Promise((r) => setTimeout(r, opts.actionDelayMs)); opts.actions?.push(['archive', args]); if (opts.keptLive) return { ok: true, archivedThreadIds: [], keptLiveThreadIds: [args.threadId] }; return { ok: true, archivedThreadIds: [args.threadId] }; },
        delete: async (args) => { if (opts.actionDelayMs) await new Promise((r) => setTimeout(r, opts.actionDelayMs)); opts.actions?.push(['delete', args]); if (opts.refuse) throw new Error('Cloudroom refused deletion'); return { ok: true }; },
        stop: () => ({ ok: true }),
        // Any move of a thread (model, provider or machine) goes through here: recorded, never applied.
        update: (args: unknown) => { opts.actions?.push(['update', args]); return { ok: true }; },
        retry: (args: unknown) => { opts.actions?.push(['retry', args]); return { ok: true } as never; },
        send: () => ({ ok: true }),
        getPluginMetadata: () => ({}),
        // Pages as Cloudroom's GET /threads does (parsePaginationQuery: limit and offset).
        list: (({ archived, limit, offset }: { archived?: boolean; limit?: number; offset?: number }) => {
          if (archived) return [];
          opts.beforeListPage?.(offset ?? 0, listed);
          return listed.slice(offset ?? 0, (offset ?? 0) + (limit ?? 50));
        }) as never,
        events: { list: (({ threadId, types }: { threadId: string; types?: readonly string[] }) => (types?.includes('system/error') ? (opts.errors?.[threadId] ?? []) : types?.includes('item/started') && types.includes('item/completed') ? (opts.activityReads?.push(threadId), opts.events?.[threadId] ?? []) : [])) as never },
      },
      hosts: {
        list: async () => { if (opts.hostsDelayMs) await new Promise((r) => setTimeout(r, opts.hostsDelayMs)); return Object.values(opts.hosts ?? {}); },
      },
      providers: {
        models: ({ hostId, providerId, environmentId, projectId }: { hostId?: string; providerId: string; environmentId?: string; projectId?: string }) => {
          if (hostId || environmentId) opts.catalogCalls?.push({ method: 'models', hostId, environmentId, providerId });
          const hostCfg = hostId ? opts.hostModels?.[hostId]?.[providerId] : undefined;
          if (hostCfg) return hostCfg;
          if (opts.machine && opts.envModelError && environmentId === 'env-worker')
            return { providers: [], models: [], selectedOnlyModels: [], modelLoadError: { providerId, code: 'timeout' } };
          if (opts.machine && environmentId === 'env-worker' && opts.envModels?.[providerId])
            return {
              providers: [{ id: providerId, available: true, ...(opts.envModes?.[providerId] ? { capabilities: { permissionModes: opts.envModes[providerId] } } : {}) }],
              modelLoadError: null,
              models: opts.envModels[providerId],
              selectedOnlyModels: [],
            };
          if (opts.machine && environmentId === 'env-worker' && projectId === 'project-worker')
            // Codex's real list there leaves codex-mini out; an empty list would prove nothing.
            return { providers: [{ id: providerId, available: true }], modelLoadError: null, models: providerId === 'gateway' ? [{ model: 'litellm/qwen', isDefault: true, routeProviderId: 'litellm' }] : providerId === 'codex' ? [{ model: 'gpt-6-astra', isDefault: true }] : [], selectedOnlyModels: [] };
          if (opts.catalogModels?.[providerId]) return { models: opts.catalogModels[providerId] };
          if (opts.claudeModels && providerId === 'claude-code')
            return { models: [{ model: 'claude-opus-5-5', displayName: 'Opus 5.5', contextWindow: 1_000_000 }, { model: 'claude-sonnet-5-6', displayName: 'Sonnet 5.6', contextWindow: 200_000 }, { model: 'claude-haiku-5-5', displayName: 'Haiku 5.5', contextWindow: 200_000 }] };
          if (providerId === 'codex')
            return { models: [
              { model: 'gpt-6-astra', displayName: '6.3-Astra', isDefault: true },
              { model: 'codex-mini', displayName: 'Codex Mini' },
            ] };
          if (opts.hermes && providerId === 'acp-hermes')
            return { models: [] };
          if (opts.harnesses && providerId === 'opencode')
            return { models: [{ model: 'opencode/flint-v1.1-free', displayName: 'Flint V1.1 Free' }] };
          if (opts.harnesses && providerId === 'acp-opencode')
            return { models: [{ model: 'lmstudio/qwen4-think', displayName: 'Qwen4 Think' }] };
          return { models: [] };
        },
        list: ({ hostId }: { hostId?: string } = {}) => {
          if (hostId) opts.catalogCalls?.push({ method: 'list', hostId });
          if (hostId && opts.hostProviders?.[hostId]) return opts.hostProviders[hostId]!;
          return opts.hermes
            ? [{ id: 'acp-hermes', displayName: 'Hermes', logoUrl: null, pluginId: 'provider-acp' }]
            : opts.harnesses
              ? [
                  { id: 'codex', displayName: 'Codex', logoUrl: '/logos/codex.svg', pluginId: 'provider-codex' },
                  { id: 'opencode', displayName: 'OpenCode', logoUrl: null, pluginId: 'provider-opencode' },
                  { id: 'acp-opencode', displayName: 'OpenCode', logoUrl: null, pluginId: 'provider-acp' },
                ]
              : [];
        },
      } as never,
      system: {
        providerStates: () => ({
          providers: [
            ...(opts.readyProviders ?? []).map((providerId) => ({ providerId, status: 'ready' })),
            { providerId: 'pi', status: 'ready' },
            { providerId: 'codex', status: 'ready' },
            ...(opts.hermes ? [{ providerId: 'acp-hermes', status: 'ready' }] : []),
            ...(opts.harnesses
              ? [
                  { providerId: 'opencode', status: 'ready' },
                  { providerId: 'acp-opencode', status: 'unknown' },
                ]
              : []),
          ],
        }),
        usageLimits: () => ({
          codex: {
            status: 'ok',
            accountEmail: opts.accountEmail ?? null,
            planLabel: null,
            windows: [
              { label: '5h', usedPercent: 20, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
              { label: 'weekly', usedPercent: 40, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
            ],
          },
        }),
      } as never,
    },
  });
  await createPlugin({ clock, complete: opts.complete ?? null, seedPolicies: TEST_POLICIES, hostRoom: opts.room ? async () => opts.room! : null, ...(opts.keySecret ? { keySecret: opts.keySecret } : {}), ...(opts.seed ? { seed: opts.seed } : {}), ...(opts.keyFetch ? { keyFetch: opts.keyFetch } : {}) })(host.bb);
  const hook = host.harness.registrations.hooks['message.dispatch']!;
  const dispatch = async (id: string, over: { parent?: string; origin?: string; title?: string; permissionMode?: 'accept-edits' | 'auto' | 'full'; host?: string } = {}) => {
    if (!listed.some((t) => t.id === id))
      listed.push({ ...makeThreadResponse({ id, title: over.title ?? `Thread ${id}`, status: 'active', providerId: 'opencode' }), parentThreadId: over.parent ?? null, model: 'qwen3-coder-30b' });
    const decision = await hook(
      makeMessageDispatchHookContext({
        thread: { id, title: over.title ?? `Thread ${id}`, parentThreadId: over.parent ?? null, originPluginId: over.origin ?? null },
        requestedExecution: { providerId: 'opencode', model: 'qwen3-coder-30b', ...(over.permissionMode ? { permissionMode: over.permissionMode } : {}) },
        parentThreadId: over.parent ?? null,
        originPluginId: over.origin ?? null,
        ...(over.host ? { host: makeHostResponse({ id: over.host }) } : {}),
      } as never),
    );
    if (decision.action === 'wait') queued.add(id);
    else queued.delete(id);
    return decision;
  };
  const methods = host.harness.registrations.rpcMethods;
  const rpc = Object.fromEntries(methods.map((m) => [m, (input: unknown) => host.harness.callRpc(m, input)])) as unknown as PluginRpcTestHandlers<typeof rpcContract>;
  return { host, clock, dispatch, rpc, listed };
}

async function readQuota(host: Awaited<ReturnType<typeof backend>>['host']) {
  const svc = host.harness.runService('control-loop');
  await new Promise((r) => setTimeout(r, 20));
  svc.controller.abort();
  await svc.done;
}

export { backend, readQuota };
export type Backend = Awaited<ReturnType<typeof backend>>;
