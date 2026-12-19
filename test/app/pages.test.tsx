// @vitest-environment jsdom
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from '@cloudroom-dev/plugin-sdk/testing';
import { loadPluginApp, renderSlot } from '@cloudroom-dev/plugin-sdk/testing/app';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VERSION } from '../../src/version.js';
import app, { parseRoute } from '../../app.js';
import { createPlugin, type rpcContract } from '../../server.js';
import type { PluginRpcTestHandlers } from '@cloudroom-dev/plugin-sdk/testing/app';
import { FakeClock } from '../helpers.js';
import type { Complete } from '../../src/core/ask.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

/** A real plugin backend in the SDK's fake host; the pages talk to it through rpc. */
async function backend(opts: { complete?: Complete | null; harnesses?: boolean; events?: Record<string, unknown[]> } = {}) {
  const clock = new FakeClock(Date.now());
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: {
        get: ({ threadId }) => makeThreadResponse({ id: threadId, status: 'active' }),
        stop: () => ({ ok: true }),
        send: () => ({ ok: true }),
        getPluginMetadata: () => ({}),
        events: { list: (({ threadId, types }: { threadId: string; types?: readonly string[] }) => (types?.includes('item/started') && types.includes('item/completed') ? (opts.events?.[threadId] ?? []) : [])) as never },
      },
      providers: {
        models: ({ providerId }: { providerId: string }) =>
          providerId === 'codex'
            ? {
                models: [
                  { model: 'gpt-6-astra', displayName: '6.3-Astra', isDefault: true },
                  { model: 'codex-mini', displayName: 'Codex Mini' },
                ],
              }
            : opts.harnesses && providerId === 'opencode'
              ? { models: [{ model: 'opencode/flint-v1.1-free', displayName: 'Flint V1.1 Free' }] }
              : opts.harnesses && providerId === 'acp-opencode'
                ? { models: [{ model: 'lmstudio/qwen4-think', displayName: 'Qwen4 Think' }] }
                : { models: [] },
        // Two harnesses Cloudroom names alike, and one (not ready) with no logo.
        list: () =>
          opts.harnesses
            ? [
                { id: 'codex', displayName: 'Codex', logoUrl: '/logos/codex.svg', pluginId: 'provider-codex' },
                { id: 'opencode', displayName: 'OpenCode', logoUrl: null, pluginId: 'provider-opencode' },
                { id: 'acp-opencode', displayName: 'OpenCode', logoUrl: null, pluginId: 'provider-acp' },
              ]
            : [],
      } as never,
      system: {
        providerStates: () => ({
          providers: [
            { providerId: 'pi', status: 'ready' },
            { providerId: 'codex', status: 'ready' },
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
            accountEmail: null,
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
  await createPlugin({ clock, complete: opts.complete ?? null, seedPolicies: TEST_POLICIES })(host.bb);
  const hook = host.harness.registrations.hooks['message.dispatch']!;
  const dispatch = (id: string, over: { parent?: string; origin?: string; title?: string } = {}) =>
    hook(
      makeMessageDispatchHookContext({
        thread: { id, title: over.title ?? `Thread ${id}`, parentThreadId: over.parent ?? null, originPluginId: over.origin ?? null },
        requestedExecution: { providerId: 'opencode', model: 'qwen3-coder-30b' },
        parentThreadId: over.parent ?? null,
        originPluginId: over.origin ?? null,
      }),
    );
  const methods = host.harness.registrations.rpcMethods;
  const rpc = Object.fromEntries(methods.map((m) => [m, (input: unknown) => host.harness.callRpc(m, input)])) as unknown as PluginRpcTestHandlers<typeof rpcContract>;
  return { host, clock, dispatch, rpc };
}

describe('app registration', () => {
  it('adds a nav panel and a settings section', async () => {
    const captured = await loadPluginApp(app);
    expect(captured.navPanels.map((p) => ({ id: p.id, path: p.path }))).toEqual([{ id: 'governor', path: 'governor' }]);
    expect(captured.settingsSections).toHaveLength(1);
  });
});

async function readQuota(host: Awaited<ReturnType<typeof backend>>['host']) {
  const svc = host.harness.runService('control-loop');
  await new Promise((r) => setTimeout(r, 20));
  svc.controller.abort();
  await svc.done;
}

async function open(subPath: string, b: Awaited<ReturnType<typeof backend>>) {
  const captured = await loadPluginApp(app);
  return renderSlot(captured.navPanels[0]!, { subPath }, { rpc: b.rpc, pluginId: 'usage-governor' });
}

describe('route parsing', () => {
  it('splits the tab, the rest and the query', () => {
    expect(parseRoute('threads/abc%20d')).toMatchObject({ tab: 'threads', rest: 'abc d' });
    expect(parseRoute('ask?q=why').params.get('q')).toBe('why');
    expect(parseRoute('logs?thread=t1').params.get('thread')).toBe('t1');
    expect(parseRoute('nonsense').tab).toBe('');
  });
});

describe('overview', () => {
  it('leads with what is running and waiting, shows the accounts, and links a waiting thread to its explanation', async () => {
    const b = await backend();
    for (const id of ['a', 'b', 'c', 'd']) {
      await b.dispatch(id, { parent: 'lead' });
      b.clock.advance(2000);
    }
    await b.dispatch('boss', { origin: 'director' });
    await readQuota(b.host);
    const view = await open('', b);
    await screen.findByTestId('optimus-overview');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toMatch(/4 threads running\. 1 is waiting\./);
    // Codex's account windows, read live, with a bar each.
    await waitFor(() => expect(screen.getByText('Codex this week')).toBeTruthy());
    expect(screen.getByText('Codex 5-hour window')).toBeTruthy();
    expect(screen.getAllByRole('img', { name: /Codex this week: 40% used/ }).length).toBe(1);
    // The local lane shows its slots, all four busy.
    expect(screen.getByRole('img', { name: '4 of 4 slots busy' })).toBeTruthy();
    // pi had no policy and got one by itself; nothing listed as not governed for it.
    expect(screen.getByText('Thread d')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Explain' }));
    expect(view.inspection.navigateCalls.at(-1)).toMatchObject({ method: 'toPluginPanel' });
    expect(JSON.stringify(view.inspection.navigateCalls.at(-1))).toContain('threads/d');
    // Every page ends with the QwickApps footer and the version.
    const footer = screen.getByRole('contentinfo', { name: 'About Optimus' });
    expect(footer.textContent).toContain(`v${VERSION}`);
    // Terms open inside Optimus, not on a website.
    fireEvent.click(within(footer).getByRole('button', { name: 'Terms' }));
    expect(JSON.stringify(view.inspection.navigateCalls.at(-1))).toContain('"terms"');
  });

  it('refreshes when the backend says something changed', async () => {
    const b = await backend();
    const view = await open('', b);
    await screen.findByTestId('optimus-overview');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toMatch(/Nothing is running/);
    await b.dispatch('late');
    await view.behavior.emitRealtime('changed', null);
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toMatch(/1 thread running/));
  });

  it('has one way into Ask, the button at the bottom right, which opens the panel on every page', async () => {
    const b = await backend();
    await open('', b);
    await screen.findByTestId('optimus-overview');
    expect(screen.queryByRole('tab', { name: 'Ask' })).toBeNull();
    // Raaj, Dec 19: the overview's own "Ask Optimus anything" box doubled the button. It's gone.
    expect(screen.queryByLabelText('Ask Optimus anything')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Ask Optimus' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Ask Optimus' }));
    const dock = await screen.findByRole('complementary', { name: 'Ask Optimus' });
    fireEvent.change(within(dock).getByLabelText('Message Optimus'), { target: { value: 'why so slow?' } });
    fireEvent.click(within(dock).getByRole('button', { name: 'Send' }));
    await within(dock).findByText('why so slow?');
    await within(dock).findByText(/threads are running/);
    fireEvent.click(within(dock).getByRole('button', { name: 'Close Ask Optimus' }));
    expect(screen.queryByRole('complementary', { name: 'Ask Optimus' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Ask Optimus' })).toBeTruthy();
  });
});

describe('threads', () => {
  it('explains why a thread waits and changes its priority, which History can undo', async () => {
    const b = await backend();
    for (const id of ['a', 'b', 'c', 'd']) {
      await b.dispatch(id, { parent: 'lead' });
      b.clock.advance(2000);
    }
    const view = await open('threads/d', b);
    await screen.findByTestId('optimus-threads');
    // The heading names the thread; the sentence under it says why it waits.
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Thread d' })).toBeTruthy());
    expect(screen.getByText(/shared slots|slots/i, { selector: '.op-lead' })).toBeTruthy();
    // A list line in plain words, not policy and priority names.
    expect(screen.getAllByText(/^Waiting (a moment|\d+ min) for room/).length).toBeGreaterThan(0);
    expect(screen.getByText('What you can do')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Priority'), { target: { value: '0' } });
    await waitFor(() => expect(view.inspection.rpcCalls.some((c) => c.method === 'changes.apply')).toBe(true));
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Priority is Urgent now/));
    const changes = (await b.host.harness.callRpc('changes.list', {})) as { changes: { id: number; title: string; canUndo: boolean }[] };
    expect(changes.changes[0]).toMatchObject({ title: 'Thread d: priority Urgent', canUndo: true });
    await b.host.harness.callRpc('changes.undo', { id: changes.changes[0]!.id });
    const ex = (await b.host.harness.callRpc('threads.explain', { threadId: 'd' })) as { priority: number };
    expect(ex.priority).toBe(2);
  });

  it('keeps a long first message out of the title, and says plainly what each thread is doing (Raaj, Dec 19)', async () => {
    const b = await backend();
    const long =
      'Hi Claude, can you look at the failing CI on the governor repo and fix the flaky delivery test? It fails about one in five runs, and the log is attached below with the full trace.';
    await b.dispatch('long', { title: long });
    await open('threads/long', b);
    await screen.findByTestId('optimus-threads');
    const heading = await screen.findByRole('heading', { level: 2, name: /^Can you look at the failing CI/ });
    expect(heading.textContent!.length).toBeLessThanOrEqual(65);
    expect(screen.getByText('What it was asked')).toBeTruthy();
    expect(screen.getByText(long)).toBeTruthy();
    // The list: the short title and one plain line, no policy or priority jargon.
    const row = screen.getByRole('button', { name: /^Can you look at the failing CI/ });
    expect(row.textContent).toMatch(/Working on .+ for (a moment|\d+ min)/);
    expect(row.textContent).not.toMatch(/priority/);
  });
});

describe('live threads (Raaj, Dec 19: "a live view of the thread\'s activity, with the option to go to the thread")', () => {
  it("shows what each thread is doing now, its plan step and last words, and opens the thread", async () => {
    const t = Date.now();
    const item = (type: string, seq: number, data: Record<string, unknown>) => ({ type, seq, createdAt: t - 90_000 + seq, data: { item: data } });
    const events = {
      w: [
        item('item/completed', 1, { type: 'agentMessage', id: 'm1', text: "I've found the flaky test.\nNext I'll fix the parser." }),
        item('item/started', 2, { type: 'planSteps', id: 'p', steps: [{ step: 'Find the flaky test', status: 'completed' }, { step: 'Fix the parser', status: 'active' }, { step: 'Open a PR', status: 'pending' }] }),
        item('item/started', 3, { type: 'commandExecution', id: 'c1', command: 'npx vitest run test/parser.test.ts', cwd: '/repo' }),
      ],
    };
    const b = await backend({ events });
    await b.dispatch('w', { title: 'Fix the flaky delivery test' });
    const view = await open('threads/w', b);
    await screen.findByTestId('optimus-threads');
    const list = screen.getByRole('list', { name: 'Threads, live' });
    await within(list).findByText(/^Running tests · (a moment|\d+ min)$/);
    expect(within(list).getByText('Step 2 of 3: Fix the parser')).toBeTruthy();
    // The thread's page: the same, its last words, and a way into the thread itself.
    await screen.findByText("“I've found the flaky test.”");
    fireEvent.click(screen.getByRole('button', { name: 'Open thread' }));
    fireEvent.click(within(list).getByRole('button', { name: 'Open Fix the flaky delivery test' }));
    expect(view.inspection.navigateCalls.filter((c) => c.method === 'toThread')).toEqual([
      { method: 'toThread', threadId: 'w' },
      { method: 'toThread', threadId: 'w' },
    ]);
  });
});

describe('ask', () => {
  it('shows a proposed change with its forecast, applies it, and History undoes it', async () => {
    const complete: Complete = async () => ({
      reply: 'I can do that by keeping more of each window back.',
      threadId: null,
      change: { title: 'Be more careful', tradeoff: 'Background work waits a little more.', ops: [{ kind: 'settings', json: '{"patch":{"pace_reserve_pct":25}}' }] },
    });
    const b = await backend({ complete });
    await open('presets', b);
    await screen.findByTestId('optimus-presets');
    fireEvent.click(screen.getByRole('button', { name: 'Ask Optimus' }));
    const dock = await screen.findByRole('complementary', { name: 'Ask Optimus' });
    fireEvent.change(within(dock).getByLabelText('Message Optimus'), { target: { value: 'Be more careful with Claude' } });
    fireEvent.click(within(dock).getByRole('button', { name: 'Send' }));
    await screen.findByText('I can do that by keeping more of each window back.');
    expect(screen.getByText('How hard to use each account')).toBeTruthy();
    expect(screen.getByText('Careful (ends near 75%)')).toBeTruthy();
    expect(screen.getByText('Background work waits a little more.')).toBeTruthy();
    // Nothing applies until Apply.
    expect(((await b.host.harness.callRpc('settings.get')) as { settings: { pace_reserve_pct: number } }).settings.pace_reserve_pct).toBe(10);
    fireEvent.click(screen.getByRole('button', { name: 'Apply change' }));
    await waitFor(async () => expect(((await b.host.harness.callRpc('settings.get')) as { settings: { pace_reserve_pct: number } }).settings.pace_reserve_pct).toBe(25));
    cleanup();
    await open('history', b);
    await screen.findByText('Be more careful');
    expect(screen.getByText('You, from Ask')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(async () => expect(((await b.host.harness.callRpc('settings.get')) as { settings: { pace_reserve_pct: number } }).settings.pace_reserve_pct).toBe(10));
  });

  it('answers from the governor alone when the model cannot be reached', async () => {
    const b = await backend({ complete: async () => Promise.reject(new Error('rate_limited')) });
    await open('ask?q=what%20is%20running', b);
    // A link only fills the box: you send it.
    const box = (await screen.findByRole('textbox', { name: 'Message Optimus' })) as HTMLTextAreaElement;
    await waitFor(() => expect(box.value).toBe('what is running'));
    expect(screen.queryByText(/threads are running and 0 waiting/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText(/threads are running and 0 waiting/);
    expect(screen.getByText(/couldn't answer \(rate_limited\)/)).toBeTruthy();
  });
});

describe('terms and privacy', () => {
  it('shows them inside Optimus, from the footer or a link', async () => {
    const b = await backend();
    const view = await open('privacy', b);
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Optimus Privacy Policy');
    expect(screen.getByText(/does not receive your data/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Back to Optimus/ }));
    expect(JSON.stringify(view.inspection.navigateCalls.at(-1))).toContain('"subPath":""');
  });
});

describe('presets', () => {
  it('lists presets with their models and saves an edit through History', async () => {
    const b = await backend();
    await open('presets', b);
    await screen.findByTestId('optimus-presets');
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Smart' })).toBeTruthy());
    fireEvent.click(within(screen.getByRole('heading', { level: 2, name: 'Smart' }).closest('article')!).getByText('Edit'));
    fireEvent.change(screen.getByDisplayValue('Smart'), { target: { value: 'Clever' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save preset' }));
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Clever' })).toBeTruthy());
    const changes = (await b.host.harness.callRpc('changes.list', {})) as { changes: { title: string }[] };
    expect(changes.changes[0]!.title).toBe('Changed preset Clever');
  });
});

describe('model picker', () => {
  it("adds a model from a provider tab and by search, like Cloudroom's own picker", async () => {
    const b = await backend();
    await readQuota(b.host);
    await open('presets', b);
    await screen.findByTestId('optimus-presets');
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Average' })).toBeTruthy());
    fireEvent.click(within(screen.getByRole('heading', { level: 2, name: 'Average' }).closest('article')!).getByText('Edit'));
    fireEvent.click(screen.getByRole('button', { name: '+ Add models' }));
    const picker = await screen.findByRole('dialog', { name: 'Pick models' });
    expect(
      within(picker)
        .getAllByRole('tab')
        .map((t) => t.getAttribute('aria-label')),
    ).toContain('Codex');
    // Models are added in Cloudroom itself, so there's no typed Add row.
    expect(within(picker).queryByLabelText(/provider:model/)).toBeNull();
    expect(within(picker).queryByRole('button', { name: 'Add' })).toBeNull();
    fireEvent.change(within(picker).getByLabelText('Search models'), { target: { value: 'codex-mini' } });
    fireEvent.click(await within(picker).findByRole('option', { name: /Codex Mini/ }));
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Save preset' }));
    await waitFor(async () => {
      const list = (await b.host.harness.callRpc('presets.list')) as { presets: { id: string; lanes: string }[] };
      expect(list.presets.find((p) => p.id === 'average')!.lanes).toContain('codex:codex-mini');
    });
  });
});

describe('model picker tabs (Raaj, Dec 19)', () => {
  it('shows each provider by its mark, tells apart two alike with a chip, and lists a harness that is not ready yet', async () => {
    const b = await backend({ harnesses: true });
    await readQuota(b.host);
    await open('presets', b);
    await screen.findByTestId('optimus-presets');
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Average' })).toBeTruthy());
    fireEvent.click(within(screen.getByRole('heading', { level: 2, name: 'Average' }).closest('article')!).getByText('Edit'));
    fireEvent.click(screen.getByRole('button', { name: '+ Add models' }));
    const picker = await screen.findByRole('dialog', { name: 'Pick models' });
    const tabs = within(picker).getAllByRole('tab');
    expect(tabs.map((t) => t.getAttribute('aria-label'))).toEqual(expect.arrayContaining(['Codex', 'OpenCode · Built-in', 'OpenCode · ACP (not ready)']));
    // Cloudroom draws each mark itself (its logo as a mask in the text colour), as its own picker does.
    expect(picker.querySelector('[data-provider-id="codex"]')!.getAttribute('data-provider-logo')).toBe('/logos/codex.svg');
    // No Done button; a way to Cloudroom's Settings → Agents instead, from the foot and from "+".
    expect(within(picker).queryByRole('button', { name: 'Done' })).toBeNull();
    expect(within(picker).getByRole('button', { name: 'Connect agent' })).toBeTruthy();
    const acp = tabs.find((t) => t.getAttribute('aria-label') === 'OpenCode · ACP (not ready)')!;
    expect(acp.className).toContain('op-picker-tab-off');
    fireEvent.click(acp);
    expect(await within(picker).findByRole('option', { name: /Qwen4 Think/ })).toBeTruthy();
    expect(within(picker).getByText(/isn't ready in Cloudroom yet/)).toBeTruthy();
    fireEvent.click(within(picker).getByRole('button', { name: 'Manage agents in Settings' }));
    expect(window.location.pathname).toBe('/settings/providers');
    expect(screen.queryByRole('dialog', { name: 'Pick models' })).toBeNull();
  });
});

describe('settings', () => {
  it('asks where each model source is spent, not which account a harness uses', async () => {
    const b = await backend();
    await b.host.harness.callRpc('changes.apply', { title: 'x', ops: [{ kind: 'source', id: 'anthropic', sourceKind: 'unknown' }] });
    await open('settings', b);
    await screen.findByTestId('optimus-settings');
    expect(screen.queryByText(/Say which account/)).toBeNull();
    const select = await screen.findByLabelText('Where Anthropic is spent');
    fireEvent.change(select, { target: { value: 'account:claude-code' } });
    await waitFor(async () => {
      const r = (await b.host.harness.callRpc('sources.list')) as { sources: { source: { id: string; kind: string; quota_provider: string | null } }[] };
      expect(r.sources.find((x) => x.source.id === 'anthropic')!.source).toMatchObject({ kind: 'account', quota_provider: 'claude-code' });
    });
  });

  it('sets how hard to use each account', async () => {
    const b = await backend();
    await open('settings', b);
    await screen.findByTestId('optimus-settings');
    fireEvent.click(screen.getByRole('radio', { name: /Careful/ }));
    await waitFor(async () => expect(((await b.host.harness.callRpc('settings.get')) as { settings: { pace_reserve_pct: number } }).settings.pace_reserve_pct).toBe(25));
    await waitFor(() => expect(screen.getByRole('radio', { name: /Careful/ }).getAttribute('aria-checked')).toBe('true'));
  });

  it("opens Cloudroom's settings section with the product header and a short footer", async () => {
    const b = await backend();
    const captured = await loadPluginApp(app);
    const view = renderSlot(captured.settingsSections[0]!, {}, { rpc: b.rpc, pluginId: 'usage-governor' });
    await screen.findByTestId('optimus-settings');
    // The same head as Wall-E's: a way to the full page, and what happens to changes.
    expect(screen.getByText('Every change can be undone in History')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open Optimus' }));
    expect(view.inspection.navigateCalls.at(-1)).toMatchObject({ method: 'toPluginPanel' });
    expect(screen.getByText(`v${VERSION}`, { selector: '.qa-product-name .qa-version' })).toBeTruthy();
    expect(screen.getByText('by QwickApps')).toBeTruthy();
    expect(screen.getByRole('contentinfo', { name: 'About Optimus' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Accounts' })).toBeTruthy();
  });
});

describe('logs', () => {
  it('filters, and adds new events live', async () => {
    const b = await backend();
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      await b.dispatch(id, { parent: 'lead' });
      b.clock.advance(2000);
    }
    const view = await open('logs', b);
    await screen.findByTestId('optimus-logs');
    await waitFor(() => expect(screen.getAllByText('Started').length).toBe(3));
    expect(screen.getAllByText('Waiting').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Waits' }));
    await waitFor(() => expect(screen.queryAllByText('Started').length).toBe(0));
    fireEvent.click(screen.getByRole('button', { name: 'Everything' }));
    await waitFor(() => expect(screen.getAllByText('Started').length).toBe(3));
    await b.rpc['settings.update']({ hold_new_work: true } as never);
    await view.behavior.emitRealtime('event', { id: 0, kind: 'change_applied' });
    await waitFor(() => expect(screen.getAllByText('Change applied').length).toBe(1));
    expect(screen.getByText(/Showing 1–/)).toBeTruthy();
  });
});
describe('settings page', () => {
  it('saves a policy change and shows a validation error from the backend', async () => {
    const { rpc, host } = await backend();
    const captured = await loadPluginApp(app);
    renderSlot(captured.navPanels[0]!, { subPath: 'settings' }, { rpc, pluginId: 'usage-governor' });
    await screen.findByTestId('governor-settings');
    const form = document.querySelector('form[data-form="policy-local-qwen"]') as HTMLFormElement;
    const max = form.querySelector('input[name="max_concurrent"]') as HTMLInputElement;
    fireEvent.change(max, { target: { value: '6' } });
    fireEvent.submit(form);
    await waitFor(() => expect(within(form).getByRole('status').textContent).toBe('Saved'));
    const list = (await host.harness.callRpc('policies.list')) as { policies: { id: string; max_concurrent: number }[] };
    expect(list.policies.find((p) => p.id === 'local-qwen')!.max_concurrent).toBe(6);

    const reserved = form.querySelector('input[name="reserved_slots"]') as HTMLInputElement;
    fireEvent.change(reserved, { target: { value: '9' } });
    fireEvent.submit(form);
    await waitFor(() => expect(within(form).getByRole('status').textContent).toMatch(/reserved_slots/));
  });

  it('adds and deletes a policy', async () => {
    const { rpc, host } = await backend();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const captured = await loadPluginApp(app);
    renderSlot(captured.navPanels[0]!, { subPath: 'settings' }, { rpc, pluginId: 'usage-governor' });
    await screen.findByTestId('governor-settings');
    const form = document.querySelector('form[data-form="new-policy"]') as HTMLFormElement;
    const set = (name: string, value: string) => fireEvent.change(form.querySelector(`input[name="${name}"]`)!, { target: { value } });
    set('id', 'gpt5');
    set('display_name', 'GPT-5');
    set('provider', 'codex');
    set('model_pattern', 'gpt-5*');
    fireEvent.submit(form);
    await waitFor(async () => {
      const list = (await host.harness.callRpc('policies.list')) as { policies: { id: string }[] };
      expect(list.policies.map((p) => p.id)).toContain('gpt5');
    });
    const gptForm = await waitFor(() => document.querySelector('form[data-form="policy-gpt5"]') as HTMLFormElement);
    fireEvent.click(within(gptForm).getByText('Delete'));
    await waitFor(async () => {
      const list = (await host.harness.callRpc('policies.list')) as { policies: { id: string }[] };
      expect(list.policies.map((p) => p.id)).not.toContain('gpt5');
    });
  });

  it('saves global settings unchanged, then a change', async () => {
    const { rpc, host } = await backend();
    const captured = await loadPluginApp(app);
    renderSlot(captured.navPanels[0]!, { subPath: 'settings' }, { rpc, pluginId: 'usage-governor' });
    await screen.findByTestId('governor-settings');
    const form = document.querySelector('form[data-form="global-settings"]') as HTMLFormElement;
    fireEvent.submit(form);
    await waitFor(() => expect(within(form).getByRole('status').textContent).toBe('Nothing changed'));
    fireEvent.click(form.querySelector('input[name="preemption_enabled"]')!);
    fireEvent.submit(form);
    await waitFor(async () => {
      const s = (await host.harness.callRpc('settings.get')) as { settings: { preemption_enabled: boolean } };
      expect(s.settings.preemption_enabled).toBe(false);
    });
  });
});

// Raaj, Dec 19: "how come you are not checking these things using accessibility check in the unit
// tests/e2e validations?" Every page, light and dark, goes through axe (WCAG 2.1 A and AA). jsdom
// has no layout, so colour contrast is checked here from the theme tokens (test/a11y/contrast.test.ts)
// and in a real browser by test/e2e/a11y.e2e.mjs, which audits the pages these tests save when
// A11Y_SNAPSHOT_DIR is set.
describe('accessibility (axe, WCAG 2.1 AA)', () => {
  const PAGES: [string, string, ((b: Awaited<ReturnType<typeof backend>>) => Promise<void>)?][] = [
    ['overview', ''],
    ['threads', 'threads/d'],
    ['thread-live', 'threads/a'],
    ['presets', 'presets'],
    [
      'model-picker',
      'presets',
      async () => {
        await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Average' })).toBeTruthy());
        fireEvent.click(within(screen.getByRole('heading', { level: 2, name: 'Average' }).closest('article')!).getByText('Edit'));
        fireEvent.click(screen.getByRole('button', { name: '+ Add models' }));
        await screen.findByRole('dialog', { name: 'Pick models' });
      },
    ],
    [
      'ask',
      '',
      async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Ask Optimus' }));
        await screen.findByRole('complementary', { name: 'Ask Optimus' });
      },
    ],
    ['settings', 'settings'],
    ['history', 'history'],
    ['logs', 'logs'],
    ['terms', 'terms'],
  ];
  afterEach(() => document.documentElement.classList.remove('dark'));
  // axe asks a canvas whether text is an icon font; jsdom has none, which only means "no".
  beforeEach(() => void vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null));

  for (const theme of ['light', 'dark'] as const) {
    for (const [name, path, then] of PAGES) {
      it(`${name} (${theme}) has no WCAG A or AA violations`, async () => {
        const axe = (await import('axe-core')).default;
        if (theme === 'dark') document.documentElement.classList.add('dark');
        const now = Date.now();
        const events = {
          a: [
            { type: 'item/completed', seq: 1, createdAt: now - 5000, data: { item: { type: 'agentMessage', id: 'm', text: 'Found it.' } } },
            { type: 'item/started', seq: 2, createdAt: now - 4000, data: { item: { type: 'planSteps', id: 'p', steps: [{ step: 'Read', status: 'completed' }, { step: 'Fix', status: 'active' }] } } },
            { type: 'item/started', seq: 3, createdAt: now - 3000, data: { item: { type: 'commandExecution', id: 'c', command: 'npm test', cwd: '/r' } } },
          ],
        };
        const b = await backend({ harnesses: true, events });
        for (const id of ['a', 'b', 'c', 'd']) await b.dispatch(id, { parent: 'lead' });
        await readQuota(b.host);
        await open(path, b);
        const root = await screen.findByTestId('optimus');
        await waitFor(() => expect(root.getAttribute('data-op-theme')).toBe(theme));
        await waitFor(() => expect(root.querySelector('.op-skeleton, [aria-busy="true"]')).toBeNull());
        await then?.(b);
        const result = await axe.run(root, {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
          // No layout in jsdom: contrast is checked from the tokens and in Chromium.
          rules: { 'color-contrast': { enabled: false } },
        });
        await saveSnapshot(`${name}-${theme}`, theme);
        expect(result.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`)).toEqual([]);
      });
    }
  }
});

/** Save the rendered page with its styles, for the real-browser audit (test/e2e/a11y.e2e.mjs). */
async function saveSnapshot(name: string, theme: 'light' | 'dark') {
  const dir = process.env.A11Y_SNAPSHOT_DIR;
  if (!dir) return;
  const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
  const read = (p: string) => readFileSync(`${process.cwd()}/${p}`, 'utf8');
  const styles = ['app.css', 'src/ui/ask/ask-dock.css', 'src/ui/brand/brand.css'].map(read).join('\n');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    `${dir}/${name}.html`,
    // The page behind the plugin is Cloudroom's, light or dark like the theme it picked.
    `<!doctype html><html lang="en" class="${theme}"><head><meta charset="utf-8"><title>Optimus ${name}</title><style>${styles}</style></head><body style="margin:0;background:${theme === 'dark' ? '#141416' : '#f6f6f3'}">${document.body.innerHTML}</body></html>`,
  );
}
