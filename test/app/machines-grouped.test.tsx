// @vitest-environment jsdom
// #24: the Machines page groups a machine's models by harness, with harness and availability
// filters and a search that combine and clear. A harness whose list failed shows once, with what to
// do on that machine: set it up or sign in (guidance only: Optimus installs, signs in and changes
// nothing by itself), check again (a read), or ask. Ask gets the same guidance.
import { makeHostResponse } from '@cloudroom-dev/plugin-sdk/testing';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { WRITE_RPCS } from '../../server.js';
import { machineSummary, type MachineCatalog } from '../../src/core/machines.js';
import { backend, open } from './backend.js';

afterEach(() => cleanup());

const ok = (id: string, models: { model: string; displayName: string }[]) => ({
  providers: [{ id, available: true, capabilities: { modelCatalogScope: 'host' } }],
  models,
  selectedOnlyModels: [],
  modelLoadError: null,
});
const failed = (id: string, code: string) => ({ providers: [], models: [], selectedOnlyModels: [], modelLoadError: { providerId: id, code } });

/** Anonymized: Machine A has Claude, Codex and a gateway, and Hermes isn't installed; on Machine B Codex needs signing in. */
const fleet = () =>
  backend({
    hosts: { a: makeHostResponse({ id: 'host-a', name: 'Machine A' }), b: makeHostResponse({ id: 'host-b', name: 'Machine B' }) },
    hostProviders: {
      'host-a': [{ id: 'claude-code', displayName: 'Claude Code' }, { id: 'codex', displayName: 'Codex' }, { id: 'acp-hermes', displayName: 'Hermes' }, { id: 'gateway', displayName: 'Team gateway' }],
      'host-b': [{ id: 'codex', displayName: 'Codex' }, { id: 'acp-hermes', displayName: 'Hermes' }],
    },
    hostModels: {
      'host-a': {
        'claude-code': ok('claude-code', [{ model: 'claude-opus', displayName: 'Opus' }, { model: 'claude-sonnet', displayName: 'Sonnet' }]),
        codex: ok('codex', [{ model: 'gpt-6-astra', displayName: 'Astra' }, { model: 'codex-mini', displayName: 'Codex Mini' }]),
        'acp-hermes': failed('acp-hermes', 'missing_executable'),
        gateway: ok('gateway', [{ model: 'team/coder', displayName: 'Team Coder' }]),
      },
      'host-b': { codex: failed('codex', 'auth_required'), 'acp-hermes': ok('acp-hermes', [{ model: 'custom:qwen4-think', displayName: 'Qwen4 Think' }]) },
    },
  });
const groups = () =>
  screen
    .queryAllByRole('list', { name: /on Machine A$/ })
    .map((l) => l.getAttribute('aria-label'))
    .filter((n) => !n!.startsWith('Harnesses that need attention'));

