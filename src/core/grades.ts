// Grading a whole catalog: which of the four grades (Super Smart, Smart, Average, Lightweight) a model most plausibly belongs to,
// the evidence for it, and an honest "ungraded" when the evidence is not enough. Discovery is not permission: a model graded here
// is only ever routed to if a preset's lanes (or the operator's overrides) name it.
import { autoLanes, parseModel } from './auto.js';
import { listPresets } from './presets.js';
import type { DB } from './schema.js';

export const GRADES = ['super-smart', 'smart', 'average', 'lightweight'] as const;
export type Grade = (typeof GRADES)[number];
export type GradeSource = 'operator' | 'family' | 'parameters' | 'none';

export const GRADE_NAMES: Record<Grade, string> = { 'super-smart': 'Super Smart', smart: 'Smart', average: 'Average', lightweight: 'Lightweight' };

export interface GradeCall {
  grade: Grade | null;
  source: GradeSource;
  /** Plain words, in order: what was used and what was missing. */
  basis: string[];
}

/** Advertised parameter count in billions: "70B", "8b", "1.2T", "400M". Null when it cannot be read. */
export function parseParameters(text: string | null | undefined): number | null {
  const m = /(\d+(?:\.\d+)?)\s*([mbt])\b/i.exec(text ?? '');
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2]!.toLowerCase();
  return unit === 't' ? n * 1000 : unit === 'm' ? n / 1000 : n;
}

/** The largest grade a context window allows: a model that cannot hold much is not Smart, whatever its size. */
function contextCap(context: number | null): { cap: Grade | null; why: string } {
  if (context === null) return { cap: null, why: 'context size unknown, so it does not limit the grade' };
  if (context < 16_000) return { cap: 'lightweight', why: `${Math.round(context / 1000)}k context is Lightweight at most` };
  if (context < 64_000) return { cap: 'average', why: `${Math.round(context / 1000)}k context is Average at most` };
  return { cap: null, why: `${Math.round(context / 1000)}k context does not limit the grade` };
}

const RANK: Record<Grade, number> = { 'super-smart': 0, smart: 1, average: 2, lightweight: 3 };
const lower = (a: Grade, b: Grade | null): Grade => (b && RANK[b] > RANK[a] ? b : a);

export interface FamilyIndex {
  /** provider|family -> the grade of the highest preset that lists a member, and the member named. */
  get(key: string): { grade: Grade; preset: string; member: string } | undefined;
}

/** The families the four grade presets already list, so an unfamiliar sibling of a listed model inherits its grade. */
export function familyIndex(db: DB): FamilyIndex {
  const map = new Map<string, { grade: Grade; preset: string; member: string }>();
  for (const preset of listPresets(db)) {
    if (!(GRADES as readonly string[]).includes(preset.id)) continue;
    const grade = preset.id as Grade;
    // The operator's own list counts, whatever the mode (an auto preset's derived lanes are not evidence of anything).
    for (const a of autoLanes(db, { ...preset, mode: 'manual' })) {
      if (!a.lane.model) continue;
      const p = parseModel(a.lane.model);
      if (!p.version) continue;
      const key = `${a.lane.provider}|${p.stem}`;
      const have = map.get(key);
      if (!have || RANK[grade] < RANK[have.grade]) map.set(key, { grade, preset: preset.name, member: a.lane.model });
    }
  }
  return { get: (k) => map.get(k) };
}

export interface CapsLike {
  provider: string;
  model: string;
  context_window: number | null;
  parameters: string | null;
}

/**
 * Grade one model. In order: the operator's correction; the same family as a model one of the four presets lists; the advertised
 * parameter count (Smart at most: size alone never makes a model Super Smart), limited by its context window. Anything else is
 * ungraded, with what was missing said.
 */
export function gradeModel(db: DB, caps: CapsLike, families: FamilyIndex): GradeCall {
  const fixed = db.prepare(`SELECT grade FROM model_grades WHERE provider = ? AND model = ?`).get(caps.provider, caps.model) as { grade: Grade } | undefined;
  if (fixed && (GRADES as readonly string[]).includes(fixed.grade)) return { grade: fixed.grade, source: 'operator', basis: ['set by you'] };
  const parsed = parseModel(caps.model);
  const ctx = contextCap(caps.context_window);
  const fam = parsed.version ? families.get(`${caps.provider}|${parsed.stem}`) : undefined;
  if (fam) {
    const grade = lower(fam.grade, ctx.cap);
    return { grade, source: 'family', basis: [`same family as ${fam.member}, which your ${fam.preset} preset lists`, ctx.why] };
  }
  const params = parseParameters(caps.parameters);
  if (params !== null) {
    const bySize: Grade = params >= 60 ? 'smart' : params >= 15 ? 'average' : 'lightweight';
    const grade = lower(bySize, ctx.cap);
    return { grade, source: 'parameters', basis: [`advertised size ${caps.parameters}: ${params >= 60 ? 'at least 60B is Smart' : params >= 15 ? '15B to 60B is Average' : 'under 15B is Lightweight'}; size alone never makes a model Super Smart`, ctx.why] };
  }
  return { grade: null, source: 'none', basis: ['no model of the same family is listed on your four grade presets', 'the catalog advertises no size', `context ${caps.context_window ? `${Math.round(caps.context_window / 1000)}k` : 'unknown'} alone says nothing about capability`] };
}

