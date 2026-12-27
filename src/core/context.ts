// Numeric prompt-size facts only; no conversation text is stored here. Internal records use
// the existing settings table, like the provider snapshot, and are not operator settings.
import type { DB } from './schema.js';
import type { Lane } from './policies.js';
import { defaultModel, knownContext } from './presets.js';

const REFUSED = '__context_refused:';
const PROMPT = '__context_prompt:';
const factKey = (lane: Lane) => `${REFUSED}${JSON.stringify([lane.provider, lane.model])}`;

export function sizeFact(db: DB, key: string): number | null {
  const row = db.prepare('SELECT value FROM governor_settings WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return null;
  try {
    const n: unknown = JSON.parse(row.value);
    return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
  } catch { return null; }
}

export function keepSize(db: DB, key: string, tokens: number): void {
  db.prepare('INSERT OR REPLACE INTO governor_settings (key, value) VALUES (?, ?)').run(key, JSON.stringify(Math.ceil(tokens)));
}

export function promptSize(db: DB, threadId: string): number {
  return sizeFact(db, PROMPT + threadId) ?? 0;
}
export function keepPromptSize(db: DB, threadId: string, tokens: number): void {
  keepSize(db, PROMPT + threadId, tokens);
}

/** The smallest refused input is an exclusive upper bound, even if a listing later grows. */
export function recordRefusal(db: DB, lane: Lane, tokens: number, counted = false, scoped?: number): void {
  if (!lane.model || !Number.isFinite(tokens) || tokens <= 0) return;
  // A listed size is lowered only by a count the provider gave, and near it: our own estimate, or one odd refusal, never cripples a model.
  const listed = listedLimit(db, lane, lane.model, scoped); // `scoped`: the size only the thread's machine lists
  if (listed !== null && (!counted || tokens < listed / 2)) return;
  keepSize(db, factKey(lane), Math.min(sizeFact(db, factKey(lane)) ?? Infinity, tokens));
}

function listedLimit(db: DB, lane: Lane, model: string, scoped?: number): number | null {
  if (lane.provider === 'pi' && model === 'qwickapps/macstudio/qwen4') return 131_000;
  const caps = db.prepare('SELECT context_window FROM model_caps WHERE provider = ? AND model = ?').get(lane.provider, model) as { context_window: number | null } | undefined;
  const listed = scoped ?? caps?.context_window;
  return listed && listed > 0 ? listed : knownContext(model);
}

export function promptLimit(db: DB, lane: Lane, scoped?: number): number | null {
  const model = lane.model ?? defaultModel(db, lane.provider);
  if (!model) return null;
  const limit = listedLimit(db, lane, model, scoped);
  const refused = sizeFact(db, factKey({ provider: lane.provider, model }));
  return refused !== null ? Math.min(limit ?? Infinity, refused - 1) : limit;
}

export function sizeWhyNot(db: DB, lane: Lane, tokens: number, scoped?: number): string | null {
  const limit = promptLimit(db, lane, scoped);
  return limit !== null && tokens > limit ? `conversation needs about ${tokens} prompt tokens; this model takes ${limit}` : null;
}

/** Prefer the provider's actual input count to an estimate when its error includes one. */
export function refusedTokens(text: string | null | undefined): number | null {
  const match = text?.match(/(?:prompt[^\d\n:]*:\s*|input[^\d\n:]*:\s*)([\d,]+)\s*tokens|([\d,]+)\s*tokens\s*>/i);
  const n = match ? Number((match[1] ?? match[2])!.replaceAll(',', '')) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}
