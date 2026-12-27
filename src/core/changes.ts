// The change log. Every change from the page, Ask, the CLI or an agent is a list of operations.
// Applying one records what undoes it; a change from an agent or from Ask waits as a proposal
// until someone applies it on the page. Undo applies the recorded inverse.

import { laneName, type GovernorCore, type HandState } from './governor.js';
import { quotaView } from './quota.js';
import { checkLane, type Snapshot } from './insight.js';
import { PRIORITY_NAMES, SETTING_LABELS, laneLabel } from './labels.js';
import { deletePolicy, getPolicy, PolicyError, upsertPolicy, type Lane } from './policies.js';
import { deletePreset, getPreset, PresetError, upsertPreset, type PresetInput } from './presets.js';
import { accountPaceWords, SettingsError, updateSettings, type GovernorSettings } from './settings.js';
import type { PolicyInput, Priority } from './types.js';
import { getModelGrade, GRADE_NAMES, GRADES, setModelGrade, type Grade } from './grades.js';
import { getSource, setSource, SOURCE_KINDS, sourceLabel, SourceError, type SourceKind } from './upstreams.js';
import { deleteKey, getKey, KeyError, normalizeKey, setKey, type PaidKey } from './keys.js';
import { deleteRoute, getRoute, normalizeRoute, RouteError, setRoute, type Route, type RouteInput } from './routes.js';

export type ChangeOp =
  | { kind: 'settings'; patch: Record<string, unknown> }
  | { kind: 'accountPace'; account: string; value: GovernorSettings['account_pace'][string] | null }
  | { kind: 'policy'; input: PolicyInput }
  | { kind: 'policyDelete'; id: string }
  | { kind: 'preset'; input: PresetInput }
  | { kind: 'presetDelete'; id: string }
  /** One bulk replacement; the exact rows are kept for undo. Pins and stored lanes stay intact. */
  | { kind: 'presetTransfer'; from: string; to: string; active: string[]; seen: string[]; fallbacks: string[]; isDefault: boolean }
  | { kind: 'threadPriority'; threadId: string; priority: Priority; reason?: string | null }
  | { kind: 'threadPreset'; threadId: string; preset: string | null }
  /** `was` is set only on the undo of a move: the pin and home to put back. A move asked for pins the thread. */
  | { kind: 'threadMove'; threadId: string; provider: string; model: string | null; was?: HandState }
  | { kind: 'source'; id: string; sourceKind: SourceKind; quota_provider?: string | null }
  | { kind: 'modelGrade'; provider: string; model: string; grade: Grade | null }
  | { kind: 'paidKey'; input: PaidKeyInput }
  | { kind: 'paidKeyDelete'; id: string }
  | { kind: 'route'; input: RouteInput }
  | { kind: 'routeDelete'; id: string };

type PaidKeyInput = Partial<PaidKey> & { id: string; source: string };

const usdWords = (n: number | null) => (n === null ? 'none' : `$${n}`);
const keyWords = (k: Partial<PaidKey>) =>
  `${k.source ?? '?'}: daily ${usdWords(k.daily_usd ?? null)}, weekly ${usdWords(k.weekly_usd ?? null)}, monthly ${usdWords(k.monthly_usd ?? null)}${k.enabled === false ? ' (off)' : ''}`;
function routeFromInput(input: RouteInput): Route {
  // Validates the way saving does, without saving.
  return { ...normalizeRoute(input), updated_at: 0 };
}
const routeWords = (r: Route) => `${r.exclusive ? 'only these: ' : ''}${r.steps.map((s) => `${s.label}${s.kind === 'normal' ? '' : ` (${s.kind})`}`).join(' → ')}`;

export type ChangeStatus = 'proposed' | 'applied' | 'undone' | 'discarded';
export type ChangeWho = 'you' | 'agent' | 'optimus';

export interface ChangeLine {
  /** What changes, in plain words. */
  label: string;
  before: string;
  after: string;
}

export interface Forecast {
  pools: { key: string; before: number | null; after: number | null; slackBefore: number | null; slackAfter: number | null }[];
  starts: { threadId: string; title: string | null }[];
  held: { threadId: string; title: string | null }[];
  stops: { threadId: string; title: string | null }[];
}

export interface ChangeRecord {
  id: number;
  at: number;
  title: string;
  /** What it costs, or why, in a sentence (from Ask or the agent that proposed it). */
  note: string | null;
  who: ChangeWho;
  source: string;
  threadId: string | null;
  status: ChangeStatus;
  ops: ChangeOp[];
  lines: ChangeLine[];
  forecast: Forecast | null;
  decidedAt: number | null;
  undoneAt: number | null;
  /** Whether Undo is offered: applied, and every operation has an inverse. */
  canUndo: boolean;
}

export class ChangeError extends Error {}

interface Row {
  id: number;
  at: number;
  title: string;
  detail: string | null;
  note: string | null;
  who: string;
  source: string;
  thread_id: string | null;
  status: string;
  ops: string;
  undo_ops: string | null;
  forecast: string | null;
  decided_at: number | null;
  undone_at: number | null;
}

// ------------------------------------------------------------------ describing

function fmtValue(key: string, v: unknown): string {
  if (key === 'account_pace') return accountPaceWords((v ?? {}) as GovernorSettings['account_pace']);
  if (v === null || v === undefined || v === '') return 'none';
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  if (typeof v === 'number' && /_pct$/.test(key) && v <= 1 && !/pace_reserve_pct|min_slack_pct|day_cap_pct/.test(key)) return `${Math.round(v * 100)}%`;
  if (Array.isArray(v)) return v.length ? v.join(', ') : 'none';
  return String(v);
}

