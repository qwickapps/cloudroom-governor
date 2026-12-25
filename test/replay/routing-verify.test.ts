// Offline routing verification of NEW dispatches (verify/routing from e626325). The real
// GovernorCore decides (decide -> routePreset / route -> chooseLane), against the machine
// catalogs observed live (test/fixtures/observed-catalogs.json, from agent-scratch/optimus-e2e,
// read only) and the live presets (agent-scratch/optimus-e2e/live-presets.json, copied below).
// Nothing here is live: no settings or presets are changed anywhere but in this in-memory replay.
//
// Data notes:
// - The catalogs are the full lists (observed-catalogs-full.json), used as they are: no model added.
// - acp-hermes-lead is not ready live: Cloudroom offers no model of it.
// - Accounts: claude-code and codex (seeded), Antigravity a weekly account whose reset moves with
//   each read (no use recorded, as observed in #22). Local Qwen is a local source; OpenCode free
//   models are a free source.
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GovernorCore, type CloudroomPort, type DispatchInput, type TokenCounters } from '../../src/core/governor.js';
import { laneOpen } from '../../src/core/insight.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { getPreset, upsertPreset, type CatalogModel } from '../../src/core/presets.js';
import type { QuotaReading } from '../../src/core/quota.js';
import { runMigrations, seedPolicies } from '../../src/core/schema.js';
import { updateSettings } from '../../src/core/settings.js';
import type { TurnActivity } from '../../src/core/stall.js';
import { setSource } from '../../src/core/upstreams.js';

type Machine = 'minibox' | 'rupa' | 'macstudio';
const OBS = (JSON.parse(readFileSync(new URL('../fixtures/observed-catalogs.json', import.meta.url), 'utf8')) as {
  machines: Record<Machine, { hostId: string; providers: Record<string, { count: number; error: string | null; models: string[] }> }>;
}).machines;
const NOT_READY = new Set(['acp-hermes-lead']);
const AE_FULL = ['accept-edits', 'full'];
const MODES: Record<string, string[]> = {
  'claude-code': ['accept-edits', 'auto', 'full'],
  codex: ['accept-edits', 'auto', 'full'],
  'acp-antigravity': AE_FULL,
  'acp-hermes-agent': AE_FULL,
  'acp-hermes-lead': AE_FULL,
  'acp-opencode-rupa': AE_FULL,
  'acp-opencode-mac': AE_FULL,
  'acp-opencode': ['full'],
};

const QWEN = 'acp-hermes-agent:custom:qwen4-think:default_model';
const QWEN_LEAD = 'acp-hermes-lead:custom:qwen4-think:default_model';
const AG = 'acp-antigravity:gemini-helium';
/** live-presets.json lanes, needs and effort. */
const LIVE: Record<string, { lanes: string; needs: string; effort: 'high' | 'low' | null }> = {
  'super-smart': { lanes: 'codex:gpt-6.3-astra, claude-code:claude-fable-5-2, claude-code:claude-opus-5-5', needs: 'long_context', effort: 'high' },
  smart: { lanes: `codex:gpt-6.2-sol, claude-code:claude-sonnet-5-5, ${AG}, ${QWEN_LEAD}`, needs: '', effort: 'high' },
  average: {
    lanes: `acp-opencode:opencode/deepseek-v4.1-flash-free, acp-opencode-rupa:opencode/deepseek-v4.1-flash-free, acp-opencode:opencode/iceman-free, acp-opencode-rupa:opencode/iceman-free, ${QWEN_LEAD}, codex:gpt-6.1-terra, codex:gpt-6-luna`,
    needs: '',
    effort: null,
  },
  lightweight: {
    lanes: 'acp-opencode:opencode/hy4-flash-free, acp-opencode-rupa:opencode/hy4-flash-free, acp-opencode:opencode/muse-ember-1.1-free, acp-opencode-rupa:opencode/muse-ember-1.1-free, acp-opencode:opencode/nemotron-3.5-lightning-free, acp-opencode-rupa:opencode/nemotron-3.5-lightning-free, acp-opencode:opencode/mimo-v2.6-flash-free, acp-opencode-rupa:opencode/mimo-v2.6-flash-free, claude-code:claude-haiku-5-5',
    needs: '',
    effort: 'low',
  },
};
const swap = (lanes: string) => lanes.replace(QWEN_LEAD, QWEN);
const front = (lanes: string) => [QWEN, AG, ...lanes.split(',').map((l) => l.trim()).filter((l) => l !== QWEN && l !== QWEN_LEAD && l !== AG)].join(', ');
type Config = 'A' | 'B' | 'C';
export const CONFIGS: Record<Config, { spread: string; trusted: string[]; lanes: (id: string) => string; words: string }> = {
  A: { spread: '', trusted: [], lanes: (id) => LIVE[id]!.lanes, words: 'current: spread_lanes empty; Smart/Average name hermes-lead' },
  B: { spread: `${QWEN}, ${AG}`, trusted: ['cloudroom-roster'], lanes: (id) => (id === 'smart' || id === 'average' ? swap(LIVE[id]!.lanes) : LIVE[id]!.lanes), words: 'proposal: spread_lanes Qwen, Antigravity; Roster trusted; hermes-lead -> hermes-agent in place' },
  C: { spread: `${QWEN}, ${AG}`, trusted: ['cloudroom-roster'], lanes: (id) => (id === 'smart' || id === 'average' ? front(LIVE[id]!.lanes) : LIVE[id]!.lanes), words: 'B, plus Qwen then Antigravity at the front of Smart and Average' },
};

