// @vitest-environment jsdom
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from '@cloudroom-dev/plugin-sdk/testing';
import { loadPluginApp, renderSlot } from '@cloudroom-dev/plugin-sdk/testing/app';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../../app.js';
import { createPlugin, type rpcContract } from '../../server.js';
import type { PluginRpcTestHandlers } from '@cloudroom-dev/plugin-sdk/testing/app';
import { FakeClock } from '../helpers.js';

afterEach(() => cleanup());

/** A real plugin backend in the SDK's fake host; the pages talk to it through rpc. */
async function backend() {
  const clock = new FakeClock(Date.now());
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: {
        get: ({ threadId }) => makeThreadResponse({ id: threadId, status: 'active' }),
        stop: () => ({ ok: true }),
        send: () => ({ ok: true }),
        getPluginMetadata: () => ({}),
        events: { list: () => [] },
      },
      system: {
        providerStates: () => ({ providers: [{ providerId: 'pi', status: 'ready' }, { providerId: 'codex', status: 'ready' }] }),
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
  // The heartbeat never reaches the network in tests.
  await createPlugin({ clock, fetch: async () => ({ ok: true, status: 200 }) })(host.bb);
  const hook = host.harness.registrations.hooks['message.dispatch']!;
  const dispatch = (id: string, over: { parent?: string; origin?: string } = {}) =>
    hook(
      makeMessageDispatchHookContext({
        thread: { id, title: `Thread ${id}`, parentThreadId: over.parent ?? null, originPluginId: over.origin ?? null },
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

describe('dashboard', () => {
  it('shows slots, the P0 reserve, running and held threads with reasons', async () => {
    const { dispatch, clock, rpc } = await backend();
    for (const id of ['a', 'b', 'c', 'd']) {
      await dispatch(id, { parent: 'lead' });
      clock.advance(2000);
    }
    await dispatch('boss', { origin: 'director' });

    const captured = await loadPluginApp(app);
    const view = renderSlot(captured.navPanels[0]!, { subPath: '' }, { rpc, pluginId: 'usage-governor' });
    const card = await screen.findByTestId('policy-card-local-qwen');
    const slots = card.querySelectorAll('[data-slot]');
    expect(slots).toHaveLength(4);
    expect([...slots].map((s) => s.getAttribute('data-slot')).sort()).toEqual(['p0', 'p2', 'p2', 'p2']);
    expect(card.querySelectorAll('[data-reserved="yes"]').length).toBe(1);
    expect(within(card).getByTestId('hold-reason').textContent).toMatch(/4 of 4 threads running/);

    const running = screen.getByTestId('governor-running');
    expect(within(running).getByText('Thread boss')).toBeTruthy();
    const held = screen.getByTestId('governor-held');
    expect(within(held).getByText('Thread d')).toBeTruthy();
    expect(held.textContent).toMatch(/shared slots/);

    // Clicking a thread opens it in Cloudroom.
    fireEvent.click(within(running).getByText('Thread boss'));
    expect(view.inspection.navigateCalls.at(-1)).toMatchObject({ method: 'toThread' });

    // Changing a tier calls the backend.
    fireEvent.change(within(held).getByLabelText('Tier for Thread d'), { target: { value: '0' } });
    await waitFor(() => expect(view.inspection.rpcCalls.some((c) => c.method === 'threads.setPriority')).toBe(true));
  });

  it('refreshes when the backend says something changed', async () => {
    const { dispatch, rpc } = await backend();
    const captured = await loadPluginApp(app);
    const view = renderSlot(captured.navPanels[0]!, { subPath: '' }, { rpc, pluginId: 'usage-governor' });
    await screen.findByTestId('policy-card-local-qwen');
    await dispatch('late');
    await view.behavior.emitRealtime('changed', null);
    await waitFor(() => expect(within(screen.getByTestId('governor-running')).getByText('Thread late')).toBeTruthy());
  });
});

describe('dashboard budget and coverage', () => {
  it('shows account usage windows, the fallback note, the start-gate note and ungoverned providers', async () => {
    const { rpc, host } = await backend();
    const svc = host.harness.runService('control-loop');
    await new Promise((r) => setTimeout(r, 20));
    svc.controller.abort();
    await svc.done;
    const captured = await loadPluginApp(app);
    renderSlot(captured.navPanels[0]!, { subPath: '' }, { rpc, pluginId: 'usage-governor' });
    const codex = await screen.findByTestId('policy-card-codex');
    const windows = within(codex).getByTestId('quota-windows');
    expect(windows.querySelector('[data-window="5h"]')!.textContent).toMatch(/5h: 20\.0%/);
    expect(windows.querySelector('[data-window="weekly"]')!.textContent).toMatch(/weekly: 40\.0%/);
    expect(within(codex).getByText(/Account usage/)).toBeTruthy();
    // The tightest window's pace line: the weekly one, a day before its reset (day 7 allows 90%).
    expect(within(codex).getByTestId('pace-line').textContent).toMatch(/Pace line \(codex 5h\)|Pace line \(codex weekly\)/);
    const claude = screen.getByTestId('policy-card-claude-code');
    expect(within(claude).getByTestId('budget-note').textContent).toMatch(/new work follows the token budget and nothing running is stopped/);
    // pi had no policy: the governor added one by itself.
    expect(screen.getByTestId('policy-card-auto-pi')).toBeTruthy();
    expect(screen.getByText(/not cut short/)).toBeTruthy();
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
    await waitFor(() => expect(within(form).getByRole('status').textContent).toBe('Saved'));
    fireEvent.click(form.querySelector('input[name="preemption_enabled"]')!);
    fireEvent.submit(form);
    await waitFor(async () => {
      const s = (await host.harness.callRpc('settings.get')) as { settings: { preemption_enabled: boolean } };
      expect(s.settings.preemption_enabled).toBe(false);
    });
  });
});

describe('heartbeat on the pages', () => {
  it('shows the heartbeat as off on the dashboard, then sets the URL in settings without ever showing it', async () => {
    const { rpc, host } = await backend();
    const captured = await loadPluginApp(app);
    renderSlot(captured.navPanels[0]!, { subPath: '' }, { rpc, pluginId: 'usage-governor' });
    expect((await screen.findByTestId('heartbeat')).textContent).toMatch(/Heartbeat: off/);
    cleanup();

    renderSlot(captured.navPanels[0]!, { subPath: 'settings' }, { rpc, pluginId: 'usage-governor' });
    await screen.findByTestId('governor-settings');
    expect(screen.getByTestId('heartbeat-url-state').textContent).toBe('not set');
    const form = document.querySelector('form[data-form="heartbeat-url"]') as HTMLFormElement;
    const field = form.querySelector('input[name="heartbeat_url"]') as HTMLInputElement;
    expect(field.type).toBe('password');

    fireEvent.change(field, { target: { value: 'http://kuma.example/api/push/pageToken55' } });
    fireEvent.submit(form);
    await waitFor(() => expect(within(form).getByRole('status').textContent).toMatch(/https/));
    expect(screen.getByTestId('heartbeat-url-state').textContent).toBe('not set');

    fireEvent.change(field, { target: { value: 'https://kuma.example/api/push/pageToken55' } });
    fireEvent.submit(form);
    await waitFor(() => expect(within(form).getByRole('status').textContent).toBe('Saved'));
    expect(screen.getByTestId('heartbeat-url-state').textContent).toBe('set');
    expect(field.value).toBe('');
    expect(document.body.innerHTML).not.toContain('pageToken55');
    expect(await host.harness.callRpc('settings.get')).toMatchObject({ heartbeatUrlSet: true });

    fireEvent.click(within(form).getByText('Clear'));
    await waitFor(() => expect(screen.getByTestId('heartbeat-url-state').textContent).toBe('not set'));
  });

  it('shows the last ping on the dashboard', async () => {
    const { rpc, host } = await backend();
    await host.harness.callRpc('heartbeat.set', { url: 'https://kuma.example/api/push/dashToken66' });
    const svc = host.harness.runService('control-loop');
    await new Promise((r) => setTimeout(r, 20));
    svc.controller.abort();
    await svc.done;
    await new Promise((r) => setTimeout(r, 0));
    const captured = await loadPluginApp(app);
    renderSlot(captured.navPanels[0]!, { subPath: '' }, { rpc, pluginId: 'usage-governor' });
    const line = await screen.findByTestId('heartbeat');
    expect(line.textContent).toMatch(/every 60 s/);
    expect(document.body.innerHTML).not.toContain('dashToken66');
  });
});

