import { experimental_ProviderIcon as CloudroomProviderIcon } from '@cloudroom-dev/plugin-sdk/app';
import { useEffect, useMemo, useRef, useState } from 'react';
import { modelLabel, providerLabel } from '../core/labels.js';
import { CLOUDROOM_AGENTS_SETTINGS, openCloudroomPage } from './shared.js';
import { sourceLabel } from '../core/upstreams.js';

export interface CatalogRow {
  provider: string;
  model: string;
  in_catalog: number;
  vision: number | null;
  context_window: number | null;
  tags: string;
  display_name: string | null;
  is_default: number | null;
  source: string | null;
}

/** A provider as Cloudroom shows it (`models.list`'s `providers`). */
export interface ProviderRow {
  id: string;
  name: string;
  logoUrl: string | null;
  pluginId: string | null;
  glyph?: string | null;
  tint?: { light: string; dark: string } | null;
}

/**
 * What tells apart providers that Cloudroom shows under the same name (two OpenCodes, say): the
 * part of each id that isn't the name, such as "ACP" or "ACP review", and "Built-in" for the one
 * whose id is just the name. Providers with a name of their own get no chip.
 */
export function sourceChips(ids: string[], nameOf: (id: string) => string): Map<string, string> {
  const byName = new Map<string, string[]>();
  for (const id of ids) {
    const key = nameOf(id).toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), id]);
  }
  const chips = new Map<string, string>();
  for (const [name, same] of byName) {
    if (same.length < 2) continue;
    const nameWords = new Set(name.split(/[\s_-]+/).filter(Boolean));
    for (const id of same) {
      const rest = id
        .toLowerCase()
        .split(/[\s_-]+/)
        .filter((w) => w && !nameWords.has(w));
      chips.set(id, rest.length ? rest.map((w) => (w === 'acp' ? 'ACP' : w)).join(' ') : 'Built-in');
    }
  }
  return chips;
}

/**
 * A provider's mark, drawn by Cloudroom itself the way its own model picker draws it: the logo as
 * a mask filled with the text colour (or the provider's own tint), so it reads on light and dark.
 */
function ProviderMark({ provider }: { provider: ProviderRow }) {
  return (
    <CloudroomProviderIcon
      providerKind="agent"
      provider={{
        id: provider.id,
        logoUrl: provider.logoUrl,
        icon: provider.glyph ? { glyph: provider.glyph } : null,
        strings: provider.tint ? { iconTint: provider.tint } : undefined,
      }}
      fallback="Code"
      className="op-picker-logo"
      aria-hidden="true"
    />
  );
}

export function modelName(m: Pick<CatalogRow, 'display_name' | 'model'>): string {
  const name = m.display_name?.trim() || modelLabel(m.model);
  // Codex may advertise only "6.3-Astra". Keep the model family visible.
  return /^gpt[-_]/i.test(m.model) && /^\d+(?:\.\d+)*(?:[- ]|$)/.test(name)
    ? `GPT-${name.replace(/^(\d+(?:\.\d+)*)[- ]+/, '$1 ')}`
    : name;
}

/** Native providers first (Claude Code, Codex…), then harnesses, each by name. */
function providerOrder(a: string, b: string): number {
  const acp = (p: string) => (p.startsWith('acp-') ? 1 : 0);
  return acp(a) - acp(b) || providerLabel(a).localeCompare(providerLabel(b));
}

/**
 * Pick models the way Cloudroom's own picker does: a tab per provider, a search box, and the
 * models of a harness grouped by where they are spent. A click adds or removes a model.
 */
