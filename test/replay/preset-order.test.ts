// Replay only (compat/21-24-roster): Roster-assigned starts (cloudroom-roster 139ba52 fixtures)
// routed by the four presets, the live order (agent-scratch/optimus-e2e/live-presets.json, read
// only) against a minimal change that puts local Qwen4 on acp-hermes-agent first where capable and
// Antigravity next. One day, on macmini (host_pba9zrc52x), through the real GovernorCore.
//
// Roster's SpawnRequest sets no provider, model or permission mode, so each case runs with the
// thread at auto, accept-edits and full; a thread starts on the project's default lane
// (assumed claude-code:claude-sonnet-5-5) and its preset moves it. Preset routing does not check
// permission mode (finding): "mode-incompatible" counts starts on a harness lacking the thread's
// mode. "proposed + check" emulates such a check in the replay only (the machine's list leaves
// out harnesses lacking the mode); it is not code in Optimus.
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { GovernorCore, type CloudroomPort, type DispatchInput, type TokenCounters } from '../../src/core/governor.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { getPreset, upsertPreset, type CatalogModel } from '../../src/core/presets.js';
import type { QuotaReading } from '../../src/core/quota.js';
import { runMigrations, seedPolicies } from '../../src/core/schema.js';
import { updateSettings } from '../../src/core/settings.js';
import { setSource } from '../../src/core/upstreams.js';
import type { TurnActivity } from '../../src/core/stall.js';

const HOST = 'host_pba9zrc52x';
const STEP = 5 * 60_000;
const DAY = 86_400_000;
const ALL = ['accept-edits', 'auto', 'full'];
const MODES: Record<string, string[]> = {
  'claude-code': ALL,
  codex: ALL,
  'acp-antigravity': ['accept-edits', 'full'],
  'acp-hermes-agent': ['accept-edits', 'full'],
  'acp-hermes-lead': ['accept-edits', 'full'],
  'acp-opencode': ['full'],
  'acp-opencode-rupa': ['accept-edits', 'full'],
};
const FREE = ['deepseek-v4.1-flash-free', 'iceman-free', 'hy4-flash-free', 'muse-ember-1.1-free', 'nemotron-3.5-lightning-free', 'mimo-v2.6-flash-free'].map((m) => `opencode/${m}`);
/** macmini's lists. acp-hermes-lead is not ready, so it lists nothing. */
const MACMINI: Record<string, string[]> = {
  'claude-code': ['claude-sonnet-5-5', 'claude-fable-5-2', 'claude-opus-5-5', 'claude-haiku-5-5'],
  codex: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
  'acp-hermes-agent': ['custom:qwen4-think:default_model', 'custom:qwick-litellm:macstudio/qwen4'],
  'acp-antigravity': ['gemini-helium'],
  'acp-opencode': FREE,
  'acp-opencode-rupa': FREE,
};
const READY = Object.keys(MACMINI);
/** Windows used per step by one running thread, and where each account starts (day 3 of 7). */
const ACCOUNTS: Record<string, { start: number; perStep: number }> = {
  'claude-code': { start: 35, perStep: 0.06 },
  codex: { start: 45, perStep: 0.04 },
  'acp-antigravity': { start: 0, perStep: 0.03 },
};

