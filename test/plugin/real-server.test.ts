import { createFakePluginHost } from '@cloudroom-dev/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import { sdkPort } from '../../server.js';

describe('calls the live server accepts', () => {
  it('lists failed subagents with a sort the server takes, and the fake refuses the ones it does not', async () => {
    const asked: unknown[] = [];
    const { bb } = createFakePluginHost({ pluginId: 'usage-governor', sdk: { threads: { list: async (a: unknown) => (asked.push(a), []) } } as never });
    await sdkPort(bb).listThreads!('error');
    expect(asked).toEqual([expect.objectContaining({ status: 'error', sort: 'created', hasParent: true, includeHidden: true, archived: false, limit: 500 })]);
    expect(() => bb.sdk.threads.list({ sort: 'id' } as never)).toThrow(/expected one of "updated"\|"created"/);
    expect(() => bb.sdk.threads.list({ beforeId: 'x' } as never)).toThrow(/beforeId/);
  });
});
