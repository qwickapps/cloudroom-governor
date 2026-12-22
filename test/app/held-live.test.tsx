// @vitest-environment jsdom
// #32 (in #36): a thread Optimus holds can still have a step running from its turn. The hold must
// not hide that live step: the row and the selected thread show both. Sanitized fixture.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { backend, open } from './backend.js';

afterEach(() => cleanup());

describe('held and running (#32)', () => {
  it('shows the live step and the hold together, in the list and on the selected thread', async () => {
    const t = Date.now();
    const events = { d: [{ type: 'item/started', seq: 1, createdAt: t - 30_000, data: { item: { type: 'commandExecution', id: 'c1', command: 'npx vitest run', status: 'pending' } } }] };
    const b = await backend({ events });
    for (const id of ['a', 'b', 'c', 'd']) {
      await b.dispatch(id, { parent: 'lead' });
      b.clock.advance(2000);
    }
    expect((await b.rpc['threads.explain']({ threadId: 'd' })).state).toBe('waiting');
    await open('threads/d', b);
    const list = await screen.findByRole('list', { name: 'Threads, live' });
    const row = within(list).getByRole('button', { name: /^Thread d/ });
    await waitFor(() => expect(row.textContent).toMatch(/Running unit tests/));
    expect(row.textContent).toMatch(/Waiting .* for room/);
    const focus = (await screen.findByRole('heading', { level: 2, name: 'Thread d' })).closest('section')!;
    await waitFor(() => expect(focus.textContent).toMatch(/Running unit tests/));
    expect(focus.textContent).toMatch(/Waiting .* for room/);
  });
});