describe('Machines grouped (#24)', () => {
  it("groups the machine's models by harness", async () => {
    await open('machines/host-a', await fleet());
    await screen.findByRole('list', { name: 'Codex on Machine A' });
    expect(groups()).toEqual(['Claude Code on Machine A', 'Codex on Machine A', 'Team gateway on Machine A']);
  });

  it('has a Pi filter of its own, so Pi is not buried under Others', async () => {
    const b = await backend({
      hosts: { a: makeHostResponse({ id: 'host-a', name: 'Machine A' }) },
      hostProviders: { 'host-a': [{ id: 'codex', displayName: 'Codex' }, { id: 'pi', displayName: 'Pi' }, { id: 'gateway', displayName: 'Team gateway' }] },
      hostModels: {
        'host-a': {
          codex: ok('codex', [{ model: 'gpt-6-astra', displayName: 'Astra' }]),
          pi: ok('pi', [{ model: 'openrouter/acme/big', displayName: 'Big' }, { model: 'openrouter/acme/small:free', displayName: 'Small (free)' }, { model: 'openrouter/openrouter/free', displayName: 'Free Models Router' }]),
          gateway: ok('gateway', [{ model: 'team/coder', displayName: 'Team Coder' }]),
        },
      },
    });
    await open('machines/host-a', b);
    await screen.findByRole('list', { name: 'Pi on Machine A' });
    const harness = within(screen.getByRole('group', { name: 'Harness' }));
    expect(harness.getAllByRole('radio').map((r) => (r as HTMLInputElement).parentElement?.textContent)).toEqual(['All', 'Claude', 'Codex', 'Hermes', 'Pi', 'Others']);
    fireEvent.click(harness.getByRole('radio', { name: 'Pi' }));
    expect(groups()).toEqual(['Pi on Machine A']);
    expect(within(screen.getByRole('list', { name: 'Pi on Machine A' })).getAllByRole('listitem')).toHaveLength(3);
    fireEvent.click(harness.getByRole('radio', { name: 'Others' }));
    expect(groups()).toEqual(['Team gateway on Machine A']);
  });

  it('combines the harness and availability filters with search, and clears them', async () => {
    await open('machines/host-a', await fleet());
    await screen.findByRole('list', { name: 'Codex on Machine A' });
    fireEvent.click(within(screen.getByRole('group', { name: 'Harness' })).getByRole('radio', { name: 'Codex' }));
    expect(groups()).toEqual(['Codex on Machine A']);
    const search = screen.getByRole('searchbox', { name: 'Search models' });
    fireEvent.change(search, { target: { value: 'mini' } });
    expect(within(screen.getByRole('list', { name: 'Codex on Machine A' })).getAllByRole('listitem')).toHaveLength(1);
    fireEvent.click(within(screen.getByRole('group', { name: 'Harness' })).getByRole('radio', { name: 'Claude' }));
    expect(groups()).toEqual([]);
    expect(screen.getByText('No models match these filters.')).toBeTruthy();
    fireEvent.click(within(screen.getByRole('group', { name: 'Availability' })).getByRole('radio', { name: 'Needs attention' }));
    // Hermes needs attention and is the only one: it isn't Claude, so nothing.
    expect(groups()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect((search as HTMLInputElement).value).toBe('');
    expect(groups()).toEqual(['Claude Code on Machine A', 'Codex on Machine A', 'Team gateway on Machine A']);
    for (const name of ['Harness', 'Availability']) expect((within(screen.getByRole('group', { name })).getByRole('radio', { name: 'All' }) as HTMLInputElement).checked).toBe(true);
  });

  it('shows each failed harness once, with setup guidance for that machine, and never per model', async () => {
    const b = await fleet();
    const view = await open('machines/host-a', b);
    const attention = await screen.findByRole('list', { name: 'Harnesses that need attention on Machine A' });
    const items = within(attention).getAllByRole('listitem');
    expect(items).toHaveLength(1);
    expect(items[0]!.textContent).toContain("Hermes: it isn't installed on this machine");
    expect(screen.queryAllByText(/Couldn't check/)).toHaveLength(0);
    fireEvent.click(within(items[0]!).getByRole('button', { name: 'How to set up Hermes on Machine A' }));
    const guide = within(items[0]!).getByText(/Settings → Agents/);
    expect(guide.textContent).toMatch(/choose Machine A/);
    expect(guide.textContent).toMatch(/Optimus doesn't install anything/);
    // Check again is a read; nothing else is called.
    fireEvent.click(within(items[0]!).getByRole('button', { name: 'Check again for Hermes on Machine A' }));
    await waitFor(() => expect(view.inspection.rpcCalls.some((c) => c.method === 'machines.catalog' && (c.input as { refresh?: boolean })?.refresh === true)).toBe(true));
    fireEvent.click(within(items[0]!).getByRole('button', { name: 'Ask about Hermes on Machine A' }));
    const box = (await screen.findByRole('textbox', { name: 'Message Optimus' })) as HTMLTextAreaElement;
    await waitFor(() => expect(box.value).toBe("How do I set up Hermes on Machine A? Its model list says it isn't installed there."));
    expect(view.inspection.rpcCalls.filter((c) => Object.hasOwn(WRITE_RPCS, c.method))).toEqual([]);
  });

  it('guides signing in on the machine where a harness needs it', async () => {
    const b = await fleet();
    const view = await open('machines/host-b', b);
    const attention = await screen.findByRole('list', { name: 'Harnesses that need attention on Machine B' });
    const item = within(attention).getByRole('listitem');
    expect(item.textContent).toContain('Codex: it needs signing in on this machine');
    fireEvent.click(within(item).getByRole('button', { name: 'How to sign in to Codex on Machine B' }));
    expect(within(item).getByText(/^To sign in to Codex/).textContent).toMatch(/Optimus never signs in for you/);
    expect(view.inspection.rpcCalls.filter((c) => Object.hasOwn(WRITE_RPCS, c.method))).toEqual([]);
  });

  it('gives Ask the same guidance for a failed harness', () => {
    const m: MachineCatalog = {
      id: 'host-a', name: 'Machine A', online: true, reason: null,
      providers: [{ id: 'acp-hermes', name: 'Hermes', available: false, scope: null, error: "it isn't installed on this machine", fix: 'setup', models: [] }],
    };
    expect(machineSummary(m)).toMatch(/Hermes couldn't be checked \(it isn't installed on this machine\)\. To set up Hermes on Machine A: in Cloudroom, open Settings → Agents, choose Machine A/);
  });

  it('keeps a harness that reports no models and no error, or is not available, and says so to Ask', async () => {
    const quiet = () =>
      backend({
        hosts: { a: makeHostResponse({ id: 'host-a', name: 'Machine A' }) },
        hostProviders: { 'host-a': [{ id: 'codex', displayName: 'Codex' }, { id: 'acp-hermes', displayName: 'Hermes' }, { id: 'acp-opencode', displayName: 'OpenCode' }] },
        hostModels: {
          'host-a': {
            codex: ok('codex', [{ model: 'gpt-6-astra', displayName: 'Astra' }]),
            'acp-hermes': ok('acp-hermes', []),
            'acp-opencode': { ...ok('acp-opencode', []), providers: [{ id: 'acp-opencode', available: false, capabilities: { modelCatalogScope: 'host' } }] },
          },
        },
      });
    const b = await quiet();
    await open('machines/host-a', b);
    const items = within(await screen.findByRole('list', { name: 'Harnesses that need attention on Machine A' })).getAllByRole('listitem');
    expect(items.map((i) => i.textContent)).toEqual([expect.stringContaining('Hermes: it reports no models on this machine'), expect.stringContaining("OpenCode: it isn't available on this machine")]);
    expect(within(items[0]!).getByRole('button', { name: 'Check again for Hermes on Machine A' })).toBeTruthy();
    expect(within(items[1]!).getByRole('button', { name: 'How to set up OpenCode on Machine A' })).toBeTruthy();
    const m = ((await b.rpc['machines.catalog']({})) as { machines: MachineCatalog[] }).machines[0]!;
    expect(machineSummary(m)).toContain("Hermes couldn't be checked (it reports no models on this machine)");
  });
});
