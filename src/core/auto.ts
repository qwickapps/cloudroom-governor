// Auto presets: a preset's lanes maintained from each machine's refreshed catalog, ranked by local aggregate outcomes.
//
// What it will and will not do:
// - It keeps the operator's list as the base, in order. A model that left a SUCCESSFUL catalog read is replaced by its newest
//   same-family model; a failed or empty read retires nothing. Newer same-family models join right after their incumbent.
// - It only ever uses providers (accounts) and sources the preset already names, so it never adds a paid, private or
//   emergency path. Routes, keys, budgets and identity still gate every start.
// - It ranks peers from counts alone (no prompts, titles or secrets): operator feedback and verified tests/review are quality;
//   completed turns are shown but never scored; policy refusals, cancellations, outages and quota are shown but never scored.
import { globMatch, listPolicies, matchPolicies, parseLanes, type Lane } from './policies.js';
import { listRoutes } from './routes.js';
import { presetLanes, type CatalogModel, type Preset } from './presets.js';
import type { DB } from './schema.js';
import { isAcpProvider, sourceOf } from './upstreams.js';

export const HALF_LIFE_DAYS = 14;
/** Weighted quality signals a model needs before it can move above or below a peer. */
export const MIN_EVIDENCE = 8;
/** Signals must come from at least this many different threads, so one thread (or one agent) cannot move a model alone. */
export const MIN_THREADS = 3;
/** Evidence older than this no longer counts toward the minimum; it has long faded in weight anyway. */
export const EVIDENCE_DAYS = 60;
/** How much better (0-1) a model's score must be before it goes above a peer. */
export const MARGIN = 0.12;
/** A model scoring under this with enough evidence goes behind peers with none. */
export const DEMOTE_BELOW = 0.4;
const PRIOR = { mean: 0.6, weight: 4 };
const DAY = 86_400_000;

export const SIGNAL_KINDS = ['feedback-up', 'feedback-down', 'tests-pass', 'tests-fail', 'review-approved', 'review-changes'] as const;
export type SignalKind = (typeof SIGNAL_KINDS)[number];
const SIGNAL_COLUMN: Record<SignalKind, string> = {
  'feedback-up': 'fb_up',
  'feedback-down': 'fb_down',
  'tests-pass': 'tests_pass',
  'tests-fail': 'tests_fail',
  'review-approved': 'review_ok',
  'review-changes': 'review_changes',
};

// ---------------------------------------------------------------- model families

export interface ParsedModel {
  /** The family: the model id without its version, snapshot date and variant. */
  stem: string;
  /** Numeric version, or null when the id has none. */
  version: number[] | null;
  /** A bracketed variant such as "1m" (a different context tier): a variant of one version, never newer than the plain model. */
  variant: string | null;
  /** A dated snapshot ("2025-08-07", "20260101"): a variant of one version, never a newer version. */
  snapshot: string | null;
}

const NUMERIC = /^v?\d+(\.\d+)*$/;

/** Split a model id into family, version, variant and snapshot: claude-sonnet-5-5 and claude-sonnet-5-6 share a family. */
export function parseModel(model: string): ParsedModel {
  let bare = model.toLowerCase();
  const variant = /\[([^\]]*)\]/.exec(bare)?.[1] ?? null;
  bare = bare.replace(/\[[^\]]*\]/g, '');
  const date = /(?:^|[-_ ])((?:19|20)\d{2}-\d{2}-\d{2}|(?:19|20)\d{6})(?=$|[-_ ])/.exec(bare);
  if (date) bare = bare.replace(date[1]!, '');
  // A four-digit YYMM or MMDD token (mistral-large-2411, deepseek-v3-0324) is a release stamp, not a version.
  const stamp = /(?:^|[-_ ])((?:[12]\d)(?:0[1-9]|1[0-2])|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))(?=$|[-_ ])/.exec(bare);
  let dated = date?.[1] ?? null;
  if (stamp) {
    bare = bare.replace(stamp[1]!, '');
    dated ??= stamp[1]!;
  }
  const parts = bare.split(/[-_ ]/).filter(Boolean);
  const keep: string[] = [];
  let version: number[] | null = null;
  let open = false;
  for (const t of parts) {
    if (NUMERIC.test(t)) {
      const nums = t.replace(/^v/, '').split('.').map(Number);
      if (!version) version = nums;
      else if (open) version = [...version, ...nums];
      else keep.push(t); // a second, separate number belongs to the family (gpt-6-5-mini)
      open = true;
    } else {
      keep.push(t);
      open = false;
    }
  }
  return { stem: keep.join('|'), version, variant, snapshot: dated };
}

