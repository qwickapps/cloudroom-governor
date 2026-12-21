// Raaj, Dec 19: moving a thread to Codex failed with "HTTP 409: The thread changed. Choose a model
// from its current harness." Cloudroom's idle-session shortcut only changes the model within a
// harness; another harness moves the thread in place (Cloudroom's ADR 0211), as its own picker and
// its Director plugin do.
import { createFakePluginHost, makeThreadResponse } from '@cloudroom-dev/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import { sdkPort } from '../../server.js';

function load(currentProvider: string, status = 'idle') {
  const updates: Record<string, unknown>[] = [];
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: {
        get: ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status, providerId: currentProvider } as never),
        update: (args: Record<string, unknown>) => {
          updates.push(args);
          if (args.idleSessionOnly && args.providerId !== currentProvider) throw new Error('HTTP 409: The thread changed. Choose a model from its current harness.');
          return { ok: true };
        },
      } as never,
    },
  });
  return { port: sdkPort(host.bb), updates };
}

describe('moving a thread', () => {
  it('changes the model in the live session when the harness stays the same', async () => {
    const { port, updates } = load('claude-code');
    await port.updateThread('t', 'claude-code', 'claude-sonnet-5-5', 'medium');
    expect(updates).toEqual([{ threadId: 't', providerId: 'claude-code', model: 'claude-sonnet-5-5', reasoningLevel: 'medium', idleSessionOnly: true, resend: false }]);
  });

  it('moves the thread in place to another harness, without the shortcut that refuses it', async () => {
    const { port, updates } = load('claude-code');
    await port.updateThread('t', 'codex', 'gpt-6-astra', null);
    expect(updates).toEqual([{ threadId: 't', providerId: 'codex', model: 'gpt-6-astra' }]);
  });

  // PR #10 review: the move to another harness goes without idleSessionOnly, which used to refuse a
  // busy thread. Cloudroom counts a thread as running when it is starting or active.
  it.each(['active', 'starting'])('refuses to move a %s thread to another harness, and sends nothing', async (status) => {
    const { port, updates } = load('claude-code', status);
    await expect(port.updateThread('t', 'codex', 'gpt-6-astra', null)).rejects.toThrow(/busy/);
    expect(updates).toEqual([]);
  });

  it('refuses to move a busy thread to another harness (review on #10), but changes its model in place', async () => {
    for (const status of ['active', 'starting']) {
      const { port, updates } = load('claude-code', status);
      await expect(port.updateThread('t', 'codex', 'gpt-6-astra', null)).rejects.toThrow(/busy/);
      expect(updates).toEqual([]);
    }
    const { port, updates } = load('claude-code', 'active');
    await port.updateThread('t', 'claude-code', 'claude-sonnet-5-5', null);
    expect(updates).toHaveLength(1);
  });
});