const POLICY_NAMES: Record<string, string> = {
  display_name: 'name',
  max_concurrent: 'most running threads',
  reserved_slots: 'slots kept for urgent work',
  reserved_budget_pct: 'kept back for urgent threads',
  p2_pause_pct: 'hold background work at',
  p3_pause_pct: 'hold low-priority work at',
  hard_stop_pct: 'hard stop at',
  quota_provider: 'account',
  upstream: 'runs on',
  fallbacks: 'fallback models',
  enabled: 'on',
  min_launch_interval_ms: 'time between starts (ms)',
};

/** The change, line by line, against the governor's state now. */
export function describe(core: GovernorCore, ops: ChangeOp[]): ChangeLine[] {
  const db = core.db;
  const s = core.settings() as unknown as Record<string, unknown>;
  const lines: ChangeLine[] = [];
  // Optimus's record, else the title Cloudroom's list last gave (a thread Optimus never saw start).
  const title = (id: string) => (db.prepare(`SELECT title FROM thread_class WHERE thread_id = ?`).get(id) as { title: string | null } | undefined)?.title ?? core.listedTitles.get(id) ?? 'A thread';
  for (const op of ops) {
    switch (op.kind) {
      case 'accountPace':
        lines.push({ label: `Account pace: ${op.account}`, before: fmtValue('account_pace', core.settings().account_pace[op.account] ? { [op.account]: core.settings().account_pace[op.account] } : {}), after: op.value ? fmtValue('account_pace', { [op.account]: op.value }) : 'Default' });
        break;
      case 'settings':
        for (const [k, v] of Object.entries(op.patch)) {
          if (JSON.stringify(s[k]) === JSON.stringify(v)) continue;
          if (k === 'pace_reserve_pct') {
            lines.push({ label: 'How hard to use each account', before: usageTargetName(Number(s[k])), after: usageTargetName(Number(v)) });
            continue;
          }
          const label = SETTING_LABELS[k as keyof GovernorSettings]?.[0] ?? k;
          lines.push({ label, before: fmtValue(k, s[k]), after: fmtValue(k, v) });
        }
        break;
      case 'policy': {
        const p = getPolicy(db, op.input.id) as unknown as Record<string, unknown> | undefined;
        const name = (p?.display_name as string | undefined) ?? op.input.display_name ?? op.input.id;
        if (!p) {
          lines.push({ label: `New lane: ${name}`, before: 'none', after: `${op.input.provider ?? '*'} ${op.input.model_pattern ?? '*'}` });
          break;
        }
        for (const [k, v] of Object.entries(op.input)) {
          if (k === 'id' || p[k] === v || (typeof v === 'number' && typeof p[k] === 'number' && Math.abs(v - (p[k] as number)) < 1e-9)) continue;
          lines.push({ label: `${name}: ${POLICY_NAMES[k] ?? k.replace(/_/g, ' ')}`, before: fmtValue(k, p[k]), after: fmtValue(k, v) });
        }
        break;
      }
      case 'policyDelete':
        lines.push({ label: `Lane ${getPolicy(db, op.id)?.display_name ?? op.id}`, before: 'on', after: 'deleted' });
        break;
      case 'preset': {
        const p = getPreset(db, op.input.id);
        const name = p?.name ?? op.input.name ?? op.input.id;
        if (!p) {
          lines.push({ label: `New preset: ${name}`, before: 'none', after: lanesText(op.input.lanes ?? '') });
          break;
        }
        if (op.input.lanes !== undefined && op.input.lanes !== p.lanes) lines.push({ label: `${name} tries`, before: lanesText(p.lanes), after: lanesText(op.input.lanes) });
        if (op.input.name !== undefined && op.input.name !== p.name) lines.push({ label: `Preset name`, before: p.name, after: op.input.name });
        if (op.input.description !== undefined && op.input.description !== p.description) lines.push({ label: `${name}: what it's for`, before: p.description || 'none', after: op.input.description || 'none' });
        if (op.input.effort !== undefined && op.input.effort !== p.effort) lines.push({ label: `${name}: reasoning effort`, before: p.effort ?? 'as set', after: op.input.effort ?? 'as set' });
        if (op.input.needs !== undefined && op.input.needs !== p.needs) lines.push({ label: `${name}: needs`, before: p.needs || 'none', after: op.input.needs || 'none' });
        if (op.input.step_down !== undefined && op.input.step_down !== p.step_down) lines.push({ label: `${name}: may step down to`, before: p.step_down ?? 'never', after: op.input.step_down ?? 'never' });
        if (op.input.mode !== undefined && op.input.mode !== p.mode) lines.push({ label: `${name}: lanes`, before: p.mode === 'auto' ? 'kept up to date from the catalogs' : 'as listed by hand', after: op.input.mode === 'auto' ? 'kept up to date from the catalogs' : 'as listed by hand' });
        if (op.input.auto_order !== undefined && op.input.auto_order !== p.auto_order) lines.push({ label: `${name}: ordered overrides`, before: lanesText(p.auto_order) || 'none', after: lanesText(op.input.auto_order) || 'none' });
        if (op.input.auto_exclude !== undefined && op.input.auto_exclude !== p.auto_exclude) lines.push({ label: `${name}: never used`, before: lanesText(p.auto_exclude) || 'none', after: lanesText(op.input.auto_exclude) || 'none' });
        break;
      }
      case 'presetTransfer':
        lines.push({ label: 'Replace preset references', before: getPreset(db, op.from)?.name ?? op.from, after: getPreset(db, op.to)?.name ?? op.to });
        break;
      case 'presetDelete':
        lines.push({ label: `Preset ${getPreset(db, op.id)?.name ?? op.id}`, before: 'on', after: 'deleted' });
        break;
      case 'threadPriority': {
        const before = core.threadPriority(op.threadId);
        lines.push({ label: `${title(op.threadId)}: priority`, before: before === null ? 'not set' : PRIORITY_NAMES[before], after: PRIORITY_NAMES[op.priority] });
        break;
      }
      case 'threadPreset': {
        const before = core.threadPreset(op.threadId);
        const n = (id: string | null) => (id ? (getPreset(db, id)?.name ?? id) : 'none');
        lines.push({ label: `${title(op.threadId)}: preset`, before: n(before), after: n(op.preset) });
        break;
      }
      case 'threadMove': {
        const before = core.threadLane(op.threadId);
        lines.push({ label: `${title(op.threadId)}: model`, before: before ? laneLabel(before) : 'unknown', after: laneLabel({ provider: op.provider, model: op.model }) });
        break;
      }
      case 'paidKey': {
        const before = getKey(db, op.input.id);
        lines.push({ label: `Paid key ${op.input.label ?? op.input.id}`, before: before ? keyWords(before) : 'not set', after: keyWords({ ...(before ?? {}), ...op.input } as PaidKey) });
        break;
      }
      case 'paidKeyDelete': {
        const before = getKey(db, op.id);
        lines.push({ label: `Paid key ${before?.label ?? op.id}`, before: before ? keyWords(before) : 'not set', after: 'removed' });
        break;
      }
      case 'route': {
        const before = getRoute(db, op.input.id);
        lines.push({ label: `Route ${op.input.label ?? op.input.id}`, before: before ? routeWords(before) : 'not set', after: routeWords(routeFromInput(op.input)) });
        break;
      }
      case 'routeDelete': {
        const before = getRoute(db, op.id);
        lines.push({ label: `Route ${before?.label ?? op.id}`, before: before ? routeWords(before) : 'not set', after: 'removed' });
        break;
      }
      case 'modelGrade': {
        const before = getModelGrade(db, op.provider, op.model);
        lines.push({ label: `${op.model} on ${op.provider}: grade`, before: before ? `${GRADE_NAMES[before]} (set by you)` : 'worked out from the catalog', after: op.grade ? `${GRADE_NAMES[op.grade]} (set by you)` : 'worked out from the catalog' });
        break;
      }
      case 'source': {
        const before = getSource(db, op.id);
        lines.push({ label: `${sourceLabel(op.id)}: spent from`, before: before ? sourceKindWords(before.kind, before.quota_provider) : 'not set', after: sourceKindWords(op.sourceKind, op.quota_provider ?? null) });
        break;
      }
    }
  }
  return lines;
}

