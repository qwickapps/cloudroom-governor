// Model sources. An ACP harness (OpenCode, Hermes, Antigravity…) is a route, not an account: one
// harness can reach many providers, and each model it runs is spent somewhere: a subscription
// account, a machine of yours, a free tier, a pay-per-use API key. The source is read from the
// model id (opencode/flint-free, anthropic/claude-sonnet, custom:qwen4-think:…), so one setting
// per source covers every harness and machine that uses it.

import type { DB } from './schema.js';

export type SourceKind = 'account' | 'local' | 'free' | 'api' | 'unknown';

export interface Source {
  id: string;
  kind: SourceKind;
  /** For an account: the provider whose usage is read (claude-code, codex). */
  quota_provider: string | null;
  updated_at: number;
}

export interface SourceUse {
  source: Source;
  /** Harnesses (ACP providers) seen using it, and how many models. */
  routes: { provider: string; models: number }[];
  models: string[];
}

/** A harness's catch-all lane with no account of its own: a route to many sources, not a pool. */
export function isRoute(p: { provider: string; model_pattern: string; quota_provider: string | null; upstream: string | null }): boolean {
  return isAcpProvider(p.provider) && p.model_pattern === '*' && !p.quota_provider && !p.upstream;
}

export const SOURCE_KINDS: SourceKind[] = ['account', 'local', 'free', 'api', 'unknown'];

const LOCAL_PREFIXES = new Set(['ollama', 'lmstudio', 'lm-studio', 'llamacpp', 'llama.cpp', 'local', 'vllm', 'mlx']);

/**
 * A harness that is a route to many sources, not an account: the ACP harnesses (ids start `acp-`) and
 * Pi, which reaches OpenRouter and other providers the same way but has no `acp-` prefix.
 */
export function isAcpProvider(provider: string): boolean {
  return provider.startsWith('acp-') || provider === 'pi';
}

/**
 * The source a model on a harness is spent from: the prefix of its id (opencode/x → opencode,
 * custom:qwen4-think:default_model → custom:qwen4-think), OpenCode's free models apart from its
 * paid ones, and the harness itself when the id names no provider. Null for a native provider
 * (claude-code, codex…), which is its own account.
 */
export function sourceOf(provider: string, model: string | null): string | null {
  if (!isAcpProvider(provider)) return null;
  const m = (model ?? '').trim();
  if (!m) return provider;
  let prefix: string | null = null;
  if (m.startsWith('custom:')) {
    const seg = m.split(':')[1];
    prefix = seg ? `custom:${seg.toLowerCase()}` : 'custom';
  } else if (m.includes('/')) prefix = m.split('/')[0]!.toLowerCase();
  else if (m.includes(':')) prefix = m.split(':')[0]!.toLowerCase();
  if (!prefix) return provider;
  if (prefix === 'opencode' && /(^|[-_.])free($|[-_.])/i.test(m.split('/').slice(1).join('/'))) return 'opencode-free';
  // OpenRouter marks its free models with a `:free` suffix, and its free router (upstream id
  // openrouter/free, `openrouter/openrouter/free` in Pi) is free by that exact id. Its other routers
  // (auto, auto-code, pareto-code, fusion) can pick paid models, and everything else stays paid.
  if (prefix === 'openrouter' && (/:free$/i.test(m) || m.toLowerCase() === 'openrouter/openrouter/free')) return 'openrouter-free';
  return prefix;
}

/** A first guess for a source no one has set: local runtimes are local, OpenCode's and OpenRouter's free models are free. */
export function guessKind(id: string): SourceKind {
  if (LOCAL_PREFIXES.has(id)) return 'local';
  if (id === 'opencode-free' || id === 'openrouter-free') return 'free';
  return 'unknown';
}

export function getSource(db: DB, id: string): Source | undefined {
  return db.prepare(`SELECT * FROM upstreams WHERE id = ?`).get(id) as Source | undefined;
}

/** Remember a source the first time it is seen, with its guessed kind. */
export function noteSource(db: DB, id: string, now: number): void {
  db.prepare(`INSERT OR IGNORE INTO upstreams (id, kind, quota_provider, updated_at) VALUES (?, ?, NULL, ?)`).run(id, guessKind(id), now);
}

export function noteSourcesFor(db: DB, provider: string, models: (string | null)[], now: number): void {
  for (const m of models) {
    const id = sourceOf(provider, m);
    if (id) noteSource(db, id, now);
  }
}

export class SourceError extends Error {}

export function setSource(db: DB, input: { id: string; kind: SourceKind; quota_provider?: string | null }, now: number): Source {
  if (!SOURCE_KINDS.includes(input.kind)) throw new SourceError(`kind must be one of ${SOURCE_KINDS.join(', ')}`);
  const q = input.kind === 'account' ? (input.quota_provider ?? '').trim() : '';
  if (input.kind === 'account' && !q) throw new SourceError('an account source needs the provider whose usage is read (claude-code, codex…)');
  db.prepare(
    `INSERT INTO upstreams (id, kind, quota_provider, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, quota_provider = excluded.quota_provider, updated_at = excluded.updated_at`,
  ).run(input.id, input.kind, q || null, now);
  return getSource(db, input.id)!;
}

export function deleteSource(db: DB, id: string): void {
  db.prepare(`DELETE FROM upstreams WHERE id = ?`).run(id);
}

/** Every source, with the harnesses and models seen using it (from catalogs and threads). */
export function listSources(db: DB): SourceUse[] {
  const sources = db.prepare(`SELECT * FROM upstreams ORDER BY id`).all() as Source[];
  const lanes = [
    ...(db.prepare(`SELECT provider, model FROM model_caps WHERE in_catalog = 1`).all() as { provider: string; model: string | null }[]),
    ...(db.prepare(`SELECT DISTINCT provider, model FROM thread_class WHERE provider IS NOT NULL`).all() as { provider: string; model: string | null }[]),
  ];
  return sources.map((source) => {
    const routes = new Map<string, Set<string>>();
    for (const l of lanes) {
      if (sourceOf(l.provider, l.model) !== source.id) continue;
      const set = routes.get(l.provider) ?? new Set<string>();
      if (l.model) set.add(l.model);
      routes.set(l.provider, set);
    }
    const models = new Set<string>();
    for (const s of routes.values()) for (const m of s) models.add(m);
    return { source, routes: [...routes.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([provider, ms]) => ({ provider, models: ms.size })), models: [...models].sort() };
  });
}

/** A source in plain words. */
export function sourceLabel(id: string): string {
  if (id === 'opencode-free') return 'OpenCode free models';
  if (id === 'openrouter-free') return 'OpenRouter free models';
  if (id === 'opencode') return 'OpenCode Zen (paid)';
  if (id.startsWith('custom:')) return `Custom: ${id.slice(7)}`;
  if (id.startsWith('acp-')) {
    const base = id.slice(4).replace(/[-_]+/g, ' ');
    return `${base.charAt(0).toUpperCase()}${base.slice(1)}'s own provider`;
  }
  const known: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI', google: 'Google', openrouter: 'OpenRouter', ollama: 'Ollama', lmstudio: 'LM Studio', groq: 'Groq', deepseek: 'DeepSeek', mistral: 'Mistral', xai: 'xAI' };
  return known[id] ?? id.charAt(0).toUpperCase() + id.slice(1);
}