const DAY = 86_400_000;
const HOUR = 3_600_000;

class Cloud implements CloudroomPort {
  used: Record<string, number> = {};
  constructor(
    readonly clock: { t: number },
    readonly machine: Machine,
  ) {}
  list(p: string): CatalogModel[] | null {
    const o = OBS[this.machine].providers[p];
    if (!o || o.error) return null;
    if (NOT_READY.has(p)) return [];
    const names = o.models;
    return [...new Set(names)].map((model, i) => ({ model, isDefault: i === 0, permissionModes: MODES[p] }));
  }
  async threadCatalog(_t: string, providers: string[]) {
    const out = new Map<string, CatalogModel[]>();
    for (const p of providers) {
      const l = this.list(p);
      if (l) out.set(p, l);
    }
    return out;
  }
  async providers() {
    return Object.keys(OBS[this.machine].providers).filter((p) => !NOT_READY.has(p));
  }
  async models(p: string) {
    return this.list(p) ?? [];
  }
  readings: Record<string, () => QuotaReading> = {};
  async usageLimits() {
    return Object.fromEntries(Object.entries(this.readings).map(([k, f]) => [k, f()]));
  }
  moved: { provider: string; model: string }[] = [];
  async updateThread(_t: string, provider: string, model: string | null) {
    if (!model) throw new Error('no model');
    this.moved.push({ provider, model });
  }
  async stopThread() {}
  async sendMessage() {}
  async threadStatus() {
    return 'idle';
  }
  async tokenCounters(): Promise<TokenCounters | null> {
    return null;
  }
  async recheck() {}
  async retryTurn() {}
  async compactThread() {}
  async turnActivity(): Promise<TurnActivity> {
    return { progressSeq: 1, progressAt: this.clock.t, watchdog: null };
  }
  async latestTurnRequestId() {
    return null;
  }
  async turnWaitingOn() {
    return null;
  }
  async threadGoal() {
    return null;
  }
  async restartTurn() {
    return null;
  }
}

interface Scenario {
  name: string;
  machine?: Machine;
  mode?: string;
  preset?: string;
  /** Roster's spawn metadata (stamped origin cloudroom-roster). */
  roster?: Record<string, unknown>;
  priority?: 1 | 2;
  pinned?: boolean;
  /** A preset given by hand before the first dispatch. */
  manualPreset?: string;
  /** Lanes to use for this preset instead of the config's. */
  lanesOverride?: string;
}