const QWEN = 'acp-hermes-agent:custom:qwen4-think:default_model';
const AG = 'acp-antigravity:gemini-helium';
/** Live lanes (live-presets.json) and the proposed ones. */
export const PRESETS: Record<string, { old: string; proposed: string; why: string }> = {
  'super-smart': {
    old: 'codex:gpt-6.3-astra, claude-code:claude-fable-5-2, claude-code:claude-opus-5-5',
    proposed: `${AG}, codex:gpt-6.3-astra, claude-code:claude-fable-5-2, claude-code:claude-opus-5-5`,
    why: 'needs long_context: Qwen4 Think has no known context window, so it is not capable; Gemini is known at 1M',
  },
  smart: {
    old: 'codex:gpt-6.2-sol, claude-code:claude-sonnet-5-5, acp-antigravity:gemini-helium, acp-hermes-lead:custom:qwen4-think:default_model',
    proposed: `${QWEN}, ${AG}, codex:gpt-6.2-sol, claude-code:claude-sonnet-5-5`,
    why: 'the not-ready acp-hermes-lead Qwen lane becomes the ready acp-hermes-agent one, first; Antigravity moves up to second',
  },
  average: {
    old: 'acp-opencode:opencode/deepseek-v4.1-flash-free, acp-opencode-rupa:opencode/deepseek-v4.1-flash-free, acp-opencode:opencode/iceman-free, acp-opencode-rupa:opencode/iceman-free, acp-hermes-lead:custom:qwen4-think:default_model, codex:gpt-6.1-terra, codex:gpt-6-luna',
    proposed: `${QWEN}, ${AG}, acp-opencode:opencode/deepseek-v4.1-flash-free, acp-opencode-rupa:opencode/deepseek-v4.1-flash-free, acp-opencode:opencode/iceman-free, acp-opencode-rupa:opencode/iceman-free, codex:gpt-6.1-terra, codex:gpt-6-luna`,
    why: 'acp-hermes-lead Qwen (not ready) replaced by acp-hermes-agent Qwen, first; Antigravity added second',
  },
  lightweight: {
    old: 'acp-opencode:opencode/hy4-flash-free, acp-opencode-rupa:opencode/hy4-flash-free, acp-opencode:opencode/muse-ember-1.1-free, acp-opencode-rupa:opencode/muse-ember-1.1-free, acp-opencode:opencode/nemotron-3.5-lightning-free, acp-opencode-rupa:opencode/nemotron-3.5-lightning-free, acp-opencode:opencode/mimo-v2.6-flash-free, acp-opencode-rupa:opencode/mimo-v2.6-flash-free, claude-code:claude-haiku-5-5',
    proposed: `${QWEN}, ${AG}, acp-opencode:opencode/hy4-flash-free, acp-opencode-rupa:opencode/hy4-flash-free, acp-opencode:opencode/muse-ember-1.1-free, acp-opencode-rupa:opencode/muse-ember-1.1-free, acp-opencode:opencode/nemotron-3.5-lightning-free, acp-opencode-rupa:opencode/nemotron-3.5-lightning-free, acp-opencode:opencode/mimo-v2.6-flash-free, acp-opencode-rupa:opencode/mimo-v2.6-flash-free, claude-code:claude-haiku-5-5`,
    why: 'Qwen and Antigravity added first and second',
  },
};
const LIVE_NEEDS: Record<string, string> = { 'super-smart': 'long_context', smart: '', average: '', lightweight: '' };
const LIVE_EFFORT: Record<string, 'high' | 'low' | null> = { 'super-smart': 'high', smart: 'high', average: null, lightweight: 'low' };
/** cloudroom-roster 139ba52 test/fixtures/first-dispatch-metadata.json, the ones naming each preset. */
const ROSTER: Record<string, { priority: 1 | 2; role?: string }[]> = {
  'super-smart': [{ priority: 1, role: 'coder' }],
  smart: [{ priority: 1, role: 'coder' }, { priority: 2 }],
  average: [{ priority: 2, role: 'reviewer' }],
  lightweight: [{ priority: 2, role: 'ops' }],
};

type Variant = 'current' | 'proposed' | 'proposed + check';
interface Run {
  starts: Record<string, number>;
  incompatible: number;
  waits: number;
  waitMin: number;
  excluded: string[];
}

