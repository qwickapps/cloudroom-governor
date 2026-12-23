// Project routes: which lanes a scope's work may use, in what order, and under what conditions.
//
// A route belongs to a scope (a project, optionally one preset). Its steps are ordered, best first:
//   normal          used when it is capable and has room
//   last-resort     only when no earlier step can take the work (the owner opted in by listing it)
//   emergency-only  only for explicitly urgent work (Urgent, P0), when no earlier step can take it,
//                   and only if its key's budget permits. Routine work waits instead.
// A step may name a paid key; the key's caps (and so its allowance) must permit the work.
//
// An exclusive route is an allowlist: a lane no step names never runs the scope's work, whether it
// got there by a preset, a retry or a hand pick, and nothing falls back to another account when the
// steps are exhausted. A route that is not exclusive only orders and gates the lanes it names.
//
// "Capable" is the caller's word: a lane the thread's preset allows (no preset: any). "Room" is the
// caller's word too: the lane's policies would admit it. This module only decides, and says why.

import type { DB } from './schema.js';

export type StepKind = 'normal' | 'last-resort' | 'emergency-only';
export const STEP_KINDS: StepKind[] = ['normal', 'last-resort', 'emergency-only'];

export interface RouteStep {
  pos: number;
  label: string;
  kind: StepKind;
  /** Which lanes the step covers. Null provider: any. A model may end in * (a prefix). */
  provider: string | null;
  model: string | null;
  source: string | null;
  machine: string | null;
  key_id: string | null;
  /** The account this step must run as (for example an enterprise account), when the owner names one. */
  account: string | null;
}

export interface Route {
  id: string;
  label: string;
  project: string | null;
  preset: string | null;
  exclusive: boolean;
  enabled: boolean;
  steps: RouteStep[];
  updated_at: number;
}

export class RouteError extends Error {}

export interface LaneRef {
  provider: string;
  model: string | null;
  machine: string | null;
  source: string | null;
}

const globMatch = (pattern: string | null, value: string | null): boolean => {
  if (pattern === null) return true;
  if (value === null) return pattern === '*';
  return pattern.endsWith('*') ? value.toLowerCase().startsWith(pattern.slice(0, -1).toLowerCase()) : value.toLowerCase() === pattern.toLowerCase();
};

export function stepMatches(step: RouteStep, lane: LaneRef): boolean {
  if (step.provider !== null && step.provider !== lane.provider) return false;
  if (!globMatch(step.model, lane.model)) return false;
  if (step.source !== null && step.source !== lane.source) return false;
  if (step.machine !== null && step.machine !== lane.machine) return false;
  return true;
}

export interface StepState {
  capable: boolean;
  room: boolean;
  /** Optimus cannot tell whether this step could take the work (it names no provider). */
  unknown?: boolean;
  why?: string | null;
}
export interface IdentityState {
  /** Whether the account the step would run as is the one the owner named. Unknown never counts. */
  ok: boolean;
  why?: string | null;
}
export interface BudgetState {
  /** Whether the step's key permits spending now. A step with no key is always permitted. */
  permits: boolean;
  why?: string | null;
}

export interface RouteContext {
  lane: LaneRef;
  /** The work is explicitly urgent (Urgent, P0): the only kind an emergency-only step takes. */
  urgent: boolean;
  state: (step: RouteStep) => StepState;
  budget: (step: RouteStep) => BudgetState;
  /** Whether the step's account is confirmed (default: nothing to confirm). */
  identity?: (step: RouteStep) => IdentityState;
  /** Whether a step spends money, beyond its kind and named key (default: only those). */
  paid?: (step: RouteStep) => boolean;
}

export type RouteVerdict =
  | { action: 'allow'; step: RouteStep; reason: string }
  | { action: 'wait'; step: RouteStep | null; reason: string }
  | { action: 'outside' };

const name = (s: RouteStep) => s.label || `step ${s.pos + 1}`;