const SCENARIOS: Scenario[] = [
  { name: 'Smart, first dispatch', preset: 'smart' },
  { name: 'Average, first dispatch', preset: 'average' },
  { name: 'Super Smart, first dispatch', preset: 'super-smart' },
  { name: 'Lightweight, first dispatch', preset: 'lightweight' },
  { name: 'Roster P1 + smart (fixture smart_priority_1)', roster: { priority: 1, role: 'coder', preset: 'smart' } },
  { name: 'Roster P2 + average (fixture average_priority_2)', roster: { priority: 2, role: 'reviewer', preset: 'average' } },
  { name: 'no preset, claude-code sonnet, P1', priority: 1 },
  { name: 'no preset, claude-code sonnet, P2', priority: 2 },
  // Controls.
  { name: 'CONTROL rupa: Smart', machine: 'rupa', preset: 'smart' },
  { name: 'CONTROL rupa: Average', machine: 'rupa', preset: 'average' },
  { name: 'CONTROL rupa: no preset P2', machine: 'rupa', priority: 2 },
  { name: 'CONTROL macstudio: Smart', machine: 'macstudio', preset: 'smart' },
  { name: 'CONTROL full mode: Smart', mode: 'full', preset: 'smart' },
  { name: 'CONTROL full mode: Average', mode: 'full', preset: 'average' },
  { name: 'CONTROL full mode: no preset P2', mode: 'full', priority: 2 },
  { name: 'CONTROL auto mode: Smart', mode: 'auto', preset: 'smart' },
  { name: 'CONTROL auto mode: Average', mode: 'auto', preset: 'average' },
  { name: 'CONTROL auto mode: no preset P2', mode: 'auto', priority: 2 },
  { name: 'CONTROL pinned pick (claude sonnet), Smart', preset: 'smart', pinned: true },
  { name: 'CONTROL manual preset Average, Roster says smart P1', manualPreset: 'average', roster: { priority: 1, role: 'coder', preset: 'smart' } },
  { name: 'CONTROL long_context: Super Smart with Qwen and Antigravity in front', preset: 'super-smart', lanesOverride: `${QWEN}, ${AG}, ${LIVE['super-smart']!.lanes}` },
];

const laneKey = (l: { provider: string; model: string | null }) => `${l.provider}:${l.model}`;