/** Where a source's models are spent, in plain words. */
export function sourceKindWords(kind: SourceKind, quota: string | null): string {
  if (kind === 'account') return `your ${quota ? providerLabelFor(quota) : 'subscription'} account`;
  if (kind === 'local') return 'your own machine';
  if (kind === 'free') return 'a free tier';
  if (kind === 'api') return 'pay per use';
  return 'not set';
}

function providerLabelFor(p: string): string {
  return laneLabel({ provider: p, model: null });
}

function lanesText(lanes: string): string {
  const parts = lanes
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  if (!parts.length) return 'none';
  return parts
    .map((p) => {
      const i = p.indexOf(':');
      return laneLabel(i < 0 ? { provider: p, model: null } : { provider: p.slice(0, i), model: p.slice(i + 1) });
    })
    .join(', then ');
}

/** The usage targets the page offers, as points kept back from each window's pace line. */
export const USAGE_TARGETS = [
  { id: 'careful', name: 'Careful', reserve: 25, ends: 75 },
  { id: 'balanced', name: 'Balanced', reserve: 10, ends: 90 },
  { id: 'all', name: 'Use it all', reserve: 2, ends: 98 },
] as const;

export function usageTargetName(reserve: number): string {
  const t = USAGE_TARGETS.find((x) => x.reserve === reserve);
  return t ? `${t.name} (ends near ${t.ends}%)` : `Ends near ${100 - reserve}%`;
}

// ------------------------------------------------------------------ applying