/** Whether a step could take this work right now, and if not why not. */
function taking(step: RouteStep, ctx: RouteContext): { ok: boolean; why: string } {
  if (step.kind === 'emergency-only' && !ctx.urgent) return { ok: false, why: `${name(step)} is for explicitly urgent work only` };
  const idn = ctx.identity?.(step) ?? { ok: true };
  if (!idn.ok) return { ok: false, why: idn.why ?? `${name(step)}: its account can't be confirmed` };
  const st = ctx.state(step);
  if (!st.capable) return { ok: false, why: st.why ?? `${name(step)} isn't capable of this work` };
  if (!st.room) return { ok: false, why: st.why ?? `${name(step)} has no room` };
  const b = ctx.budget(step);
  if (!b.permits) return { ok: false, why: b.why ?? `${name(step)}'s budget does not permit it` };
  return { ok: true, why: '' };
}

/**
 * Decide whether the lane the work is on may run it. `outside`: the route names no step for this
 * lane (the caller waits if the route is exclusive, and otherwise leaves the lane alone).
 */
export function evaluateRoute(route: Route, ctx: RouteContext): RouteVerdict {
  // Every step that covers this lane has a say, and the most restrictive wins: a lane that two steps match is
  // never judged by the first alone (an urgent-only or budgeted step after a normal one cannot be bypassed).
  const matches = route.steps.map((s, i) => ({ s, i })).filter(({ s }) => stepMatches(s, ctx.lane));
  if (!matches.length) return { action: 'outside' };
  let allowed: RouteVerdict | null = null;
  for (const { s: step, i: at } of matches) {
    const v = judge(route, step, at, ctx);
    if (v.action === 'wait') return v;
    allowed ??= v;
  }
  return allowed!;
}

function judge(route: Route, step: RouteStep, at: number, ctx: RouteContext): RouteVerdict {
  // Order: an earlier step that could take this work goes first, so a later one isn't used while it can.
  const paid = step.kind !== 'normal' || !!step.key_id || (ctx.paid?.(step) ?? false);
  for (const earlier of route.steps.slice(0, at)) {
    if (stepMatches(earlier, ctx.lane)) continue; // the lane itself is judged by its own steps, not held behind an overlapping one
    const t = taking(earlier, ctx);
    if (t.ok) return { action: 'wait', step: earlier, reason: `${name(earlier)} can take this work, so it goes there first (${name(step)} comes after it)` };
    // A paid or last-resort step opens only when every earlier step is provably unavailable, never when one cannot be judged.
    if (paid && ctx.state(earlier).unknown) return { action: 'wait', step, reason: `${name(earlier)} may be able to take this work and Optimus cannot tell, so ${name(step)} waits` };
  }
  if (step.kind === 'emergency-only' && !ctx.urgent) {
    return { action: 'wait', step, reason: `${name(step)} is for explicitly urgent work only; routine work waits for an earlier step` };
  }
  const idn = ctx.identity?.(step) ?? { ok: true };
  if (!idn.ok) return { action: 'wait', step, reason: idn.why ?? `${name(step)}: its account can't be confirmed` };
  const st = ctx.state(step);
  if (!st.capable) return { action: 'wait', step, reason: st.why ?? `${name(step)} isn't capable of this work` };
  const b = ctx.budget(step);
  if (!b.permits) return { action: 'wait', step, reason: b.why ?? `${name(step)}'s budget does not permit it` };
  const kind = step.kind === 'normal' ? 'step' : step.kind === 'last-resort' ? 'last resort' : 'urgent-only step';
  return { action: 'allow', step, reason: `${name(step)} (${kind}${step.key_id ? ', within its budget' : ''})` };
}

// ---------------------------------------------------------------- storage

interface RouteRow {
  id: string;
  label: string;
  project: string | null;
  preset: string | null;
  exclusive: number;
  enabled: number;
  updated_at: number;
}

export function listRoutes(db: DB): Route[] {
  const rows = db.prepare(`SELECT * FROM routes ORDER BY id`).all() as RouteRow[];
  const steps = db.prepare(`SELECT * FROM route_steps ORDER BY route_id, pos`).all() as (RouteStep & { route_id: string })[];
  return rows.map((r) => ({
    id: r.id,
    label: r.label,
    project: r.project,
    preset: r.preset,
    exclusive: r.exclusive === 1,
    enabled: r.enabled === 1,
    updated_at: r.updated_at,
    steps: steps.filter((s) => s.route_id === r.id).map(({ route_id: _r, ...s }) => s),
  }));
}

