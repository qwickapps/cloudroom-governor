import { parseLanes, type Lane } from './policies.js';
import type { DB } from './schema.js';

/**
 * A preset says how capable a thread's model must be: an ordered list of lanes (`provider` or
 * `provider:model`), the reasoning effort to run them at, and what each model must be able to
 * do. It is separate from priority: priority says who goes first, the preset which models a
 * thread may use.
 */
export interface Preset {
  id: string;
  name: string;
  description: string;
  /** Comma-separated lanes, best first. */
  lanes: string;
  /** Reasoning effort set when the governor moves a thread onto one of the lanes; null leaves it. */
  effort: Effort | null;
  /** Comma-separated needs: vision, long_context, or any tag you set on models. */
  needs: string;
  /** A preset this one may step down to when none of its own lanes has room; null: never. */
  step_down: string | null;
  position: number;
  /** auto: lanes are maintained from the catalogs; manual: the list is used as written. */
  mode: 'auto' | 'manual';
  /** Ordered overrides (comma-separated provider:model): tried first, in this order, in auto mode. */
  auto_order: string;
  /** Lanes (provider:model) auto mode never uses. */
  auto_exclude: string;
  updated_at: number;
}

export const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

/** Context windows at least this large count as long_context. */
export const LONG_CONTEXT = 200_000;

export class PresetError extends Error {}

export type PresetInput = Partial<Omit<Preset, 'updated_at'>> & { id: string };

export function listPresets(db: DB): Preset[] {
  return db.prepare(`SELECT * FROM presets ORDER BY position, id`).all() as Preset[];
}

export function getPreset(db: DB, id: string): Preset | undefined {
  return db.prepare(`SELECT * FROM presets WHERE id = ?`).get(id) as Preset | undefined;
}

export function presetLanes(p: Preset): Lane[] {
  return parseLanes(p.lanes);
}

export function presetNeeds(p: Preset): string[] {
  return p.needs
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

export function validatePreset(db: DB, p: Omit<Preset, 'updated_at'>): string[] {
  const errs: string[] = [];
  if (!p.id || !/^[a-z0-9][a-z0-9._-]*$/.test(p.id)) errs.push('id must be lowercase letters, digits, . _ or -');
  if (!p.name?.trim()) errs.push('name must not be empty');
  const lanes = parseLanes(p.lanes ?? '');
  if (lanes.some((l) => !/^[a-z0-9][a-z0-9._-]*$/i.test(l.provider))) errs.push('lanes must be comma-separated provider or provider:model entries');
  if (p.effort !== null && !(EFFORTS as readonly string[]).includes(p.effort)) errs.push(`effort must be one of ${EFFORTS.join(', ')}, or empty`);
  if (typeof p.needs !== 'string' || /[^a-z0-9_,\s-]/i.test(p.needs)) errs.push('needs must be comma-separated words such as vision, long_context');
  if (p.step_down !== null) {
    if (p.step_down === p.id) errs.push('a preset cannot step down to itself');
    else if (!getPreset(db, p.step_down)) errs.push(`step_down names no preset: ${p.step_down}`);
  }
  if (!Number.isInteger(p.position)) errs.push('position must be a whole number');
  if (p.mode !== 'auto' && p.mode !== 'manual') errs.push('mode must be auto or manual');
  for (const [k, v] of [['auto_order', p.auto_order], ['auto_exclude', p.auto_exclude]] as const) {
    if (typeof v !== 'string' || parseLanes(v).some((l) => !l.model || !/^[a-z0-9][a-z0-9._-]*$/i.test(l.provider))) errs.push(`${k} must be comma-separated provider:model entries`);
  }
  return errs;
}

export function upsertPreset(db: DB, input: PresetInput, now: number): Preset {
  const existing = getPreset(db, input.id);
  const merged = {
    name: input.id,
    description: '',
    lanes: '',
    effort: null,
    needs: '',
    step_down: null,
    position: (db.prepare(`SELECT COALESCE(MAX(position), -1) + 1 AS n FROM presets`).get() as { n: number }).n,
    mode: 'manual',
    auto_order: '',
    auto_exclude: '',
    ...(existing ?? {}),
    ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)),
  } as Omit<Preset, 'updated_at'>;
  if ((merged.effort as unknown) === '') merged.effort = null;
  if ((merged.step_down as unknown) === '') merged.step_down = null;
  const errs = validatePreset(db, merged);
  if (errs.length) throw new PresetError(errs.join('; '));
  db.prepare(
    `INSERT INTO presets (id, name, description, lanes, effort, needs, step_down, position, mode, auto_order, auto_exclude, updated_at)
     VALUES (@id, @name, @description, @lanes, @effort, @needs, @step_down, @position, @mode, @auto_order, @auto_exclude, @updated_at)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, lanes = excluded.lanes,
       effort = excluded.effort, needs = excluded.needs, step_down = excluded.step_down, position = excluded.position,
       mode = excluded.mode, auto_order = excluded.auto_order, auto_exclude = excluded.auto_exclude, updated_at = excluded.updated_at`,
  ).run({ ...merged, updated_at: Math.max(now, (existing?.updated_at ?? -1) + 1) });
  return getPreset(db, input.id)!;
}