/** Validate the shape of each operation, and that the threads, presets and lanes it names exist. */
export function validateOps(core: GovernorCore, ops: unknown): ChangeOp[] {
  if (!Array.isArray(ops) || ops.length === 0) throw new ChangeError('a change needs at least one operation');
  if (ops.length > 30) throw new ChangeError('a change has at most 30 operations');
  const out: ChangeOp[] = [];
  // A thread Optimus has seen start, or one Cloudroom listed (Threads shows every thread, idle ones too).
  const hasThread = (id: unknown) => typeof id === 'string' && (core.listedThreads.has(id) || core.threadPriority(id) !== null);
  for (const raw of ops as Record<string, unknown>[]) {
    const kind = raw?.kind;
    switch (kind) {
      case 'settings':
        if (!raw.patch || typeof raw.patch !== 'object') throw new ChangeError('settings needs a patch');
        out.push({ kind, patch: raw.patch as Record<string, unknown> });
        break;
      case 'accountPace':
        if (typeof raw.account !== 'string' || !/^[a-z0-9][a-z0-9._@:-]*$/i.test(raw.account) || (raw.value !== null && (!raw.value || typeof raw.value !== 'object'))) throw new ChangeError('an account pace change needs its account and settings');
        out.push({ kind, account: raw.account, value: raw.value as GovernorSettings['account_pace'][string] | null });
        break;
      case 'policy':
        if (!raw.input || typeof (raw.input as { id?: unknown }).id !== 'string') throw new ChangeError('a lane change needs its id');
        out.push({ kind, input: raw.input as PolicyInput });
        break;
      case 'policyDelete':
      case 'presetDelete':
        if (typeof raw.id !== 'string') throw new ChangeError(`${kind} needs an id`);
        out.push({ kind, id: raw.id });
        break;
      case 'preset':
        if (!raw.input || typeof (raw.input as { id?: unknown }).id !== 'string') throw new ChangeError('a preset change needs its id');
        out.push({ kind, input: raw.input as PresetInput });
        break;
      case 'presetTransfer': {
        if (typeof raw.from !== 'string' || typeof raw.to !== 'string' || raw.from === raw.to || !getPreset(core.db, raw.from) || !getPreset(core.db, raw.to)) throw new ChangeError('a replacement needs two existing presets');
        for (const field of ['active', 'seen', 'fallbacks']) {
          if (!Array.isArray(raw[field]) || !(raw[field] as unknown[]).every((id) => typeof id === 'string' && id.length > 0)) throw new ChangeError('replacement references must be ids');
        }
        if (typeof raw.isDefault !== 'boolean') throw new ChangeError('replacement needs its default state');
        out.push({ kind, from: raw.from, to: raw.to, active: raw.active as string[], seen: raw.seen as string[], fallbacks: raw.fallbacks as string[], isDefault: raw.isDefault });
        break;
      }
      case 'threadPriority':
        if (!hasThread(raw.threadId)) throw new ChangeError('no such thread');
        if (![0, 1, 2, 3].includes(raw.priority as number)) throw new ChangeError('priority is 0 to 3');
        out.push({ kind, threadId: raw.threadId as string, priority: raw.priority as Priority, reason: typeof raw.reason === 'string' ? raw.reason.slice(0, 300) : null });
        break;
      case 'threadPreset':
        if (!hasThread(raw.threadId)) throw new ChangeError('no such thread');
        if (raw.preset !== null && (typeof raw.preset !== 'string' || !getPreset(core.db, raw.preset))) throw new ChangeError(`no preset named ${String(raw.preset)}`);
        out.push({ kind, threadId: raw.threadId as string, preset: raw.preset as string | null });
        break;
      case 'threadMove':
        if (!hasThread(raw.threadId)) throw new ChangeError('no such thread');
        if (typeof raw.provider !== 'string' || !raw.provider) throw new ChangeError('a move needs a provider');
        out.push({ kind, threadId: raw.threadId as string, provider: raw.provider, model: typeof raw.model === 'string' && raw.model ? raw.model : null });
        break;
      case 'paidKey': {
        const input = raw.input as PaidKeyInput | undefined;
        if (!input || typeof input.id !== 'string' || typeof input.source !== 'string') throw new ChangeError('a paid key needs an id and the source it pays for');
        try {
          normalizeKey(input, 0);
        } catch (err) {
          throw new ChangeError(err instanceof Error ? err.message : 'that paid key is not valid');
        }
        out.push({ kind, input });
        break;
      }
      case 'paidKeyDelete':
      case 'routeDelete':
        if (typeof raw.id !== 'string' || !raw.id) throw new ChangeError('a removal needs the id');
        out.push({ kind, id: raw.id });
        break;
      case 'route': {
        const input = raw.input as RouteInput | undefined;
        if (!input || typeof input.id !== 'string' || !Array.isArray(input.steps)) throw new ChangeError('a route needs an id and its steps');
        try {
          routeFromInput(input);
        } catch (err) {
          throw new ChangeError(err instanceof Error ? err.message : 'that route is not valid');
        }
        out.push({ kind, input });
        break;
      }
      case 'modelGrade': {
        if (typeof raw.provider !== 'string' || typeof raw.model !== 'string' || !raw.provider || !raw.model) throw new ChangeError('a grade change needs the provider and the model');
        if (raw.grade !== null && raw.grade !== undefined && !(GRADES as readonly string[]).includes(raw.grade as string)) throw new ChangeError(`a grade is one of ${GRADES.join(', ')}, or empty to clear it`);
        out.push({ kind, provider: raw.provider, model: raw.model, grade: (raw.grade ?? null) as Grade | null });
        break;
      }
      case 'source':
        if (typeof raw.id !== 'string' || !raw.id) throw new ChangeError('a source change needs its id');
        if (!SOURCE_KINDS.includes(raw.sourceKind as SourceKind)) throw new ChangeError(`a source is one of ${SOURCE_KINDS.join(', ')}`);
        out.push({ kind, id: raw.id, sourceKind: raw.sourceKind as SourceKind, quota_provider: typeof raw.quota_provider === 'string' ? raw.quota_provider : null });
        break;
      default:
        throw new ChangeError(`unknown operation ${String(kind)}`);
    }
  }
  return out;
}