class Cloud implements CloudroomPort {
  used = new Map(Object.entries(ACCOUNTS).map(([k, v]) => [k, v.start]));
  lane = new Map<string, { provider: string; model: string }>();
  constructor(
    readonly clock: { t: number },
    readonly reset: number,
    readonly mode: string,
    readonly check: boolean,
  ) {}
  async usageLimits(): Promise<Record<string, QuotaReading>> {
    const out: Record<string, QuotaReading> = {};
    for (const [id, u] of this.used) out[id] = { status: 'ok', windows: [{ label: '7d', usedPercent: Math.round(u * 10) / 10, resetsAt: this.reset }] };
    return out;
  }
  async providers() {
    return READY;
  }
  async models(p: string): Promise<CatalogModel[]> {
    return (MACMINI[p] ?? []).map((model, i) => ({ model, isDefault: i === 0, permissionModes: MODES[p] }));
  }
  async threadCatalog(_t: string, providers: string[]): Promise<Map<string, CatalogModel[]>> {
    const out = new Map<string, CatalogModel[]>();
    for (const p of providers) {
      if (!MACMINI[p]) continue;
      // The emulated check: a harness lacking the thread's mode offers it nothing.
      out.set(p, this.check && !MODES[p]!.includes(this.mode) ? [] : await this.models(p));
    }
    return out;
  }
  async updateThread(threadId: string, provider: string, model: string | null) {
    if (!model) throw new Error('no model');
    this.lane.set(threadId, { provider, model });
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
  private seq = 0;
  async turnActivity(): Promise<TurnActivity> {
    return { progressSeq: ++this.seq, progressAt: this.clock.t, watchdog: null };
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

async function run(preset: string, mode: string, variant: Variant, threads = 6): Promise<Run> {
  const start = Date.UTC(2026, 11, 16);
  const clock = { t: start };
  const cloud = new Cloud(clock, start + 4.5 * DAY, mode, variant === 'proposed + check');
  const db = new Database(':memory:');
  runMigrations(db);
  seedPolicies(db, start);
  const core = new GovernorCore(db, cloud, { now: () => clock.t });
  updateSettings(db, { tier_metadata_plugins: ['cloudroom-roster'], quota_poll_ms: STEP, missing_grace_ms: 0 });
  upsertPolicy(db, { id: 'antigravity', provider: 'acp-antigravity', model_pattern: '*', quota_provider: 'acp-antigravity', max_concurrent: 4 }, start);
  for (const id of ['custom:qwen4-think', 'custom:qwick-litellm']) setSource(db, { id, kind: 'local' }, start);
  await core.syncProviders();
  const lanes = variant === 'current' ? PRESETS[preset]!.old : PRESETS[preset]!.proposed;
  upsertPreset(db, { id: preset, name: preset, lanes, needs: LIVE_NEEDS[preset]!, effort: LIVE_EFFORT[preset]! }, start);
  await core.pollQuotas(start, undefined, true);

  const r: Run = { starts: {}, incompatible: 0, waits: 0, waitMin: 0, excluded: [] };
  const p = getPreset(db, preset)!;
  for (const c of core.presetCandidates(p, HOST, await cloud.threadCatalog('x', [...new Set(lanes.split(',').map((l) => l.trim().split(':')[0]!))]), null)) {
    const name = `${c.lane.provider}:${c.lane.model}`;
    if (!c.usable) r.excluded.push(`${name}: ${variant === 'proposed + check' && !MODES[c.lane.provider]?.includes(mode) ? `lacks ${mode} permission (emulated check)` : c.why}`);
    else if (!MODES[c.lane.provider]!.includes(mode)) r.excluded.push(`${name}: lacks ${mode} permission, NOT checked by preset routing`);
  }

  const fx = ROSTER[preset]!;
  const ts = Array.from({ length: threads }, (_, i) => ({ id: `${preset}-${i}`, meta: { ...fx[i % fx.length]!, preset }, running: 0, askAt: start, wantSince: start }));
  for (const t of ts) cloud.lane.set(t.id, { provider: 'claude-code', model: 'claude-sonnet-5-5' });
  const end = start + DAY;
  while (clock.t < end) {
    clock.t += STEP;
    for (const t of ts) {
      if (t.running <= 0) continue;
      const l = cloud.lane.get(t.id)!;
      if (cloud.used.has(l.provider)) cloud.used.set(l.provider, Math.min(100, cloud.used.get(l.provider)! + ACCOUNTS[l.provider]!.perStep));
      if (--t.running === 0) {
        await core.threadEnded(t.id, 'thread idle');
        t.wantSince = clock.t;
        t.askAt = clock.t;
      }
    }
    await core.tick();
    for (const t of ts) {
      if (t.running > 0 || clock.t < t.askAt) continue;
      const l = cloud.lane.get(t.id)!;
      const input: DispatchInput = {
        threadId: t.id, attempt: 'start-turn', providerId: l.provider, model: l.model, fromComposer: false, initiator: 'agent',
        title: t.id, projectId: 'p', parentThreadId: null, originPluginId: 'cloudroom-roster', metadata: null,
        originMetadata: { pluginId: 'cloudroom-roster', data: t.meta }, hostId: HOST, permissionMode: mode,
      };
      const d = await core.decide(input);
      const moved = cloud.lane.get(t.id)!.provider !== l.provider || cloud.lane.get(t.id)!.model !== l.model;
      if (d.action === 'wait') {
        if (!moved) r.waits++;
        t.askAt = clock.t + STEP;
        continue;
      }
      const key = `${l.provider}:${l.model}`;
      r.starts[key] = (r.starts[key] ?? 0) + 1;
      if (!MODES[l.provider]!.includes(mode)) r.incompatible++;
      r.waitMin += (clock.t - t.wantSince) / 60_000;
      t.running = 6;
    }
  }
  return r;
}

describe('preset order replay: Roster starts, live vs proposed, per permission mode', () => {
  it('reports starts by lane, waits and exclusions', async () => {
    const lines: string[] = [];
    const out: Record<string, Run> = {};
    for (const preset of Object.keys(PRESETS))
      for (const mode of ALL)
        for (const v of ['current', 'proposed', 'proposed + check'] as Variant[]) {
          const r = await run(preset, mode, v);
          out[`${preset}|${mode}|${v}`] = r;
          const starts = Object.entries(r.starts).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}=${n}`).join(' ');
          const total = Object.values(r.starts).reduce((a, b) => a + b, 0);
          lines.push(`${preset.padEnd(11)} ${mode.padEnd(12)} ${v.padEnd(16)} starts ${String(total).padStart(3)} [${starts}] mode-incompatible ${r.incompatible} waits ${r.waits} mean-wait ${total ? (r.waitMin / total).toFixed(1) : '-'}min`);
          if (r.excluded.length) lines.push(`${''.padEnd(41)} excluded: ${r.excluded.join(' | ')}`);
        }
    console.log(['', ...lines].join('\n'));
    // Qwen is never a Super Smart start (long_context not known); it is one elsewhere when the mode allows.
    for (const mode of ALL) expect(Object.keys(out[`super-smart|${mode}|proposed`]!.starts).some((k) => k.startsWith('acp-hermes-agent'))).toBe(false);
    for (const preset of ['smart', 'average', 'lightweight'])
      for (const mode of ['accept-edits', 'full']) expect(out[`${preset}|${mode}|proposed`]!.starts[QWEN] ?? 0).toBeGreaterThan(0);
    // The finding: without a permission check, preset routing starts auto threads on harnesses without auto.
    expect(out['smart|auto|proposed']!.incompatible).toBeGreaterThan(0);
    for (const k of Object.keys(out)) if (k.endsWith('proposed + check')) expect(out[k]!.incompatible).toBe(0);
  }, 120_000);
});
