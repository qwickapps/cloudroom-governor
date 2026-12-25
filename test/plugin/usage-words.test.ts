// Review of #22: the CLI and Ask must not give an unmeasured 0% as measured use either. Antigravity's
// window resets seven days after each read (no use recorded); Claude Code has used 0.3%; Codex's
// reading is hours old.
import { createFakePluginHost } from '@cloudroom-dev/plugin-sdk/testing';
import { beforeAll, describe, expect, it } from 'vitest';
import { createPlugin } from '../../server.js';
import { FakeClock } from '../helpers.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const out = { status: '', pools: '', ask: '' };

beforeAll(async () => {
  const clock = new FakeClock();
  const fixed = clock.t + 4.5 * DAY;
  let codex = true;
  const week = (usedPercent: number, resetsAt: number) => ({ status: 'ok', accountEmail: null, planLabel: null, windows: [{ label: '7d', usedPercent, resetsAt: new Date(resetsAt).toISOString() }] });
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: { list: () => [], events: { list: () => [] } } as never,
      providers: { list: () => [], models: () => ({ models: [] }) } as never,
      system: {
        providerStates: () => ({ providers: ['claude-code', 'codex', 'acp-antigravity'].map((providerId) => ({ providerId, status: 'ready' })) }),
        usageLimits: () => ({
          'claude-code': week(0.3, fixed),
          codex: codex ? week(0, fixed) : { status: 'error', message: 'not signed in' },
          'acp-antigravity': week(0, clock.t + 7 * DAY),
        }),
      } as never,
    },
  });
  await createPlugin({
    clock,
    seedPolicies: TEST_POLICIES, hostRoom: null,
    complete: async (a) => {
      out.ask = a.prompt;
      return { reply: 'ok', threadId: null, change: null };
    },
  })(host.bb);
  await host.harness.callRpc('policies.upsert', { id: 'antigravity', provider: 'acp-antigravity', model_pattern: '*', quota_provider: 'acp-antigravity', max_concurrent: 4 });
  const tick = async () => {
    const svc = host.harness.runService('control-loop');
    await new Promise((r) => setTimeout(r, 20));
    svc.controller.abort();
    await svc.done;
  };
  await tick();
  codex = false;
  for (let i = 0; i < 3; i++) {
    clock.advance(HOUR);
    await tick();
  }
  out.status = (await host.harness.runCli(['status'])).stdout ?? '';
  out.pools = (await host.harness.runCli(['pools'])).stdout ?? '';
  await host.harness.callRpc('ask', { text: 'How full are the accounts?' });
});

/** The part of a text about one lane or pool. */
const about = (text: string, start: RegExp) => text.slice(text.search(start)).split(/\n(?=\S)/)[0]!;

describe('use in the CLI and Ask (#22)', () => {
  for (const [where, get, ag, cl, cx] of [
    ['status', () => out.status, /^antigravity /m, /^claude-code /m, /^codex /m],
    ['pools', () => out.pools, /^acp-antigravity /m, /^claude-code /m, /^codex /m],
    ['Ask', () => out.ask, /^- lane antigravity /m, /^- lane claude-code /m, /^- lane codex /m],
  ] as const) {
    it(`${where}: no use recorded is said, not 0%`, () => {
      const a = about(get(), ag);
      expect(a).toMatch(/no use recorded/i);
      expect(a).not.toMatch(/\b0(\.0)?%/);
    });
    it(`${where}: small use is not rounded to 0%`, () => {
      expect(about(get(), cl)).toMatch(/<1%|0\.3%/);
      expect(about(get(), cl)).not.toMatch(/\b7d 0%/);
    });
    it(`${where}: an out-of-date reading is not given as use now`, () => {
      const a = about(get(), cx);
      expect(a).toMatch(/out of date/);
      expect(a).not.toMatch(/7d 0%/);
      expect(a).not.toMatch(/\b0(\.0)?% used/);
    });
  }
});