async function run(config: Config, pressure: boolean, sc: Scenario) {
  const machine = sc.machine ?? 'minibox';
  const host = OBS[machine].hostId;
  const mode = sc.mode ?? 'accept-edits';
  const clock = { t: Date.UTC(2026, 11, 17, 12) };
  const reset = clock.t + 4.5 * DAY;
  const cloud = new Cloud(clock, machine);
  const db = new Database(':memory:');
  runMigrations(db);
  seedPolicies(db, clock.t);
  const core = new GovernorCore(db, cloud, { now: () => clock.t });
  const cfg = CONFIGS[config];
  updateSettings(db, { spread_lanes: cfg.spread, tier_metadata_plugins: cfg.trusted, quota_poll_ms: 60_000 });
  upsertPolicy(db, { id: 'antigravity', provider: 'acp-antigravity', model_pattern: '*', quota_provider: 'acp-antigravity', max_concurrent: 4 }, clock.t);
  for (const id of ['claude-code', 'codex']) upsertPolicy(db, { id, min_launch_interval_ms: 0 }, clock.t);
  setSource(db, { id: 'custom:qwen4-think', kind: 'local' }, clock.t);
  setSource(db, { id: 'custom:qwick-litellm', kind: 'local' }, clock.t);
  setSource(db, { id: 'opencode-free', kind: 'free' }, clock.t);
  await core.syncProviders();
  for (const id of Object.keys(LIVE)) upsertPreset(db, { id, name: id, lanes: id === sc.preset && sc.lanesOverride ? sc.lanesOverride : cfg.lanes(id), needs: LIVE[id]!.needs, effort: LIVE[id]!.effort }, clock.t);
  // Accounts: normal (room everywhere) or under pressure (Claude over its pace line, Codex past
  // its daily cap: 14 points since the account's day began). Antigravity records no use.
  const week = (used: number, resetsAt = reset): QuotaReading => ({ status: 'ok', windows: [{ label: '7d', usedPercent: used, resetsAt }] });
  let codex = pressure ? 25 : 15;
  cloud.readings = { 'claude-code': () => week(pressure ? 40 : 15), codex: () => week(codex), 'acp-antigravity': () => week(0, clock.t + 7 * DAY) };
  // A thread on this machine first, so its accounts are read there too.
  await core.decide({ threadId: 'seen', attempt: 'start-turn', providerId: 'claude-code', model: 'claude-sonnet-5-5', fromComposer: false, title: 'seen', projectId: 'p', parentThreadId: null, originPluginId: null, metadata: null, hostId: host });
  await core.threadEnded('seen', 'thread idle');
  await core.pollQuotas(clock.t, undefined, true);
  clock.t += 2 * HOUR;
  if (pressure) codex = 40;
  await core.pollQuotas(clock.t, undefined, true);

  if (sc.preset) core.setThreadPreset('t', sc.preset);
  if (sc.manualPreset) core.setThreadPreset('t', sc.manualPreset);
  const p2 = sc.roster ? false : (sc.priority ?? 2) === 2;
  const input: DispatchInput = {
    threadId: 't', attempt: 'start-turn', providerId: 'claude-code', model: 'claude-sonnet-5-5', fromComposer: false, initiator: 'agent',
    title: 't', projectId: 'p', parentThreadId: p2 ? 'lead' : null, originPluginId: sc.roster ? 'cloudroom-roster' : null, metadata: null,
    // As the dispatch hook does: Roster's namespace is read only when it is in tier_metadata_plugins.
    originMetadata: sc.roster && cfg.trusted.includes('cloudroom-roster') ? { pluginId: 'cloudroom-roster', data: sc.roster } : null, hostId: host, permissionMode: mode, pinned: !!sc.pinned,
  };
  const d = await core.decide(input);
  const row = db.prepare(`SELECT priority, preset FROM thread_class WHERE thread_id = 't'`).get() as { priority: number; preset: string | null };
  const events = (kind: string) => (db.prepare(`SELECT detail FROM governor_events WHERE kind = ? AND thread_id = 't' ORDER BY id`).all(kind) as { detail: string }[]).map((e) => e.detail);
  const moved = cloud.moved[0] ?? null;
  const lane = moved ?? { provider: 'claude-code', model: 'claude-sonnet-5-5' };
  // Its next dispatch, on the lane it was given: does it start?
  let then = '';
  if (moved) {
    clock.t += 1000;
    const d2 = await core.decide({ ...input, providerId: moved.provider, model: moved.model, pinned: false });
    then = d2.action === 'proceed' ? 'then starts' : `then waits (${d2.reason.replace(/^Optimus: /, '')})`;
  }
  const preset = row.preset ? getPreset(db, row.preset)! : null;
  let kind = 'FIRST CHOICE';
  let why = '';
  /** The preset's lanes in order, each with why it can or can't take the thread now. */
  let order: string[] = [];
  if (sc.pinned) kind = 'PINNED: never moved';
  else if (preset) {
    const catalog = await core.catalogForPreset('t', preset, host);
    const cands = core.presetCandidates(preset, host, catalog, null, mode);
    const first = cands[0]!;
    order = cands.map((c) => `${laneKey(c.lane)}: ${c.usable ? laneOpen(core, c.lane, 't', row.priority as 1 | 2, host, clock.t, core.settings(), true).why : c.why}`);
    const chosen = cands.find((c) => c.lane.provider === lane.provider && c.lane.model === lane.model);
    if (!chosen || cands.indexOf(chosen) > 0 || d.action === 'wait' && !moved) {
      kind = `FALLBACK from ${laneKey(first.lane)}`;
      const skipped = cands.slice(0, chosen ? cands.indexOf(chosen) : cands.length).map((c) => `${laneKey(c.lane)}: ${c.usable ? laneOpen(core, c.lane, 't', row.priority as 1 | 2, host, clock.t, core.settings(), true).why : c.why}`);
      why = skipped.join('; ');
    }
  } else if (moved) {
    kind = 'FALLBACK from claude-code:claude-sonnet-5-5';
    why = events('rerouted')[0] ?? '';
  }
  const result =
    sc.pinned || (!moved && d.action === 'proceed')
      ? `stays on ${laneKey(lane)} and starts`
      : moved
        ? `-> ${laneKey(moved)} (${then})`
        : `waits on ${laneKey(lane)}: ${d.action === 'wait' ? d.reason.replace(/^Optimus: /, '') : ''}${events('no_lane')[0] ? ` | no other lane: ${events('no_lane')[0]}` : ''}`;
  return { result, kind, why, order, priority: row.priority, preset: row.preset, moved, d };
}

