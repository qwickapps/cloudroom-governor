// @vitest-environment jsdom
// The Threads page and failed threads (1.1.8): the count, why and what next, and a closed model.
import { cleanup, screen, within } from '@testing-library/react';
import { makeTurnFailedEvent } from '@cloudroom-dev/plugin-sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { COPILOT_EMPTY, SHAPES } from '../fixtures/failed-turns.js';
import { backend, open } from './backend.js';

afterEach(cleanup);

const failed = (id: string) => ({ id, title: `Thread ${id}`, status: 'error', providerId: 'opencode', model: 'qwen3-coder-30b', parentThreadId: 'lead' });

describe('failed threads on the Threads page', () => {
  it('counts Failed beside Waiting, at zero too', async () => {
    const b = await backend({ listed: [] });
    await open('threads', b);
    const counts = within(await screen.findByRole('group', { name: 'Show threads' })).getAllByRole('button').map((x) => x.textContent);
    expect(counts.indexOf('Failed 0')).toBe(counts.findIndex((c) => c?.startsWith('Waiting')) + 1);
  });

  it('says why a thread failed and what happens next', async () => {
    const b = await backend({ listed: [failed('a')], errors: { a: [{ type: 'system/error', data: { message: 'Command turn.submit failed', detail: SHAPES.startTimeout.text.replace('Command turn.submit failed: ', '') } }] }, threadStatus: 'error' });
    await b.dispatch('a', { parent: 'lead' });
    await b.host.harness.emitThreadEvent('turn.failed', makeTurnFailedEvent({ threadId: 'a', requestId: 'req-a' }));
    await open('threads', b);
    const attn = await screen.findByRole('region', { name: 'Needs attention' });
    expect(attn.textContent).toMatch(/the agent did not start; retry 1 of 2 in 2 min/);
  });

  it('shows one line for an account that is out of quota', async () => {
    const b = await backend({ listed: [failed('a')], errors: { a: [{ type: 'provider/error', data: { message: 'Provider error', detail: COPILOT_EMPTY } }] }, threadStatus: 'error' });
    await b.dispatch('a', { parent: 'lead' });
    await b.host.harness.emitThreadEvent('turn.failed', makeTurnFailedEvent({ threadId: 'a', requestId: 'req-a' }));
    await open('threads', b);
    const attn = await screen.findByRole('region', { name: 'Needs attention' });
    expect(within(attn).getByText(/^OpenCode is out of monthly quota until \w+ \d+\.$/)).toBeTruthy();
  });
});