/** Effective assignments, including archived threads, without double-counting saved classes. */
export function presetThreads(db: DB, id: string): string[] {
  return (db.prepare(`SELECT thread_id FROM thread_class WHERE preset = ? UNION
    SELECT thread_id FROM thread_seen s WHERE preset = ? AND NOT EXISTS
    (SELECT 1 FROM thread_class c WHERE c.thread_id = s.thread_id)`).all(id, id) as { thread_id: string }[]).map((r) => r.thread_id);
}

export function deletePreset(db: DB, id: string): void {
  const routes = db.prepare('SELECT label FROM routes WHERE preset = ?').all(id) as { label: string }[];
  if (routes.length) throw new PresetError(`Change the preset on these routes before deleting: ${routes.map((r) => r.label).join(', ')}`);
  const used = presetThreads(db, id).length;
  if (used > 0) throw new PresetError(`${id} is the preset of ${used} threads; give them another first`);
  const stepping = db.prepare(`SELECT id FROM presets WHERE step_down = ?`).get(id) as { id: string } | undefined;
  if (stepping) throw new PresetError(`${stepping.id} steps down to ${id}; change that first`);
  if (db.prepare(`DELETE FROM presets WHERE id = ?`).run(id).changes === 0) throw new PresetError(`no preset named ${id}`);
}

// ---------------------------------------------------------------- model capabilities

/** One model as a provider's catalog lists it (`bb.sdk.providers.models`). */
export interface CatalogModel {
  selectedOnly?: boolean;
  model: string;
  vision?: boolean | null;
  contextWindow?: number | null;
  localOnly?: boolean | null;
  efforts?: string[];
  /** The provider's own name for it (6.3-Astra), when it gives one. */
  displayName?: string | null;
  /** The provider's default model. */
  isDefault?: boolean | null;
  /** Permission modes its harness supports on this machine, when known. */
  permissionModes?: string[] | null;
  /** The advertised parameter count ("70B"), when the catalog gives one. */
  parameters?: string | null;
  creator?: string | null;
}

export interface ModelCaps {
  provider: string;
  model: string;
  in_catalog: number;
  vision: number | null;
  context_window: number | null;
  local_only: number | null;
  efforts: string | null;
  tags: string;
  observed_at: number | null;
  display_name: string | null;
  is_default: number | null;
  parameters: string | null;
  creator: string | null;
}

/** Store a provider's catalog. Models it no longer lists stay, marked not in the catalog; tags you set stay. */
export function recordCatalog(db: DB, provider: string, models: CatalogModel[], now: number, from: 'threads' | null = null): void {
  db.transaction(() => {
    db.prepare(`UPDATE model_caps SET in_catalog = 0 WHERE provider = ?`).run(provider);
    const put = db.prepare(
      `INSERT INTO model_caps (provider, model, in_catalog, vision, context_window, local_only, efforts, observed_at, display_name, is_default, observed_from, parameters, creator)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider, model) DO UPDATE SET in_catalog = 1, vision = excluded.vision, context_window = excluded.context_window,
         local_only = excluded.local_only, efforts = excluded.efforts, observed_at = excluded.observed_at,
         display_name = excluded.display_name, is_default = excluded.is_default, observed_from = excluded.observed_from,
         parameters = excluded.parameters, creator = excluded.creator`,
    );
    const b = (v: boolean | null | undefined) => (v === true ? 1 : v === false ? 0 : null);
    for (const m of models) put.run(provider, m.model, b(m.vision), m.contextWindow ?? null, b(m.localOnly), m.efforts?.length ? m.efforts.join(',') : null, now, m.displayName?.trim() || null, b(m.isDefault), from, m.parameters?.trim() || null, m.creator?.trim() || null);
  })();
}