export function ModelPicker({
  models,
  selected,
  onToggle,
  onClose,
  providers: info = [],
  ready = null,
}: {
  models: CatalogRow[];
  selected: string[];
  onToggle: (lane: string) => void;
  onClose: () => void;
  /** How Cloudroom shows each provider (name, logo). */
  providers?: ProviderRow[];
  /** Providers Cloudroom calls ready; null when not known yet. */
  ready?: string[] | null;
}) {
  const listed = useMemo(() => models.filter((m) => m.in_catalog), [models]);
  const providers = useMemo(() => [...new Set(listed.map((m) => m.provider))].sort(providerOrder), [listed]);
  const byId = useMemo(() => new Map(info.map((p) => [p.id, p])), [info]);
  const nameOf = (id: string) => byId.get(id)?.name ?? providerLabel(id);
  const chips = useMemo(() => sourceChips(providers, (id) => byId.get(id)?.name ?? providerLabel(id)), [providers, byId]);
  const notReady = (id: string) => ready !== null && !ready.includes(id);
  const [picked, setTab] = useState<string>('');
  // The tab picked, or the first one (the lists may arrive after the picker opens).
  const tab = providers.includes(picked) ? picked : (providers[0] ?? '');
  const [q, setQ] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    search.current?.focus();
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    const click = (e: MouseEvent) => {
      // Outside the picker and its button: close. The button toggles it itself.
      const wrap = box.current?.parentElement ?? box.current;
      if (wrap && !wrap.contains(e.target as Node)) onClose();
    };
    document.addEventListener('keydown', key);
    document.addEventListener('mousedown', click);
    return () => {
      document.removeEventListener('keydown', key);
      document.removeEventListener('mousedown', click);
    };
  }, [onClose]);

  const toSettings = () => {
    onClose();
    openCloudroomPage(CLOUDROOM_AGENTS_SETTINGS);
  };
  const query = q.trim().toLowerCase();
  const rows = query
    ? listed.filter((m) => `${modelName(m)} ${m.model} ${providerLabel(m.provider)} ${m.source ? sourceLabel(m.source) : ''}`.toLowerCase().includes(query))
    : listed.filter((m) => m.provider === tab);
  // Group: by provider while searching across all; by source within a harness tab.
  const groups = new Map<string, CatalogRow[]>();
  for (const m of rows) {
    const g = query ? [nameOf(m.provider), chips.get(m.provider)].filter(Boolean).join(' · ') : m.source && m.source !== m.provider ? sourceLabel(m.source) : '';
    groups.set(g, [...(groups.get(g) ?? []), m]);
  }
  const sorted = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));

  return (
    <div ref={box} className="op-picker" role="dialog" aria-label="Pick models">
      <div className="op-picker-strip">
        <div className="op-picker-tabs" role="tablist" aria-label="Providers">
          {providers.map((p) => {
            const label = [nameOf(p), chips.get(p)].filter(Boolean).join(' · ');
            const on = !query && tab === p;
            return (
              <button
                key={p}
                type="button"
                role="tab"
                aria-selected={on}
                aria-label={notReady(p) ? `${label} (not ready)` : label}
                title={notReady(p) ? `${label} (not ready in Cloudroom)` : label}
                className={`op-picker-tab${notReady(p) ? ' op-picker-tab-off' : ''}`}
                onClick={() => (setTab(p), setQ(''))}
              >
                <ProviderMark provider={byId.get(p) ?? { id: p, name: nameOf(p), logoUrl: null, pluginId: null }} />
                {on && <span className="op-picker-tab-name">{nameOf(p)}</span>}
                {chips.get(p) && <span className="op-picker-chip">{chips.get(p)}</span>}
              </button>
            );
          })}
        </div>
        <button type="button" className="op-picker-tab op-picker-connect" aria-label="Connect agent" title="Connect agent" onClick={toSettings}>
          <span aria-hidden="true">+</span>
        </button>
      </div>
      <div className="op-picker-search">
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <circle cx="11" cy="11" r="7" />
          <path d="M20 20l-3.5-3.5" />
        </svg>
        <input ref={search} type="search" aria-label="Search models" placeholder="Search models" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="op-picker-list" role="listbox" aria-multiselectable="true" aria-label="Models">
        {providers.length === 0 && <p className="op-empty">No model lists read yet. Optimus reads each provider's list every few minutes.</p>}
        {providers.length > 0 && rows.length === 0 && <p className="op-empty">No model matches.</p>}
        {!query && tab && notReady(tab) && (
          <p className="op-note">{nameOf(tab)} isn't ready in Cloudroom yet, so a preset can list these models but they won't be used until it is.</p>
        )}
        {sorted.map(([group, ms]) => (
          <div key={group || 'all'}>
            {group && <div className="op-picker-group">{group}</div>}
            {ms
              .sort((a, b) => (b.is_default ?? 0) - (a.is_default ?? 0) || modelName(a).localeCompare(modelName(b)))
              .map((m) => {
                const lane = `${m.provider}:${m.model}`;
                const on = selected.includes(lane);
                return (
                  <button key={lane} type="button" role="option" aria-selected={on} className="op-picker-item" onClick={() => onToggle(lane)}>
                    <span className="op-grow">
                      <span className="op-picker-name">{modelName(m)}</span>
                      {m.source && m.source !== m.provider && query ? <span className="op-muted"> · {sourceLabel(m.source)}</span> : null}
                    </span>
                    {m.is_default ? <span className="op-picker-tag">Default</span> : null}
                    {m.vision ? <span className="op-picker-tag">Images</span> : null}
                    {m.context_window ? (
                      <span className="op-picker-tag">
                        {m.context_window >= 1_000_000 ? `${Math.round(m.context_window / 1_000_000)}M` : `${Math.round(m.context_window / 1000)}k`}
                      </span>
                    ) : null}
                    <span className="op-picker-check" aria-hidden="true">
                      {on ? '✓' : ''}
                    </span>
                  </button>
                );
              })}
          </div>
        ))}
      </div>
      <div className="op-picker-foot">
        <span className="op-grow">Models come from the agents connected in Cloudroom.</span>
        <button type="button" className="op-btn op-btn-sm" onClick={toSettings}>
          Manage agents in Settings
        </button>
      </div>
    </div>
  );
}