function withoutStamp<T extends { updated_at: number }>(row: T): Omit<T, 'updated_at'> {
  const copy: Partial<T> = { ...row };
  delete copy.updated_at;
  return copy as Omit<T, 'updated_at'>;
}

/** What undoes each operation, from the state now (before it is applied). Null: no undo. */
function inverseOf(core: GovernorCore, op: ChangeOp): ChangeOp | null {
  const db = core.db;
  // An archived thread's class is read from its row, put back first.
  if ('threadId' in op) core.restoreSeen(op.threadId);
  switch (op.kind) {
    case 'accountPace':
      return { kind: 'accountPace', account: op.account, value: core.settings().account_pace[op.account] ?? null };
    case 'settings': {
      const s = core.settings() as unknown as Record<string, unknown>;
      return { kind: 'settings', patch: Object.fromEntries(Object.keys(op.patch).map((k) => [k, s[k]])) };
    }
    case 'policy': {
      const p = getPolicy(db, op.input.id);
      if (!p) return { kind: 'policyDelete', id: op.input.id };
      const input = withoutStamp(p);
      return { kind: 'policy', input };
    }
    case 'policyDelete': {
      const p = getPolicy(db, op.id);
      if (!p) return null;
      const input = withoutStamp(p);
      return { kind: 'policy', input };
    }
    case 'preset': {
      const p = getPreset(db, op.input.id);
      if (!p) return { kind: 'presetDelete', id: op.input.id };
      const input = withoutStamp(p);
      return { kind: 'preset', input };
    }
    case 'presetDelete': {
      const p = getPreset(db, op.id);
      if (!p) return null;
      const input = withoutStamp(p);
      return { kind: 'preset', input };
    }
    case 'presetTransfer':
      return { ...op, from: op.to, to: op.from };
    case 'threadPriority': {
      const r = db.prepare(`SELECT priority, priority_reason FROM thread_class WHERE thread_id = ?`).get(op.threadId) as { priority: Priority; priority_reason: string | null } | undefined;
      return r ? { kind: 'threadPriority', threadId: op.threadId, priority: r.priority, reason: r.priority_reason } : null;
    }
    case 'threadPreset':
      return { kind: 'threadPreset', threadId: op.threadId, preset: core.threadPreset(op.threadId) };
    case 'threadMove': {
      const l = core.threadLane(op.threadId);
      return l ? { kind: 'threadMove', threadId: op.threadId, provider: l.provider, model: l.model, was: core.handState(op.threadId) } : null;
    }
    case 'modelGrade':
      return { kind: 'modelGrade', provider: op.provider, model: op.model, grade: getModelGrade(db, op.provider, op.model) };
    case 'source': {
      const prev = getSource(db, op.id);
      return { kind: 'source', id: op.id, sourceKind: prev?.kind ?? 'unknown', quota_provider: prev?.quota_provider ?? null };
    }
    case 'paidKey':
    case 'paidKeyDelete': {
      const id = op.kind === 'paidKey' ? op.input.id : op.id;
      const prev = getKey(db, id);
      return prev ? { kind: 'paidKey', input: prev } : { kind: 'paidKeyDelete', id };
    }
    case 'route':
    case 'routeDelete': {
      const id = op.kind === 'route' ? op.input.id : op.id;
      const prev = getRoute(db, id);
      return prev ? { kind: 'route', input: prev } : { kind: 'routeDelete', id };
    }
  }
}

function applySync(core: GovernorCore, op: ChangeOp, by: string): void {
  const db = core.db;
  const now = core.clock.now();
  switch (op.kind) {
    case 'accountPace': {
      const entries = { ...core.settings().account_pace };
      if (op.value) entries[op.account] = op.value; else delete entries[op.account];
      updateSettings(db, { account_pace: entries });
      break;
    }
    case 'settings':
      updateSettings(db, op.patch);
      break;
    case 'policy':
      upsertPolicy(db, op.input, now);
      break;
    case 'policyDelete':
      if (!getPolicy(db, op.id)) throw new ChangeError(`no lane named ${op.id}`);
      deletePolicy(db, op.id);
      break;
    case 'preset':
      upsertPreset(db, op.input, now);
      break;
    case 'presetDelete':
      if (!getPreset(db, op.id)) throw new ChangeError(`no preset named ${op.id}`);
      deletePreset(db, op.id);
      break;
    case 'presetTransfer': {
      if (!getPreset(db, op.to)) throw new ChangeError(`no preset named ${op.to}`);
      if (op.fallbacks.includes(op.to)) throw new ChangeError('Choose a replacement that does not fall back to this preset.');
      const ids = [...new Set([...op.active, ...op.seen])];
      for (const table of ['thread_class', 'thread_seen'] as const) {
        const update = db.prepare(`UPDATE ${table} SET preset = ? WHERE thread_id = ? AND preset = ?`);
        for (const id of ids) update.run(op.to, id, op.from);
      }
      const fallback = db.prepare('UPDATE presets SET step_down = ? WHERE id = ? AND step_down = ?');
      for (const id of op.fallbacks) fallback.run(op.to, id, op.from);
      if (op.isDefault && core.settings().default_preset === op.from) updateSettings(db, { default_preset: op.to });
      break;
    }
    case 'threadPriority':
      core.setThreadPriority(op.threadId, op.priority, undefined, op.reason ?? null);
      break;
    case 'threadPreset':
      core.setThreadPreset(op.threadId, op.preset, by);
      break;
    case 'threadMove':
      break; // async, after the rest
    case 'modelGrade':
      setModelGrade(db, op.provider, op.model, op.grade, now);
      break;
    case 'source':
      setSource(db, { id: op.id, kind: op.sourceKind, quota_provider: op.quota_provider ?? null }, now);
      break;
    case 'paidKey':
      setKey(db, op.input, now);
      break;
    case 'paidKeyDelete':
      deleteKey(db, op.id);
      break;
    case 'route':
      setRoute(db, op.input, now);
      break;
    case 'routeDelete':
      deleteRoute(db, op.id);
      break;
  }
}