/** Set your own tags on a model (vision, long_context, or any word a preset can need). */
export function tagModel(db: DB, provider: string, model: string, tags: string[]): void {
  db.prepare(
    `INSERT INTO model_caps (provider, model, tags) VALUES (?, ?, ?)
     ON CONFLICT(provider, model) DO UPDATE SET tags = excluded.tags`,
  ).run(provider, model, tags.map((t) => t.trim()).filter(Boolean).join(','));
}

export function modelCaps(db: DB, provider: string, model: string): ModelCaps | undefined {
  return db.prepare(`SELECT * FROM model_caps WHERE provider = ? AND model = ?`).get(provider, model) as ModelCaps | undefined;
}

/**
 * Whether the provider reported a model list of its own. A list made from the models its threads
 * run on (observed_from 'threads') only adds models to pick; it never rules a model out.
 */
export function catalogKnown(db: DB, provider: string): boolean {
  return !!db.prepare(`SELECT 1 FROM model_caps WHERE provider = ? AND in_catalog = 1 AND observed_from IS NULL`).get(provider);
}

/**
 * Whether a lane can serve a preset, as far as what is known of its model: it must be in its
 * provider's catalog when that has been read, and have every need (from the catalog or your
 * tags). A need that nothing says the model has counts as missing.
 */
export function laneFits(db: DB, lane: Lane, needs: string[], scoped?: CatalogModel): { ok: boolean; why: string | null } {
  if (lane.model === null) {
    return needs.length ? { ok: false, why: `names no model, so ${needs.join(' and ')} can't be checked` } : { ok: true, why: null };
  }
  const caps = modelCaps(db, lane.provider, lane.model);
  if (!scoped && catalogKnown(db, lane.provider) && !caps?.in_catalog) return { ok: false, why: `${lane.model} is not in ${lane.provider}'s model list` };
  const tags = (caps?.tags ?? '').split(',').map((t) => t.trim());
  const missing = needs.filter((n) => {
    if (tags.includes(n)) return false;
    if (n === 'vision') return scoped ? !scoped.vision : caps?.vision !== 1;
    if (n === 'long_context') return ((scoped ? scoped.contextWindow : caps?.context_window) ?? knownContext(lane.model!) ?? 0) < LONG_CONTEXT;
    return true;
  });
  return missing.length ? { ok: false, why: `${lane.model} is not known to have ${missing.join(' and ')}` } : { ok: true, why: null };
}

/** The model a provider-only lane runs: the provider's default, else the first it lists. Null when its list hasn't been read. */
export function defaultModel(db: DB, provider: string): string | null {
  const r = db.prepare(`SELECT model FROM model_caps WHERE provider = ? AND in_catalog = 1 ORDER BY COALESCE(is_default, 0) DESC, model LIMIT 1`).get(provider) as { model: string } | undefined;
  return r?.model ?? null;
}

/**
 * Context windows of well-known model families, for a catalog that doesn't give one: Claude Opus
 * and Sonnet have at least 200k tokens, GPT-5 and later 400k, Gemini 1M. Anything else is unknown.
 */
export function knownContext(model: string): number | null {
  const m = model.toLowerCase();
  // A "[1m]" model id asks for the one-million-token context.
  if (/\[1m\]/.test(m)) return 1_000_000;
  // Every current Claude model (Opus, Sonnet, Fable, Haiku) has at least 200k tokens.
  if (/claude[-_ ]?(opus|sonnet|fable|haiku)|(^|[/:])(opus|sonnet|fable|haiku)\b/.test(m)) return 200_000;
  if (/gpt-?([5-9]|\d{2})/.test(m)) return 400_000;
  if (/gemini/.test(m)) return 1_000_000;
  return null;
}
