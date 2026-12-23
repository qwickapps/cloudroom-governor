// Pi (provider id `pi`) reaches many providers through OpenRouter and others, like OpenCode does, but its
// id has no `acp-` prefix, so Optimus treated it as a native account: no source for OpenRouter, no
// free-versus-paid separation, and no place in Settings to say where its models are spent.
import { describe, expect, it } from 'vitest';
import { upsertPolicy } from '../../src/core/policies.js';
import { getSource, guessKind, listSources, noteSourcesFor, setSource, sourceLabel, sourceOf } from '../../src/core/upstreams.js';
import { setup } from '../helpers.js';

describe('Pi models have a source, and free stays apart from paid', () => {
  it('reads the source from the model id, as for the other harnesses', () => {
    expect(sourceOf('pi', 'openrouter/anthropic/claude-sonnet-4')).toBe('openrouter');
    expect(sourceOf('pi', 'openai/gpt-5')).toBe('openai');
    expect(sourceOf('pi', null)).toBe('pi');
  });

  it('keeps OpenRouter free models (:free) apart from its paid ones', () => {
    expect(sourceOf('pi', 'openrouter/meta-llama/llama-3.3-70b-instruct:free')).toBe('openrouter-free');
    expect(sourceOf('pi', 'openrouter/meta-llama/llama-3.3-70b-instruct')).toBe('openrouter');
    // "free" inside a name, or another suffix, is not the free tier.
    expect(sourceOf('pi', 'openrouter/acme/freeform-1')).toBe('openrouter');
    expect(sourceOf('pi', 'openrouter/acme/model:extended')).toBe('openrouter');
    expect(sourceOf('pi', 'openrouter/acme/model:free-trial')).toBe('openrouter');
  });

  it('guesses free only for the free source; paid is never assumed', () => {
    expect(guessKind('openrouter-free')).toBe('free');
    expect(guessKind('openrouter')).toBe('unknown');
    expect(sourceLabel('openrouter-free')).toBe('OpenRouter free models');
    expect(sourceLabel('openrouter')).toBe('OpenRouter');
  });

  it('leaves native providers as their own account', () => {
    expect(sourceOf('claude-code', 'claude-opus-5-5')).toBeNull();
    expect(sourceOf('codex', 'gpt-6-luna')).toBeNull();
    expect(sourceOf('uncensored', 'openrouter/x/y:free')).toBeNull();
  });

  it('notes both sources when a Pi catalog is seen, and Settings lists them with their models', () => {
    const { db, clock } = setup();
    noteSourcesFor(db, 'pi', ['openrouter/a/b', 'openrouter/c/d:free', 'openrouter/e/f:free'], clock.t);
    expect(getSource(db, 'openrouter')?.kind).toBe('unknown');
    expect(getSource(db, 'openrouter-free')?.kind).toBe('free');
    db.prepare(`INSERT INTO model_caps (provider, model, in_catalog) VALUES ('pi', 'openrouter/a/b', 1), ('pi', 'openrouter/c/d:free', 1), ('pi', 'openrouter/e/f:free', 1)`).run();
    const uses = listSources(db);
    expect(uses.find((u) => u.source.id === 'openrouter-free')?.routes).toEqual([{ provider: 'pi', models: 2 }]);
    expect(uses.find((u) => u.source.id === 'openrouter')?.routes).toEqual([{ provider: 'pi', models: 1 }]);
  });

  it('routes by the source: unset runs only when picked, free is unmetered, an API key is its own token budget', () => {
    const { core, db, clock } = setup();
    upsertPolicy(db, { id: 'auto-pi', provider: 'pi', model_pattern: '*', max_concurrent: 4 }, clock.t);
    noteSourcesFor(db, 'pi', ['openrouter/a/b', 'openrouter/c/d:free'], clock.t);
    expect(core.laneKind({ provider: 'pi', model: 'openrouter/a/b' }, null)).toBe('unverified');
    expect(core.laneKind({ provider: 'pi', model: 'openrouter/c/d:free' }, null)).toBe('local');
    setSource(db, { id: 'openrouter', kind: 'api' }, clock.t);
    expect(core.laneKind({ provider: 'pi', model: 'openrouter/a/b' }, null)).toBe('tokens');
    // Setting the paid source never touches the free one.
    expect(getSource(db, 'openrouter-free')?.kind).toBe('free');
  });
});