export function compareVersion(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

const key = (l: Lane) => `${l.provider}:${l.model ?? ''}`;

// ---------------------------------------------------------------- lanes

export interface AutoLane {
  lane: Lane;
  origin: 'override' | 'base' | 'successor' | 'peer';
  /** The model this one replaced or sits behind (successor, peer). */
  relatedTo: string | null;
  /** Plain words: why this lane is in the list. */
  note: string;
  /** Plain words: why it sits where it does among its peers (empty when it is in its base position). */
  rank: string;
}

export interface CatalogView {
  /** The ids a successful read listed for this provider on this machine, or null when there is no successful read. */
  ids: Set<string> | null;
}

/** What a provider's catalog says here: the models of a successful read, or null when none is known. */
export function listedModels(db: DB, provider: string, catalog?: Map<string, CatalogModel[]>): Set<string> | null {
  if (catalog) {
    const listed = catalog.get(provider);
    return listed?.length ? new Set(listed.filter((m) => !m.selectedOnly).map((m) => m.model)) : null;
  }
  const rows = db.prepare(`SELECT model FROM model_caps WHERE provider = ? AND in_catalog = 1 AND observed_from IS NULL`).all(provider) as { model: string }[];
  return rows.length ? new Set(rows.map((r) => r.model)) : null;
}

/** Whether two ids are the same family and version (a snapshot or a variant of one model). */
function sameVersion(a: ParsedModel, b: ParsedModel): boolean {
  return a.version !== null && b.version !== null && a.stem === b.stem && compareVersion(a.version, b.version) === 0;
}

/**
 * Whether swapping `from` for `to` leaves every rule that names a model id as it was: the same policies match, and every route step that
 * names a model treats both alike. Otherwise auto would quietly lift a cap or an urgent-only rule the operator put on the old id.
 */
function restrictionsAgree(db: DB, provider: string, from: string, to: string): boolean {
  const ids = (m: string) => matchPolicies(listPolicies(db, { enabledOnly: true }), provider, m).map((p) => p.id).sort().join(',');
  if (ids(from) !== ids(to)) return false;
  for (const r of listRoutes(db)) {
    if (!r.enabled) continue;
    for (const st of r.steps) {
      if (st.model === null || (st.provider !== null && st.provider !== provider)) continue;
      if (globMatch(st.model, from) !== globMatch(st.model, to)) return false;
    }
  }
  return true;
}

/**
 * The newest model of the same family, strictly newer than `model`, in the same variant (a "[1m]" model is a different context tier)
 * and the plain snapshot, among `ids`. Never an excluded one, never another source, never one the operator's rules treat differently.
 */
function newerOf(db: DB, provider: string, model: string, ids: Set<string>, skip: (l: Lane) => boolean): { id: string; held: string | null } | null {
  const me = parseModel(model);
  if (!me.version) return null;
  const home = isAcpProvider(provider) ? sourceOf(provider, model) : null;
  let best: { id: string; v: number[] } | null = null;
  let held: string | null = null;
  for (const id of ids) {
    const p = parseModel(id);
    if (!p.version || p.stem !== me.stem || compareVersion(p.version, me.version) <= 0) continue;
    if (p.variant !== me.variant || (p.snapshot !== null && me.snapshot === null)) continue;
    // Stay inside the source the operator chose: a harness model from another source could be paid or remote.
    if (isAcpProvider(provider) && sourceOf(provider, id) !== home) continue;
    if (skip({ provider, model: id })) continue;
    if (!restrictionsAgree(db, provider, model, id)) {
      held = id;
      continue;
    }
    if (!best || compareVersion(p.version, best.v) > 0) best = { id, v: p.version };
  }
  return best ? { id: best.id, held: null } : held ? { id: '', held } : null;
}

/**
 * The lanes of an auto preset: ordered overrides first, then the operator's list with retired models replaced by their
 * successors and newer same-family models added after their incumbent, minus exclusions. A manual preset is its list.
 */
export function autoLanes(db: DB, preset: Preset, catalog?: Map<string, CatalogModel[]>): AutoLane[] {
  const base = presetLanes(preset);
  if (preset.mode !== 'auto') return base.map((lane) => ({ lane, origin: 'base' as const, relatedTo: null, note: 'listed by hand', rank: '' }));
  const excludedLanes = parseLanes(preset.auto_exclude);
  const skip = (l: Lane) =>
    excludedLanes.some((e) => {
      if (e.provider !== l.provider || !e.model || !l.model) return false;
      if (e.model === l.model) return true;
      // Excluding a model excludes its snapshots and variants too.
      return sameVersion(parseModel(e.model), parseModel(l.model));
    });
  const out: AutoLane[] = [];
  const has = (l: Lane) => out.some((x) => key(x.lane) === key(l));
  const add = (a: AutoLane) => {
    if (!skip(a.lane) && !has(a.lane)) out.push(a);
  };
  for (const lane of parseLanes(preset.auto_order)) add({ lane, origin: 'override', relatedTo: null, note: 'ordered override', rank: '' });
  for (const b of base) {
    if (!b.model) {
      add({ lane: b, origin: 'base', relatedTo: null, note: 'listed by hand', rank: '' });
      continue;
    }
    const ids = listedModels(db, b.provider, catalog);
    if (!ids) {
      add({ lane: b, origin: 'base', relatedTo: null, note: 'its catalog was not read, so nothing is replaced', rank: '' });
      continue;
    }
    if (!ids.has(b.model)) {
      const next = newerOf(db, b.provider, b.model, ids, skip);
      if (next?.id) add({ lane: { provider: b.provider, model: next.id }, origin: 'successor', relatedTo: b.model, note: `${b.model} left the catalog; ${next.id} is its newest same-family model`, rank: '' });
      else add({ lane: b, origin: 'base', relatedTo: null, note: next?.held ? `${b.model} left the catalog; ${next.held} is not used because a route step or a lane limit names ${b.model} exactly` : `${b.model} left the catalog and no same-family model replaces it`, rank: '' });
      continue;
    }
    add({ lane: b, origin: 'base', relatedTo: null, note: 'listed by hand', rank: '' });
    const found = newerOf(db, b.provider, b.model, ids, skip);
    const peer = found?.id || null;
    if (peer) add({ lane: { provider: b.provider, model: peer }, origin: 'peer', relatedTo: b.model, note: `newer than ${b.model} in the same family; ranked by outcomes`, rank: '' });
  }
  return out;
}

// ---------------------------------------------------------------- outcomes

export interface ModelStats {
  provider: string;
  model: string;
  task: string | null;
  /** Turns that finished: shown, never scored. */
  completed: number;
  /** Failures that say something about the model (context overflow, output limits, structured output). */
  failedModel: number;
  /** Policy refusals, and everything else that is not the model's doing (cancellation, outage, quota, billing, auth): shown, never scored. */
  excludedPolicy: number;
  excludedOther: number;
  signals: { feedbackUp: number; feedbackDown: number; testsPass: number; testsFail: number; reviewOk: number; reviewChanges: number };
  /** Different threads that reported a quality signal for this model. */
  reportingThreads: number;
  /** Whether the operator reported at least once, and how many different agent reporters did. */
  operatorReports: number;
  agentReporters: number;
  /** Quality signals in the last EVIDENCE_DAYS days, undecayed: what the minimum is counted on. */
  recentSignals: number;
  /** Decay-weighted quality evidence. */
  positive: number;
  negative: number;
  evidence: number;
  /** Shrunk success rate over the evidence, or null with fewer than MIN_EVIDENCE signals. */
  score: number | null;
  /**
   * The longest run of consecutive completed turns seen on one thread for this model: a lower bound, because turns before Optimus
   * first saw a thread are unknown. A model change or any failed turn ends a run. Not quality, not tokens.
   */
  maxStreak: number;
  /** The most context tokens a successful turn is known to have used, and what the catalog advertises. */
  maxContext: number;
  advertisedContext: number | null;
  /** maxContext as a share of advertisedContext, or null when either is unknown. */
  depthShare: number | null;
}

export function statsFor(db: DB, provider: string, model: string, task: string | null, now: number): ModelStats {
  const rows = db
    .prepare(`SELECT * FROM model_outcomes WHERE provider = ? AND model = ?${task ? ' AND task = ?' : ''}`)
    .all(...(task ? [provider, model, task] : [provider, model])) as Record<string, number>[];
  const today = Math.floor(now / DAY);
  const st: ModelStats = {
    provider, model, task, completed: 0, failedModel: 0, excludedPolicy: 0, excludedOther: 0,
    signals: { feedbackUp: 0, feedbackDown: 0, testsPass: 0, testsFail: 0, reviewOk: 0, reviewChanges: 0 },
    reportingThreads: 0, operatorReports: 0, agentReporters: 0, recentSignals: 0, positive: 0, negative: 0, evidence: 0, score: null, maxStreak: 0, maxContext: 0, advertisedContext: null, depthShare: null,
  };
  for (const r of rows) {
    const w = 0.5 ** (Math.max(0, today - r.day!) / HALF_LIFE_DAYS);
    st.completed += r.completed!;
    st.failedModel += r.failed_model!;
    st.excludedPolicy += r.excluded_policy!;
    st.excludedOther += r.excluded_other!;
    st.signals.feedbackUp += r.fb_up!;
    st.signals.feedbackDown += r.fb_down!;
    st.signals.testsPass += r.tests_pass!;
    st.signals.testsFail += r.tests_fail!;
    st.signals.reviewOk += r.review_ok!;
    st.signals.reviewChanges += r.review_changes!;
    if (today - r.day! <= EVIDENCE_DAYS) st.recentSignals += r.fb_up! + r.fb_down! + r.tests_pass! + r.tests_fail! + r.review_ok! + r.review_changes!;
    st.positive += w * (r.fb_up! + r.tests_pass! + r.review_ok!);
    // A model-fault failure counts for half a bad signal: it says something, but less than a person or a test does.
    st.negative += w * (r.fb_down! + r.tests_fail! + r.review_changes! + 0.5 * r.failed_model!);
    st.maxContext = Math.max(st.maxContext, r.max_context!);
    st.maxStreak = Math.max(st.maxStreak, r.max_streak!);
  }
  st.evidence = st.positive + st.negative;
  st.reportingThreads = (db.prepare(`SELECT COUNT(DISTINCT thread_id) AS n FROM outcome_reports WHERE provider = ? AND model = ? AND at >= ?`).get(provider, model, now - EVIDENCE_DAYS * DAY) as { n: number }).n;
  const by = db.prepare(`SELECT SUM(reporter = 'operator') AS op, COUNT(DISTINCT CASE WHEN reporter != 'operator' THEN reporter END) AS agents FROM outcome_reports WHERE provider = ? AND model = ? AND at >= ?`).get(provider, model, now - EVIDENCE_DAYS * DAY) as { op: number | null; agents: number };
  st.operatorReports = by.op ?? 0;
  st.agentReporters = by.agents;
  // Enough signals (counted before they fade), from enough different threads, and not from one agent alone: the operator, or two
  // different agents. Model-fault failures alone never make a score.
  if (st.recentSignals >= MIN_EVIDENCE && st.reportingThreads >= MIN_THREADS && (st.operatorReports > 0 || st.agentReporters >= 2)) st.score = (st.positive + PRIOR.mean * PRIOR.weight) / (st.evidence + PRIOR.weight);
  const caps = db.prepare(`SELECT context_window FROM model_caps WHERE provider = ? AND model = ?`).get(provider, model) as { context_window: number | null } | undefined;
  st.advertisedContext = caps?.context_window ?? null;
  st.depthShare = st.advertisedContext && st.maxContext ? st.maxContext / st.advertisedContext : null;
  return st;
}

function bucket(db: DB, provider: string, model: string, task: string, now: number, column: string, by = 1): void {
  const day = Math.floor(now / DAY);
  db.prepare(`INSERT OR IGNORE INTO model_outcomes (provider, model, task, day) VALUES (?, ?, ?, ?)`).run(provider, model, task, day);
  db.prepare(`UPDATE model_outcomes SET ${column} = ${column} + ? WHERE provider = ? AND model = ? AND task = ? AND day = ?`).run(by, provider, model, task, day);
}

/** A turn finished. `contextTokens` is the most context it used, when known. Shown only: completion says nothing about quality. */
export function recordCompleted(db: DB, provider: string, model: string, task: string, now: number, contextTokens?: number | null, threadId?: string | null): void {
  bucket(db, provider, model, task, now, 'completed');
  if (threadId) {
    const prev = db.prepare(`SELECT provider, model, run FROM thread_streaks WHERE thread_id = ?`).get(threadId) as { provider: string; model: string; run: number } | undefined;
    // A run continues only on the same model; a model change starts a new run of one.
    const run = prev && prev.provider === provider && prev.model === model ? prev.run + 1 : 1;
    db.prepare(`INSERT INTO thread_streaks (thread_id, provider, model, run) VALUES (?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET provider = excluded.provider, model = excluded.model, run = excluded.run`).run(threadId, provider, model, run);
    const day = Math.floor(now / DAY);
    db.prepare(`UPDATE model_outcomes SET max_streak = MAX(max_streak, ?) WHERE provider = ? AND model = ? AND task = ? AND day = ?`).run(run, provider, model, task, day);
  }
  if (contextTokens && contextTokens > 0) {
    const day = Math.floor(now / DAY);
    db.prepare(`UPDATE model_outcomes SET max_context = MAX(max_context, ?) WHERE provider = ? AND model = ? AND task = ? AND day = ?`).run(Math.round(contextTokens), provider, model, task, day);
  }
}

/** Failure categories that say something about the model. Everything else is the provider, the account or the policy. */
const MODEL_FAULT = new Set(['structured-output-retries', 'context-window-exceeded', 'max-output-tokens']);

export type FailureKind = 'model' | 'policy' | 'other';

export function failureKind(category: string | null, interruptionReason: string | null): FailureKind {
  if (interruptionReason) return 'other'; // Cloudroom or a person ended it
  if (category === 'policy') return 'policy';
  return category && MODEL_FAULT.has(category) ? 'model' : 'other';
}

export function recordFailure(db: DB, provider: string, model: string, task: string, kind: FailureKind, now: number, threadId?: string | null): void {
  // Any failed turn ends the thread's run of completed turns (a cancellation never reaches here: it neither counts nor ends one).
  if (threadId) db.prepare(`DELETE FROM thread_streaks WHERE thread_id = ?`).run(threadId);
  bucket(db, provider, model, task, now, kind === 'model' ? 'failed_model' : kind === 'policy' ? 'excluded_policy' : 'excluded_other');
}

export function recordSignal(db: DB, provider: string, model: string, task: string, kind: SignalKind, now: number): void {
  const column = SIGNAL_COLUMN[kind];
  if (!column) throw new Error(`a signal is one of ${SIGNAL_KINDS.join(', ')}`);
  bucket(db, provider, model, task, now, column);
}

// ---------------------------------------------------------------- ranking

const pct = (n: number) => `${Math.round(n * 100)}%`;
const words = (s: ModelStats) => `${pct(s.score!)} from ${s.evidence.toFixed(0)} signals`;

/**
 * Order the peers of an auto preset. Overrides stay first, in order. Everyone else keeps the operator's order until there
 * is evidence: a model with enough signals goes above a peer only when its score is better by MARGIN, and a model whose score
 * fell under DEMOTE_BELOW goes behind peers with none. Old signals fade (half-life 14 days), so a demoted model recovers as
 * the bad days age out or new good ones arrive.
 */
export function rank(db: DB, lanes: AutoLane[], task: string | null, now: number): AutoLane[] {
  const fixed = lanes.filter((l) => l.origin === 'override');
  const rest = lanes.filter((l) => l.origin !== 'override').map((l) => ({ l, s: statsFor(db, l.lane.provider, l.lane.model ?? '', task, now) }));
  const demoted = (x: (typeof rest)[number]) => x.s.score !== null && x.s.score < DEMOTE_BELOW;
  const placed: typeof rest = [];
  for (const x of [...rest.filter((r) => !demoted(r)), ...rest.filter(demoted)]) {
    let at = placed.length;
    if (x.s.score !== null && !demoted(x)) {
      for (let i = 0; i < placed.length; i++) {
        const p = placed[i]!;
        if (p.s.score !== null && x.s.score - p.s.score >= MARGIN) {
          at = i;
          break;
        }
      }
    }
    placed.splice(at, 0, x);
  }
  const baseOrder = rest.map((r) => r.l);
  return [
    ...fixed,
    ...placed.map((x, i) => {
      const from = baseOrder.indexOf(x.l);
      let rankNote = '';
      if (demoted(x)) rankNote = `demoted: ${words(x.s)}, under ${pct(DEMOTE_BELOW)}; it recovers as old signals fade`;
      else if (i !== from && x.s.score !== null) {
        const below = placed[i + 1];
        rankNote = below?.s.score != null ? `above ${below.l.lane.model}: ${words(x.s)} vs ${words(below.s)}` : `moved up: ${words(x.s)}`;
      }
      return rankNote ? { ...x.l, rank: rankNote } : x.l;
    }),
  ];
}

/** Auto lanes ranked for a task, with every lane's reason: what the governor's candidate list is built from. */
export function effective(db: DB, preset: Preset, catalog: Map<string, CatalogModel[]> | undefined, task: string | null, now: number): AutoLane[] {
  const lanes = autoLanes(db, preset, catalog);
  return preset.mode === 'auto' ? rank(db, lanes, task, now) : lanes;
}


// ---------------------------------------------------------------- trusted, deduplicated reports

/** Most reports one reporting thread may add for one model in a day. Feedback from the operator is not capped. */
export const AGENT_REPORT_CAP = 5;

export type ReportResult = 'recorded' | 'duplicate' | 'capped';

/**
 * A quality report about the model a thread ran on. The same report (thread, kind, turn) counts once, however many times it is
 * sent, and one reporting thread can add only AGENT_REPORT_CAP a day for one model. `ref` names the turn the report is about.
 */
export function recordReport(db: DB, r: { threadId: string; provider: string; model: string; task: string; kind: SignalKind; ref: string; reporter: string; now: number }): ReportResult {
  if (db.prepare(`SELECT 1 FROM outcome_reports WHERE thread_id = ? AND kind = ? AND ref = ?`).get(r.threadId, r.kind, r.ref)) return 'duplicate';
  if (r.reporter !== 'operator') {
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM outcome_reports WHERE reporter = ? AND provider = ? AND model = ? AND at >= ?`).get(r.reporter, r.provider, r.model, r.now - DAY) as { n: number }).n;
    if (n >= AGENT_REPORT_CAP) return 'capped';
  }
  db.prepare(`INSERT INTO outcome_reports (thread_id, kind, ref, reporter, provider, model, at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(r.threadId, r.kind, r.ref, r.reporter, r.provider, r.model, r.now);
  recordSignal(db, r.provider, r.model, r.task, r.kind, r.now);
  return 'recorded';
}