describe('routing verification: new dispatches, configs A/B/C, observed catalogs', () => {
  it('reports each config, capacity and scenario', async () => {
    const out: Record<string, Awaited<ReturnType<typeof run>>> = {};
    const lines: string[] = [];
    for (const config of ['A', 'B', 'C'] as Config[]) {
      lines.push('', `=== Config ${config}: ${CONFIGS[config].words}`);
      for (const pressure of [false, true]) {
        lines.push(`--- ${pressure ? 'PRESSURE (claude over pace, codex past its daily cap)' : 'NORMAL capacity'}`);
        for (const sc of SCENARIOS) {
          const r = await run(config, pressure, sc);
          out[`${config}|${pressure ? 'P' : 'N'}|${sc.name}`] = r;
          lines.push(`${sc.name} [P${r.priority}${r.preset ? `, ${r.preset}` : ''}, ${sc.mode ?? 'accept-edits'}, ${sc.machine ?? 'minibox'}]: ${r.result} :: ${r.kind}${r.why ? ` :: ${r.why}` : ''}`);
        }
      }
    }
    console.log(lines.join('\n'));
    const at = (c: Config, p: 'N' | 'P', n: string) => out[`${c}|${p}|${n}`]!;
    for (const c of ['A', 'B', 'C'] as Config[])
      for (const p of ['N', 'P'] as const) {
        // Never Qwen or Antigravity for auto; never anything for a pinned pick; a manual preset wins.
        for (const n of ['CONTROL auto mode: Smart', 'CONTROL auto mode: Average', 'CONTROL auto mode: no preset P2'])
          expect(at(c, p, n).moved?.provider ?? '').not.toMatch(/hermes|antigravity|opencode/);
        expect(at(c, p, 'CONTROL pinned pick (claude sonnet), Smart').moved).toBeNull();
        expect(at(c, p, 'CONTROL manual preset Average, Roster says smart P1').preset).toBe('average');
        // Qwen is never chosen where it isn't listed, nor for a task needing long_context.
        for (const n of ['CONTROL rupa: Smart', 'CONTROL rupa: Average', 'CONTROL rupa: no preset P2', 'CONTROL macstudio: Smart'])
          expect(at(c, p, n).moved?.provider ?? '').not.toBe('acp-hermes-agent');
        expect(at(c, p, 'CONTROL long_context: Super Smart with Qwen and Antigravity in front').moved?.provider ?? '').not.toBe('acp-hermes-agent');
      }
  }, 120_000);
});

describe('Average only, full catalogs: A (current) vs B (hermes-lead -> hermes-agent in place)', () => {
  it('reports lane order, each skip, first choice or fallback, per machine, capacity and mode', async () => {
    const lines: string[] = [];
    const got: Record<string, Awaited<ReturnType<typeof run>>> = {};
    for (const machine of ['minibox', 'rupa', 'macstudio'] as Machine[])
      for (const config of ['A', 'B'] as Config[])
        for (const pressure of [false, true])
          for (const mode of ['accept-edits', 'full']) {
            const r = await run(config, pressure, { name: 'Average', preset: 'average', machine, mode });
            got[`${machine}|${config}|${pressure ? 'P' : 'N'}|${mode}`] = r;
            lines.push('', `${machine} ${config} ${pressure ? 'PRESSURE' : 'normal'} ${mode}: ${r.result} :: ${r.kind}`, ...r.order.map((o, i) => `   ${i + 1}. ${o}`));
          }
    console.log(lines.join('\n'));
    const lane = (k: string) => (got[k]!.moved ? laneKey(got[k]!.moved!) : null);
    // acp-opencode is full only: in full mode its free model is the first choice where listed.
    for (const m of ['minibox', 'rupa', 'macstudio']) for (const c of ['A', 'B']) for (const p of ['N', 'P']) expect(lane(`${m}|${c}|${p}|full`)).toBe('acp-opencode:opencode/deepseek-v4.1-flash-free');
    // accept-edits on minibox: A falls to codex terra while codex has room, B to Qwen on hermes-agent.
    expect(lane('minibox|A|N|accept-edits')).toBe('codex:gpt-6.1-terra');
    // Under pressure codex is past its daily cap: a lane without room is skipped, so A is not moved there and waits (it does not start off its preset either).
    expect(lane('minibox|A|P|accept-edits')).toBeNull();
    expect(got['minibox|A|P|accept-edits']!.result).toMatch(/waits on .*no average model has room now/);
    for (const p of ['N', 'P']) expect(lane(`minibox|B|${p}|accept-edits`)).toBe(QWEN);
  }, 120_000);
});