export function setModelGrade(db: DB, provider: string, model: string, grade: Grade | null, now: number): void {
  if (grade === null) db.prepare(`DELETE FROM model_grades WHERE provider = ? AND model = ?`).run(provider, model);
  else {
    if (!(GRADES as readonly string[]).includes(grade)) throw new Error(`a grade is one of ${GRADES.join(', ')}`);
    db.prepare(`INSERT INTO model_grades (provider, model, grade, at) VALUES (?, ?, ?, ?) ON CONFLICT(provider, model) DO UPDATE SET grade = excluded.grade, at = excluded.at`).run(provider, model, grade, now);
  }
}

export function getModelGrade(db: DB, provider: string, model: string): Grade | null {
  return ((db.prepare(`SELECT grade FROM model_grades WHERE provider = ? AND model = ?`).get(provider, model) as { grade: Grade } | undefined)?.grade ?? null);
}

// ---------------------------------------------------------------- the whole-catalog view

export interface GradeRow {
  provider: string;
  model: string;
  displayName: string | null;
  family: string | null;
  grade: Grade | null;
  source: GradeSource;
  basis: string[];
  context: number | null;
  vision: boolean | null;
  efforts: number;
  parameters: string | null;
  /** Discovery is not permission: the presets whose lanes name this model, or none. */
  routedBy: string[];
}

export interface GradeFilter {
  grade?: Grade | 'ungraded' | null;
  provider?: string | null;
  query?: string | null;
  minContext?: number | null;
  sort?: 'context' | 'grade' | 'name';
  offset?: number;
  limit?: number;
}

export interface GradeView {
  total: number;
  /** How many models per grade (and ungraded) in the whole catalog, whatever the filter. */
  counts: Record<Grade | 'ungraded', number>;
  rows: GradeRow[];
}

/** Every model the catalogs list, graded, filtered and sorted. The routing column says whether any preset could use it. */
export function gradeCatalog(db: DB, f: GradeFilter = {}): GradeView {
  const caps = db.prepare(`SELECT provider, model, display_name, context_window, vision, efforts, parameters FROM model_caps WHERE in_catalog = 1 AND observed_from IS NULL`).all() as
    { provider: string; model: string; display_name: string | null; context_window: number | null; vision: number | null; efforts: string | null; parameters: string | null }[];
  const families = familyIndex(db);
  const routed = new Map<string, string[]>();
  for (const p of listPresets(db)) for (const a of autoLanes(db, p)) if (a.lane.model) routed.set(`${a.lane.provider}:${a.lane.model}`, [...(routed.get(`${a.lane.provider}:${a.lane.model}`) ?? []), p.name]);
  const counts: GradeView['counts'] = { 'super-smart': 0, smart: 0, average: 0, lightweight: 0, ungraded: 0 };
  let rows: GradeRow[] = caps.map((c) => {
    const call = gradeModel(db, c, families);
    counts[call.grade ?? 'ungraded']++;
    const parsed = parseModel(c.model);
    return {
      provider: c.provider, model: c.model, displayName: c.display_name, family: parsed.version ? parsed.stem.replace(/\|/g, ' ') : null,
      grade: call.grade, source: call.source, basis: call.basis, context: c.context_window, vision: c.vision === null ? null : c.vision === 1,
      efforts: c.efforts ? c.efforts.split(',').length : 0, parameters: c.parameters, routedBy: routed.get(`${c.provider}:${c.model}`) ?? [],
    };
  });
  if (f.grade) rows = rows.filter((r) => (f.grade === 'ungraded' ? r.grade === null : r.grade === f.grade));
  if (f.provider) rows = rows.filter((r) => r.provider === f.provider);
  if (f.minContext) rows = rows.filter((r) => (r.context ?? 0) >= f.minContext!);
  if (f.query?.trim()) {
    const q = f.query.trim().toLowerCase();
    rows = rows.filter((r) => `${r.provider} ${r.model} ${r.displayName ?? ''} ${r.family ?? ''}`.toLowerCase().includes(q));
  }
  const order = (g: Grade | null) => (g === null ? 9 : RANK[g]);
  const by = f.sort ?? 'grade';
  rows.sort((a, b) =>
    by === 'context' ? (b.context ?? -1) - (a.context ?? -1) || a.model.localeCompare(b.model)
    : by === 'name' ? a.model.localeCompare(b.model) || a.provider.localeCompare(b.provider)
    : order(a.grade) - order(b.grade) || (b.context ?? -1) - (a.context ?? -1) || a.model.localeCompare(b.model));
  const total = rows.length;
  const offset = Math.max(0, f.offset ?? 0);
  return { total, counts, rows: rows.slice(offset, offset + Math.min(200, Math.max(1, f.limit ?? 50))) };
}
