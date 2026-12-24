// @vitest-environment jsdom
// #34 on the page: Ask asks which thread when a name fits several and asks again with the one you
// pick; shows the thread a change is for (runs on, priority and preset now and asked, and what to
// know); and says what Apply saved, read back. Sanitized fixture: made-up titles.
import { makeThreadResponse } from '@cloudroom-dev/plugin-sdk/testing';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Complete } from '../../src/core/ask.js';
import { backend, open } from './backend.js';

afterEach(() => cleanup());

describe('Ask names threads (#34)', () => {
  it('asks which one, asks again with the pick, shows the comparison, applies it at once and reads back what was saved', async () => {
    const prompts: string[] = [];
    const complete: Complete = async (a) => {
      prompts.push(a.prompt);
      const id = /Threads the person named \(found[^\n]*\n- (\S+)/.exec(a.prompt)?.[1] ?? null;
      return {
        reply: 'Smart and Normal, in one change.',
        threadId: id,
        change: id ? { title: 'Smart, Normal', tradeoff: 'It leaves its model.', ops: [{ kind: 'threadPriority', json: JSON.stringify({ threadId: id, priority: 1, reason: 'Ask' }) }, { kind: 'threadPreset', json: JSON.stringify({ threadId: id, preset: 'smart' }) }] } : null,
      };
    };
    const listed = [
      { ...makeThreadResponse({ id: 'lead', title: 'Wall E Lead', status: 'idle' }), providerId: 'opencode', model: 'qwen3-coder-30b' },
      { ...makeThreadResponse({ id: 'sweep', title: 'Wall-E review sweep', status: 'idle' }), providerId: 'codex', model: 'gpt-6-astra' },
    ];
    await open('presets', await backend({ complete, listed }));
    await screen.findByTestId('optimus-presets');
    fireEvent.click(screen.getByRole('button', { name: 'Ask Optimus' }));
    const dock = await screen.findByRole('complementary', { name: 'Ask Optimus' });
    const say = (text: string) => {
      fireEvent.change(within(dock).getByLabelText('Message Optimus'), { target: { value: text } });
      fireEvent.click(within(dock).getByRole('button', { name: 'Send' }));
    };
    say('Set Wall E to Smart and Normal');
    await within(dock).findByText(/Which one\?/);
    expect(prompts).toHaveLength(0);
    const pickLead = within(dock).getByRole('button', { name: /^Wall E Lead/ });
    expect(within(dock).getByRole('button', { name: /^Wall-E review sweep/ })).toBeTruthy();
    fireEvent.click(pickLead);
    await within(dock).findByText('This change is for Wall E Lead');
    expect(prompts[0]).toMatch(/Threads the person named[\s\S]*- lead "Wall E Lead"/);
    const table = within(dock).getByRole('table');
    expect(within(table).getByRole('rowheader', { name: 'Priority' }).closest('tr')!.textContent).toMatch(/Normal/);
    expect(within(table).getByRole('rowheader', { name: 'Preset' }).closest('tr')!.textContent).toMatch(/Smart/);
    expect(within(table).getByRole('rowheader', { name: 'Runs on' }).closest('tr')!.textContent).toMatch(/opencode:qwen3-coder-30b/);
    // The change card names the thread, though Optimus never saw it start.
    expect(within(dock).getAllByText(/^Wall E Lead: (priority|preset)$/).length).toBe(2);
    expect(within(dock).queryByRole('button', { name: 'Apply change' })).toBeNull();
    await waitFor(() => expect(within(dock).getByTestId('change-readback').textContent).toMatch(/Saved: Wall E Lead is Normal priority, preset Smart\./));
  });
});