function wrap(err: unknown): never {
  if (err instanceof ChangeError) throw err;
  if (err instanceof PolicyError || err instanceof PresetError || err instanceof SettingsError || err instanceof SourceError || err instanceof KeyError || err instanceof RouteError || (err instanceof Error && /^no preset named/.test(err.message))) throw new ChangeError(err.message);
  throw err;
}

/** Apply operations now: the database ones in one transaction, then thread moves. Returns the inverse, or null if any can't be undone. */
export async function applyOps(core: GovernorCore, ops: ChangeOp[], by: string): Promise<ChangeOp[] | null> {
  const inverse: (ChangeOp | null)[] = [];
  try {
    core.db.transaction(() => {
      for (const op of ops) {
        inverse.push(inverseOf(core, op));
        applySync(core, op, by);
      }
    })();
  } catch (err) {
    wrap(err);
  }
  for (const op of ops) {
    if (op.kind !== 'threadMove') continue;
    try {
      await core.moveThread(op.threadId, { provider: op.provider, model: op.model }, by, op.was);
    } catch (err) {
      throw new ChangeError(`couldn't move the thread: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return inverse.some((x) => x === null) ? null : (inverse as ChangeOp[]).reverse();
}

// ------------------------------------------------------------------ forecast

class Rollback extends Error {}

/** What the governor would do now with the change applied: applied in a transaction that is always rolled back. */
export function forecast(core: GovernorCore, ops: ChangeOp[]): Forecast {
  const now = core.clock.now();
  const before = poolsAndWaiting(core, now);
  let after: ReturnType<typeof poolsAndWaiting> | null = null;
  const moves = ops.filter((o): o is Extract<ChangeOp, { kind: 'threadMove' }> => o.kind === 'threadMove');
  try {
    core.db.transaction(() => {
      try {
        for (const op of ops) applySync(core, op, 'forecast');
        for (const m of moves) core.db.prepare(`UPDATE thread_class SET provider = ?, model = ? WHERE thread_id = ?`).run(m.provider, m.model, m.threadId);
      } catch (err) {
        wrap(err);
      }
      after = poolsAndWaiting(core, now);
      throw new Rollback();
    })();
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
  const a = after as ReturnType<typeof poolsAndWaiting> | null;
  if (!a) throw new ChangeError('could not forecast the change');
  const was = new Map(before.waiting.map((x) => [x.threadId, x.starts]));
  const stoppedBefore = new Set(before.stops.map((x) => x.threadId));
  const titles = new Map([...before.waiting, ...a.waiting].map((x) => [x.threadId, x.title]));
  const t = (id: string) => ({ threadId: id, title: titles.get(id) ?? threadTitle(core, id) });
  return {
    pools: before.pools.map((p) => {
      const q = a.pools.find((x) => x.key === p.key);
      return { key: p.key, before: p.utilization, after: q?.utilization ?? null, slackBefore: p.slack, slackAfter: q?.slack ?? null };
    }),
    starts: a.waiting.filter((x) => x.starts && was.get(x.threadId) === false).map((x) => t(x.threadId)),
    held: a.waiting.filter((x) => !x.starts && was.get(x.threadId) === true).map((x) => t(x.threadId)),
    stops: [...new Set(a.stops.filter((x) => !stoppedBefore.has(x.threadId)).map((x) => x.threadId))].map(t),
  };
}

function threadTitle(core: GovernorCore, id: string): string | null {
  return (core.db.prepare(`SELECT title FROM thread_class WHERE thread_id = ?`).get(id) as { title: string | null } | undefined)?.title ?? null;
}

function poolsAndWaiting(core: GovernorCore, now: number): Snapshot {
  const db = core.db;
  const s = core.settings();
  const pools: Snapshot['pools'] = [];
  const seen = new Set<string>();
  for (const p of db.prepare(`SELECT id FROM policies WHERE enabled = 1 ORDER BY id`).all() as { id: string }[]) {
    const policy = getPolicy(db, p.id)!;
    const key = core.accountOf(policy, null);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const load = core.load(policy, now, s, null);
    // An account that records no use has no measured number to compare.
    const view = quotaView(db, key, now, s, policy);
    pools.push({ key, utilization: view.state === 'ok' && !view.measured ? null : load.utilization, slack: load.slack ?? null, label: load.slackLabel ?? null });
  }
  const waiting: Snapshot['waiting'] = [];
  for (const w of db
    .prepare(
      `SELECT w.thread_id, w.priority, c.title, c.provider, c.model, c.host_id FROM waiters w LEFT JOIN thread_class c ON c.thread_id = w.thread_id
       WHERE w.thread_id NOT IN (SELECT thread_id FROM leases) ORDER BY w.priority, w.first_seen_at`,
    )
    .all() as { thread_id: string; priority: Priority; title: string | null; provider: string | null; model: string | null; host_id: string | null }[]) {
    if (!w.provider) continue;
    const checks = checkLane(core, { provider: w.provider, model: w.model } as Lane, w.priority, w.host_id ?? null, now, s);
    const blocked = checks.find((c) => !c.admits);
    waiting.push({ threadId: w.thread_id, title: w.title, priority: w.priority, starts: !blocked, reason: blocked?.reason ?? null });
  }
  const stops: Snapshot['stops'] = [];
  if (s.stop_at_hard_stop) {
    for (const p of db.prepare(`SELECT id FROM policies WHERE enabled = 1`).all() as { id: string }[]) {
      const policy = getPolicy(db, p.id)!;
      for (const v of db
        .prepare(
          `SELECT l.thread_id, c.host_id FROM leases l JOIN lease_policies lp ON lp.thread_id = l.thread_id LEFT JOIN thread_class c ON c.thread_id = l.thread_id
           WHERE lp.policy_id = ? AND l.status = 'running' AND l.priority >= 2`,
        )
        .all(p.id) as { thread_id: string; host_id: string | null }[]) {
        const b = core.budget(policy, now, s, v.host_id ?? null);
        if (!b.fallbackReason && Math.max(b.peak ?? 0, b.utilization) >= policy.hard_stop_pct) stops.push({ threadId: v.thread_id, policy: p.id });
      }
    }
  }
  return { pools, waiting, stops };
}

// ------------------------------------------------------------------ the log

function toRecord(core: GovernorCore, r: Row): ChangeRecord {
  const ops = JSON.parse(r.ops) as ChangeOp[];
  let lines: ChangeLine[];
  try {
    lines = r.detail ? (JSON.parse(r.detail) as ChangeLine[]) : describe(core, ops);
  } catch {
    lines = [];
  }
  return {
    id: r.id,
    at: r.at,
    title: r.title,
    note: r.note,
    who: r.who as ChangeWho,
    source: r.source,
    threadId: r.thread_id,
    status: r.status as ChangeStatus,
    ops,
    lines,
    forecast: r.forecast ? (JSON.parse(r.forecast) as Forecast) : null,
    decidedAt: r.decided_at,
    undoneAt: r.undone_at,
    canUndo: r.status === 'applied' && r.undo_ops !== null,
  };
}

export function getChange(core: GovernorCore, id: number): ChangeRecord | null {
  const r = core.db.prepare(`SELECT * FROM changes WHERE id = ?`).get(id) as Row | undefined;
  return r ? toRecord(core, r) : null;
}

export function listChanges(core: GovernorCore, q: { status?: ChangeStatus[]; before?: number; limit?: number } = {}): { changes: ChangeRecord[]; nextBefore: number | null } {
  const limit = Math.min(Math.max(q.limit ?? 25, 1), 100);
  const where: string[] = [];
  const args: unknown[] = [];
  if (q.status?.length) {
    where.push(`status IN (${q.status.map(() => '?').join(',')})`);
    args.push(...q.status);
  }
  if (q.before) {
    where.push('id < ?');
    args.push(q.before);
  }
  const rows = core.db.prepare(`SELECT * FROM changes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`).all(...args, limit + 1) as Row[];
  const more = rows.length > limit;
  const page = rows.slice(0, limit);
  return { changes: page.map((r) => toRecord(core, r)), nextBefore: more ? page[page.length - 1]!.id : null };
}

export interface NewChange {
  title: string;
  ops: ChangeOp[];
  who: ChangeWho;
  source: string;
  threadId?: string | null;
  note?: string | null;
}

/** Record a change that waits for someone to apply it on the page, with its forecast. */
export function propose(core: GovernorCore, c: NewChange): ChangeRecord {
  const ops = validateOps(core, c.ops);
  const fc = forecast(core, ops);
  const now = core.clock.now();
  const r = core.db
    .prepare(`INSERT INTO changes (at, title, note, who, source, thread_id, status, ops, forecast) VALUES (?, ?, ?, ?, ?, ?, 'proposed', ?, ?)`)
    .run(now, c.title.slice(0, 200), c.note?.slice(0, 500) ?? null, c.who, c.source, c.threadId ?? null, JSON.stringify(ops), JSON.stringify(fc));
  core.event('change_proposed', { thread_id: c.threadId ?? null, detail: `#${r.lastInsertRowid} ${c.title}`.slice(0, 1000) });
  return getChange(core, Number(r.lastInsertRowid))!;
}

/** Apply a change now and record it with its undo. */
export async function applyNew(core: GovernorCore, c: NewChange): Promise<ChangeRecord> {
  const ops = validateOps(core, c.ops);
  const lines = describe(core, ops);
  const undo = await applyOps(core, ops, c.source === 'page' ? 'from the page' : `from ${c.source}`);
  const now = core.clock.now();
  const r = core.db
    .prepare(`INSERT INTO changes (at, title, detail, note, who, source, thread_id, status, ops, undo_ops, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'applied', ?, ?, ?)`)
    .run(now, c.title.slice(0, 200), JSON.stringify(lines), c.note?.slice(0, 500) ?? null, c.who, c.source, c.threadId ?? null, JSON.stringify(ops), undo ? JSON.stringify(undo) : null, now);
  core.event('change_applied', { thread_id: c.threadId ?? null, detail: `#${r.lastInsertRowid} ${c.title}`.slice(0, 1000) });
  return getChange(core, Number(r.lastInsertRowid))!;
}

/**
 * Why a change must wait for the owner, or null when Optimus decides it itself. Optimus is AI first:
 * routing, presets, priorities, pacing, retries and recovery are its own decisions, applied at once
 * with a record and an undo. Only a step that deletes what someone set up waits: it can't be fully
 * judged from the governor's data alone.
 */
export function ownerReason(ops: ChangeOp[]): string | null {
  const del = ops.find((o) => o.kind === 'policyDelete' || o.kind === 'presetDelete');
  if (del) return del.kind === 'policyDelete' ? `it deletes the lane "${del.id}"` : `it deletes the preset "${del.id}"`;
  return null;
}

/**
 * Decide a change: apply it now when it is Optimus's to decide (recorded with its undo), or keep it
 * waiting for the owner, with the reason, when it deletes something.
 */
export async function decide(core: GovernorCore, c: NewChange): Promise<ChangeRecord> {
  const ops = validateOps(core, c.ops);
  const why = ownerReason(ops);
  if (why) return propose(core, { ...c, ops, note: [c.note, `Waits for you because ${why}. I recommend applying it if you no longer use it.`].filter(Boolean).join(' ') });
  return applyNew(core, { ...c, ops });
}

/**
 * Proposals from before Optimus decided changes itself: apply each one it may decide, and discard
 * one that no longer checks out (its thread or preset is gone), saying why. Owner-only ones stay.
 */
export async function settlePending(core: GovernorCore): Promise<number> {
  const rows = core.db.prepare(`SELECT id, ops, title FROM changes WHERE status = 'proposed' ORDER BY id`).all() as { id: number; ops: string; title: string }[];
  let n = 0;
  for (const r of rows) {
    let ops: ChangeOp[];
    try {
      ops = validateOps(core, JSON.parse(r.ops));
    } catch (err) {
      core.db.prepare(`UPDATE changes SET status = 'discarded', decided_at = ?, note = ? WHERE id = ?`).run(core.clock.now(), `Optimus dropped it: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500), r.id);
      core.event('change_discarded', { detail: `#${r.id} ${r.title} (no longer valid)` });
      n++;
      continue;
    }
    if (ownerReason(ops)) continue;
    await applyProposed(core, r.id);
    core.db.prepare(`UPDATE changes SET who = 'optimus', note = COALESCE(note || ' ', '') || 'Optimus applied it itself.' WHERE id = ?`).run(r.id);
    n++;
  }
  return n;
}

/** Apply a proposed change. */
export async function applyProposed(core: GovernorCore, id: number): Promise<ChangeRecord> {
  const r = core.db.prepare(`SELECT * FROM changes WHERE id = ?`).get(id) as Row | undefined;
  if (!r) throw new ChangeError('no such change');
  if (r.status !== 'proposed') throw new ChangeError(`this change is already ${r.status}`);
  const ops = validateOps(core, JSON.parse(r.ops));
  const lines = describe(core, ops);
  const undo = await applyOps(core, ops, 'from a proposal');
  core.db
    .prepare(`UPDATE changes SET status = 'applied', detail = ?, undo_ops = ?, decided_at = ? WHERE id = ?`)
    .run(JSON.stringify(lines), undo ? JSON.stringify(undo) : null, core.clock.now(), id);
  core.event('change_applied', { thread_id: r.thread_id, detail: `#${id} ${r.title}` });
  return getChange(core, id)!;
}

export function discard(core: GovernorCore, id: number): ChangeRecord {
  const r = core.db.prepare(`SELECT status, title FROM changes WHERE id = ?`).get(id) as { status: string; title: string } | undefined;
  if (!r) throw new ChangeError('no such change');
  if (r.status !== 'proposed') throw new ChangeError(`this change is already ${r.status}`);
  core.db.prepare(`UPDATE changes SET status = 'discarded', decided_at = ? WHERE id = ?`).run(core.clock.now(), id);
  core.event('change_discarded', { detail: `#${id} ${r.title}` });
  return getChange(core, id)!;
}

/** Undo an applied change: apply its recorded inverse, and log the undo as a change of its own. */
export async function undo(core: GovernorCore, id: number, who: ChangeWho = 'you'): Promise<ChangeRecord> {
  const r = core.db.prepare(`SELECT * FROM changes WHERE id = ?`).get(id) as Row | undefined;
  if (!r) throw new ChangeError('no such change');
  if (r.status !== 'applied') throw new ChangeError(`only an applied change can be undone; this one is ${r.status}`);
  if (!r.undo_ops) throw new ChangeError("this change can't be undone");
  const ops = JSON.parse(r.undo_ops) as ChangeOp[];
  const lines = describe(core, ops);
  await applyOps(core, ops, 'undo');
  const now = core.clock.now();
  core.db.prepare(`UPDATE changes SET status = 'undone', undone_at = ? WHERE id = ?`).run(now, id);
  core.db
    .prepare(`INSERT INTO changes (at, title, detail, who, source, status, ops, decided_at) VALUES (?, ?, ?, ?, 'undo', 'applied', ?, ?)`)
    .run(now, `Undo: ${r.title}`.slice(0, 200), JSON.stringify(lines), who, JSON.stringify(ops), now);
  core.event('change_undone', { detail: `#${id} ${r.title}` });
  return getChange(core, id)!;
}

/** Plain words for a lane, re-exported for the CLI. */
export function laneWords(l: Lane): string {
  return laneLabel(l) || laneName(l);
}

