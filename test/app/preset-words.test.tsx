// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { providerLabel } from '../../src/core/labels.js';
import { modelName } from '../../src/ui/ModelPicker.js';
import { laneWords } from '../../src/ui/Presets.js';

const row = (provider: string, model: string, display_name: string) => ({ provider, model, display_name }) as never;

describe('preset model cards', () => {
  it("doesn't repeat the harness in the name, and says where once", () => {
    const names = new Map([['acp-opencode-rupa:opencode/v4.1-flash-1214-free', row('acp-opencode-rupa', 'opencode/v4.1-flash-1214-free', 'OpenCode V4.1 Flash 1214 Free')]]);
    expect(laneWords({ provider: 'acp-opencode-rupa', model: 'opencode/v4.1-flash-1214-free' }, names)).toEqual({ name: 'V4.1 Flash 1214 Free', where: 'OpenCode rupa' });
    expect(laneWords({ provider: 'acp-hermes-agent', model: 'custom:qwen4-think:default_model' }, new Map())).toEqual({
      name: 'Qwen4 Think',
      where: 'Custom: qwen4-think · Hermes agent',
    });
    expect(laneWords({ provider: 'claude-code', model: 'claude-fable-5-2' }, new Map())).toEqual({ name: 'Fable 5.2', where: 'Claude Code' });
  });

  it('keeps the GPT name when Codex advertises a shortened version label', () => {
    const model = { model: 'gpt-6-astra', display_name: '6.3-Astra' };
    expect(modelName(model)).toBe('GPT-6.3 Astra');
    expect(laneWords({ provider: 'codex', model: model.model }, new Map([['codex:gpt-6-astra', row('codex', model.model, model.display_name)]])).name).toBe('GPT-6.3 Astra');
    expect(modelName({ model: 'gpt-6-sol', display_name: 'GPT-6.2 Sol' })).toBe('GPT-6.2 Sol');
    expect(modelName({ model: 'example-3', display_name: '3.1-Example' })).toBe('3.1-Example');
  });

  it('spells brand names as their makers do', () => {
    expect(providerLabel('acp-opencode')).toBe('OpenCode');
    expect(providerLabel('acp-opencode-rupa')).toBe('OpenCode rupa');
    expect(providerLabel('acp-hermes-agent')).toBe('Hermes agent');
  });
});

describe('thread words (Raaj, Dec 19)', () => {
  it('keeps a title to its first sentence, in plain words, cut at a word', async () => {
    const { shortTitle } = await import('../../src/core/labels.js');
    expect(shortTitle('## Build the usage governor\n\nWe need a plugin that...')).toBe('Build the usage governor');
    expect(shortTitle('fix bug')).toBe('Fix bug');
    // Review on #10: names keep their underscores and globs, and "e.g." doesn't end the sentence.
    expect(shortTitle('Fix thread_class migration')).toBe('Fix thread_class migration');
    expect(shortTitle('Rename max_concurrent_slots and src/**/*.ts')).toBe('Rename max_concurrent_slots and src/**/*.ts');
    expect(shortTitle('Check the parser, e.g. the lane parser')).toBe('Check the parser, e.g. the lane parser');
    expect(shortTitle('Make the *settings* page __clear__')).toBe('Make the settings page clear');
    expect(shortTitle('**Fix the flaky test**')).toBe('Fix the flaky test');
    expect(shortTitle('**Important:** fix the login')).toBe('Important: fix the login');
    expect(shortTitle('*Note*: check the cache')).toBe('Note: check the cache');
    expect(shortTitle('Look at [the PR](https://github.com/x/y/pull/4) and `server.ts`. Then more.')).toBe('Look at the PR and server.ts');
    const cut = shortTitle('Refactor the **settings page** so that every field has a label, a short help line, an inline error message and the save button stays visible')!;
    expect(cut.endsWith('…')).toBe(true);
    expect(cut.length).toBeLessThanOrEqual(65);
    expect(shortTitle(null)).toBeNull();
  });

  it('says how long in plain words', async () => {
    const { forWords } = await import('../../src/ui/format.js');
    expect([forWords(20_000), forWords(4 * 60_000), forWords(80 * 60_000), forWords(3 * 86_400_000)]).toEqual(['a moment', '4 min', '1 h 20 min', '3 days']);
  });
});

describe('model picker chips', () => {
  it('marks only providers that share a name, by what else their id says', async () => {
    const { sourceChips } = await import('../../src/ui/ModelPicker.js');
    const names: Record<string, string> = { opencode: 'OpenCode', 'acp-opencode': 'OpenCode', 'acp-opencode-rupa': 'OpenCode', codex: 'Codex' };
    const chips = sourceChips(Object.keys(names), (id) => names[id]!);
    expect(Object.fromEntries(chips)).toEqual({ opencode: 'Built-in', 'acp-opencode': 'ACP', 'acp-opencode-rupa': 'ACP rupa' });
  });
});
