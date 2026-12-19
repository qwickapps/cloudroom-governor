// When a harness is removed from Cloudroom (it no longer appears in its provider list at all, not
// just "not ready"), presets and fallbacks that name it are moved to the harness that now offers
// the same model: acp-hermes-lead:custom:qwen4-think… becomes acp-hermes-agent:custom:qwen4-think….
// The move is a change in History, so it can be undone.

import { applyNew, type ChangeOp } from './changes.js';
import type { GovernorCore } from './governor.js';
import { modelLabel, providerLabel } from './labels.js';
import { listPolicies, parseLanes, type Lane } from './policies.js';
import { listPresets } from './presets.js';
import { sourceOf } from './upstreams.js';

function shared(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

/** The harness that now offers a lane's model, when exactly one fits best; null otherwise. */
export function replacementFor(lane: Lane, offered: { provider: string; model: string }[], ready: Set<string>): Lane | null {
  if (!lane.model) return null;
  const src = sourceOf(lane.provider, lane.model);
  const name = modelLabel(lane.model);
  const fits = offered.filter((o) => ready.has(o.provider) && o.provider !== lane.provider);
  const exact = fits.filter((o) => o.model === lane.model);
  // The same model under another id on the new harness: same source, same name.
  const pool = exact.length ? exact : fits.filter((o) => sourceOf(o.provider, o.model) === src && modelLabel(o.model) === name);
  const ranked = [...new Map(pool.map((o) => [o.provider, o])).values()].map((o) => ({ o, score: shared(o.provider, lane.provider) })).sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (!best) return null;
  // It must be a sibling harness (acp-hermes-… for acp-hermes-…), and the only best one.
  if (best.score <= 'acp-'.length || (ranked[1] && ranked[1].score === best.score)) return null;
  return { provider: best.o.provider, model: best.o.model };
}

const laneText = (l: Lane) => (l.model ? `${l.provider}:${l.model}` : l.provider);

/** Move presets and fallbacks off harnesses Cloudroom no longer has. Returns the change, if any. */
export async function repointRemovedHarnesses(core: GovernorCore, all: Set<string>, ready: Set<string>): Promise<number | null> {
  if (!all.size) return null;
  const offered = core.db.prepare(`SELECT provider, model FROM model_caps WHERE in_catalog = 1`).all() as { provider: string; model: string }[];
  const ops: ChangeOp[] = [];
  const moved = new Map<string, string>();
  const fix = (text: string): string | null => {
    let changed = false;
    const lanes = parseLanes(text).map((l) => {
      if (!l.provider.startsWith('acp-') || all.has(l.provider)) return l;
      const to = replacementFor(l, offered, ready);
      if (!to) return l;
      changed = true;
      moved.set(`${providerLabel(l.provider)} → ${providerLabel(to.provider)}`, modelLabel(l.model!));
      return to;
    });
    return changed ? lanes.map(laneText).join(', ') : null;
  };
  for (const p of listPresets(core.db)) {
    const lanes = fix(p.lanes);
    if (lanes !== null) ops.push({ kind: 'preset', input: { id: p.id, lanes } });
  }
  for (const p of listPolicies(core.db)) {
    if (!p.fallbacks) continue;
    const fallbacks = fix(p.fallbacks);
    if (fallbacks !== null) ops.push({ kind: 'policy', input: { id: p.id, fallbacks } });
  }
  if (!ops.length) return null;
  const what = [...moved].map(([route, model]) => `${model}: ${route}`).join('; ');
  const c = await applyNew(core, {
    title: `Moved models off a removed harness (${what})`,
    ops,
    who: 'optimus',
    source: 'Optimus',
    note: 'The harness is no longer in Cloudroom, so its models now run through the harness that offers them.',
  });
  return c.id;
}
