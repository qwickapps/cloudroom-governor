// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { backend, open, readQuota } from './backend.js';
import { clearViewCache } from '../../src/ui/shared.js';
afterEach(() => { cleanup(); vi.restoreAllMocks(); clearViewCache(); });

describe('approved Presets flows (#109)', () => {
  it('keeps phone navigation behind a menu and preserves its destinations', async () => {
    const oldWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    try {
      const view = await open('presets', await backend());
      const menu = await screen.findByRole('button', { name: 'Open navigation' });
      expect(screen.queryByRole('navigation', { name: 'Optimus' })).toBeNull();
      expect(menu.getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(menu);
      const nav = screen.getByRole('navigation', { name: 'Optimus' });
      expect(menu.getAttribute('aria-expanded')).toBe('true');
      fireEvent.click(within(nav).getByRole('button', { name: 'Settings' }));
      expect(JSON.stringify(view.inspection.navigateCalls.at(-1))).toContain('settings');
      expect(screen.queryByRole('navigation', { name: 'Optimus' })).toBeNull();
      fireEvent.click(menu);
      fireEvent.keyDown(screen.getByRole('navigation', { name: 'Optimus' }), { key: 'Escape' });
      expect(menu.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(menu);
    } finally {
      cleanup();
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: oldWidth });
    }
  });

  it('shows one compact row, opens ordered models in one tap, and protects Jarvis presets', async () => {
    const b = await backend();
    await open('presets', b);
    const row = await screen.findByRole('button', { name: /^Smart Most coding/ });
    expect(row.textContent).toContain('Automatic');
    expect(row.textContent).toContain('Now:');
    expect(row.textContent).toContain('0 threads');
    expect(screen.queryByText('Auto presets')).toBeNull();
    expect(screen.queryByText('Models by grade')).toBeNull();
    fireEvent.click(row);
    const editor = await screen.findByRole('dialog', { name: 'Smart' });
    expect(within(editor).getByRole('list', { name: 'Model order' })).toBeTruthy();
    expect(within(editor).queryByRole('button', { name: 'Delete preset' })).toBeNull();
    expect(within(editor).getByText("Jarvis uses this preset, so it can't be deleted.")).toBeTruthy();
  });

  it('creates an empty preset and keeps unsaved edits until discard is confirmed', async () => {
    const b = await backend();
    await open('presets', b);
    fireEvent.click(await screen.findByRole('button', { name: 'Add preset' }));
    fireEvent.click(screen.getByLabelText('Empty'));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Research' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    const row = await screen.findByRole('button', { name: /Research/ });
    expect(row.textContent).toContain('Custom');
    expect(row.textContent).toContain('none ready, work waits');
    fireEvent.click(row);
    await screen.findByText('No models yet. Add one, or switch to Automatic.');
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Changed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await screen.findByRole('dialog', { name: 'Discard your changes?' });
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByRole('dialog', { name: 'Changed' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved. Threads use it from their next message.');
    expect((await b.rpc['presets.list'](null)).presets.find((p: { id: string }) => p.id === 'research').name).toBe('Changed');
  });

  it('selects the new-thread default before its delayed save completes', async () => {
    clearViewCache();
    const b = await backend();
    await b.rpc['settings.update']({ default_preset: 'smart' });
    const save = b.rpc['settings.update'];
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(b.rpc, 'settings.update').mockImplementation(async (input) => { await pending; return save(input); });
    try {
      await open('presets', b);
      fireEvent.click(await screen.findByRole('button', { name: 'Change' }));
      const sheet = await screen.findByRole('dialog', { name: 'New threads use' });
      const chosen = within(sheet).getByRole('radio', { name: 'Average' }) as HTMLInputElement;
      fireEvent.click(chosen);
      expect(chosen.checked).toBe(true);
      expect(chosen.disabled).toBe(true);
      expect((within(sheet).getByRole('radio', { name: 'Smart' }) as HTMLInputElement).checked).toBe(false);
      expect(chosen.closest('label')!.classList.contains('selected')).toBe(true);
      expect((await b.rpc['settings.get'](null)).settings).toMatchObject({ default_preset: 'smart' });
      await act(async () => { release(); await pending; });
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New threads use' })).toBeNull());
      await waitFor(() => expect(document.querySelector('.op-preset-default')!.textContent).toContain('Average'));
      expect((await b.rpc['settings.get'](null)).settings).toMatchObject({ default_preset: 'average' });
    } finally { release(); }
  });

  it.each(['refused', 'network'])('restores the saved default and keeps the sheet open after a %s save failure', async (failure) => {
    clearViewCache();
    const b = await backend();
    const saved = await b.rpc['settings.update']({ default_preset: 'smart' });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(b.rpc, 'settings.update').mockImplementation(async () => {
      await pending;
      if (failure === 'network') throw new Error('Connection lost.');
      return { ...saved, ok: false, error: 'Try again.' };
    });
    try {
      await open('presets', b);
      fireEvent.click(await screen.findByRole('button', { name: 'Change' }));
      const sheet = await screen.findByRole('dialog', { name: 'New threads use' });
      const chosen = within(sheet).getByRole('radio', { name: 'Average' }) as HTMLInputElement;
      fireEvent.click(chosen);
      expect(chosen.checked).toBe(true);
      expect(chosen.disabled).toBe(true);
      await act(async () => { release(); await pending; });
      await within(sheet).findByText(/Not saved:/);
      expect((within(sheet).getByRole('radio', { name: 'Smart' }) as HTMLInputElement).checked).toBe(true);
      expect(chosen.checked).toBe(false);
      expect(chosen.disabled).toBe(false);
      expect(document.querySelector('.op-preset-default')!.textContent).toContain('Smart');
      expect((await b.rpc['settings.get'](null)).settings).toMatchObject({ default_preset: 'smart' });
    } finally { release(); }
  });

  it('exposes per-account pace overrides and restores the inherited default', async () => {
    const b = await backend();
    await open('settings', b);
    fireEvent.click(await screen.findByRole('button', { name: 'Customize Codex' }));
    const card = screen.getByRole('region', { name: 'Codex pace' });
    fireEvent.click(await within(card).findByRole('switch'));
    await waitFor(async () => expect(((await b.rpc['settings.get'](null)).settings as import('../../src/core/settings.js').GovernorSettings).account_pace.codex?.ahead).toBe(true));
    fireEvent.change(within(card).getByRole('spinbutton'), { target: { value: '20' } });
    fireEvent.blur(within(card).getByRole('spinbutton'));
    await waitFor(async () => expect(((await b.rpc['settings.get'](null)).settings as import('../../src/core/settings.js').GovernorSettings).account_pace.codex?.keep_pct).toBe(20));
    fireEvent.click(within(card).getByRole('button', { name: 'Restore default' }));
    await waitFor(async () => expect(((await b.rpc['settings.get'](null)).settings as import('../../src/core/settings.js').GovernorSettings).account_pace.codex).toBeUndefined());
  });
});

describe('preset safety and editing (#109)', () => {
  it('makes an automatic list custom only after confirmation, saves its order, and restores its base', async () => {
    const b = await backend();
    const original = (await b.rpc['presets.list'](null)).presets.find((p: { id: string }) => p.id === 'smart');
    await open('presets', b);
    fireEvent.click(await screen.findByRole('button', { name: /^Smart Most coding/ }));
    let models = within(screen.getByRole('list', { name: 'Model order' })).getAllByRole('listitem');
    const last = models.at(-1)!;
    const name = last.querySelector('strong')!.textContent;
    fireEvent.click(within(last).getByRole('button', { name: /Actions for/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Move up' }));
    await screen.findByRole('dialog', { name: 'Make this your own list?' });
    expect((await b.rpc['presets.list'](null)).presets.find((p: { id: string }) => p.id === 'smart').mode).toBe('auto');
    fireEvent.click(screen.getByRole('button', { name: 'Make it mine' }));
    models = within(screen.getByRole('list', { name: 'Model order' })).getAllByRole('listitem');
    expect(models.at(-2)!.querySelector('strong')!.textContent).toBe(name);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved. Threads use it from their next message.');
    expect((await b.rpc['presets.list'](null)).presets.find((p: { id: string }) => p.id === 'smart').mode).toBe('manual');
    fireEvent.click(screen.getByRole('button', { name: /^Smart Most coding/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Automatic' }));
    await screen.findByRole('dialog', { name: "Replace your list with Optimus's list?" });
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    await screen.findByText('Saved. Threads use it from their next message.');
    const restored = (await b.rpc['presets.list'](null)).presets.find((p: { id: string }) => p.id === 'smart');
    expect(restored.mode).toBe('auto');
    expect(restored.lanes).toBe(original.lanes);
  });

  it('reassigns every thread and the default in a single undoable deletion, including idle threads', async () => {
    const b = await backend();
    await b.dispatch('example');
    await b.rpc['presets.upsert']({ id: 'custom', name: 'Custom', lanes: 'codex:codex-mini' });
    await b.rpc['threads.setPreset']({ threadId: 'example', preset: 'custom' });
    await b.rpc['settings.update']({ default_preset: 'custom' });
    expect(await b.rpc['presets.delete']({ id: 'custom' })).toMatchObject({ ok: false });
    expect(await b.rpc['presets.delete']({ id: 'custom', replacement: 'smart', expectedThreads: 0 })).toMatchObject({ ok: false, error: expect.stringContaining('changed') });
    expect(await b.rpc['presets.delete']({ id: 'smart', replacement: 'average' })).toMatchObject({ ok: false, error: expect.stringContaining('Jarvis') });
    const r = await b.rpc['presets.delete']({ id: 'custom', replacement: 'smart', expectedThreads: 1, expectedDefault: true });
    expect(r.ok).toBe(true);
    expect(((await b.rpc['settings.get'](null)).settings as import('../../src/core/settings.js').GovernorSettings).default_preset).toBe('smart');
    expect((await b.rpc['threads.all'](null)).threads.find((t: { id: string }) => t.id === 'example').preset).toBe('smart');
    const changes = await b.rpc['changes.list']({});
    const deletion = changes.changes.find((c: { title: string }) => c.title === 'Deleted preset Custom');
    await b.rpc['changes.undo']({ id: deletion.id });
    expect(((await b.rpc['settings.get'](null)).settings as import('../../src/core/settings.js').GovernorSettings).default_preset).toBe('custom');
    expect((await b.rpc['threads.all'](null)).threads.find((t: { id: string }) => t.id === 'example').preset).toBe('custom');
  });

  it('shows three plain lines for why a model is included', async () => {
    const b = await backend();
    await open('presets', b);
    fireEvent.click(await screen.findByRole('button', { name: /^Smart Most coding/ }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Why this model?' })[0]!);
    await screen.findByText(/tasks finished, .* failed/);
    const sheet = screen.getAllByRole('dialog').at(-1)!;
    expect(sheet.querySelectorAll('p')).toHaveLength(3);
  });

  it('moves searchable Models to Settings', async () => {
    const b = await backend();
    await readQuota(b.host);
    await open('settings', b);
    fireEvent.click(await screen.findByText('Models', { selector: 'summary' }));
    fireEvent.change(await screen.findByLabelText('Search models'), { target: { value: 'Codex Mini' } });
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Models' })).getAllByRole('listitem')).toHaveLength(1));
    expect(screen.getByRole('list', { name: 'Models' }).textContent).toContain('Codex Mini');
  });
});