export function getRoute(db: DB, id: string): Route | undefined {
  return listRoutes(db).find((r) => r.id === id);
}

export interface RouteInput {
  id: string;
  label?: string;
  project?: string | null;
  preset?: string | null;
  exclusive?: boolean;
  enabled?: boolean;
  steps: Partial<RouteStep>[];
}

/** Checks a route's settings and returns what would be saved. Throws a RouteError that says what is wrong. */
export function normalizeRoute(input: RouteInput): Omit<Route, 'updated_at'> {
  const id = input.id.trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) throw new RouteError('a route id is lowercase letters, digits, dots, dashes and underscores');
  if (!input.steps.length) throw new RouteError('a route needs at least one step');
  const steps = input.steps.map((s, pos): RouteStep => {
    const kind = (s.kind ?? 'normal') as StepKind;
    if (!STEP_KINDS.includes(kind)) throw new RouteError(`a step kind is one of ${STEP_KINDS.join(', ')}`);
    const step = { pos, label: s.label?.trim() || `Step ${pos + 1}`, kind, provider: s.provider?.trim() || null, model: s.model?.trim() || null, source: s.source?.trim() || null, machine: s.machine?.trim() || null, key_id: s.key_id?.trim() || null, account: s.account?.trim() || null };
    // Only a trailing * (a prefix) is understood. Any other pattern would silently match nothing, so it is refused.
    if (step.model !== null && (/\*(?!$)/.test(step.model))) throw new RouteError(`${step.label}: a model pattern may only end in * (like qwen4*); ${step.model} would match nothing`);
    if (step.provider === null && step.model === null && step.source === null && step.machine === null) throw new RouteError(`${step.label} names no lane: set a provider, model, source or machine`);
    return step;
  });
  return { id, label: (input.label ?? id).trim() || id, project: input.project?.trim() || null, preset: input.preset?.trim() || null, exclusive: !!input.exclusive, enabled: input.enabled !== false, steps };
}

export function setRoute(db: DB, input: RouteInput, now: number): Route {
  const r = normalizeRoute(input);
  const id = r.id;
  const steps = r.steps;
  db.transaction(() => {
    db.prepare(
      `INSERT INTO routes (id, label, project, preset, exclusive, enabled, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET label=excluded.label, project=excluded.project, preset=excluded.preset, exclusive=excluded.exclusive, enabled=excluded.enabled, updated_at=excluded.updated_at`,
    ).run(id, r.label, r.project, r.preset, r.exclusive ? 1 : 0, r.enabled ? 1 : 0, now);
    db.prepare(`DELETE FROM route_steps WHERE route_id = ?`).run(id);
    const ins = db.prepare(`INSERT INTO route_steps (route_id, pos, label, kind, provider, model, source, machine, key_id, account) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const s of steps) ins.run(id, s.pos, s.label, s.kind, s.provider, s.model, s.source, s.machine, s.key_id, s.account);
  })();
  return getRoute(db, id)!;
}

export function deleteRoute(db: DB, id: string): void {
  db.prepare(`DELETE FROM route_steps WHERE route_id = ?`).run(id);
  db.prepare(`DELETE FROM routes WHERE id = ?`).run(id);
}

/**
 * The route that governs a thread: the enabled one whose scope matches, the most specific first
 * (project and preset, then project, then preset).
 */
export function routeFor(db: DB, project: string | null, preset: string | null): Route | undefined {
  const fits = listRoutes(db).filter((r) => r.enabled && (r.project === null || r.project === project) && (r.preset === null || r.preset === preset));
  const score = (r: Route) => (r.project !== null ? 2 : 0) + (r.preset !== null ? 1 : 0);
  return fits.sort((a, b) => score(b) - score(a) || (a.id < b.id ? -1 : 1))[0];
}
