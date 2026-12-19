import { useEffect, useMemo, useRef, useState } from 'react';
import { modelLabel, providerLabel } from '../core/labels.js';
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

export function modelName(m: Pick<CatalogRow, 'display_name' | 'model'>): string {
  return m.display_name?.trim() || modelLabel(m.model);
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
export function ModelPicker({ models, selected, onToggle, onClose }: { models: CatalogRow[]; selected: string[]; onToggle: (lane: string) => void; onClose: () => void }) {
  const listed = useMemo(() => models.filter((m) => m.in_catalog), [models]);
  const providers = useMemo(() => [...new Set(listed.map((m) => m.provider))].sort(providerOrder), [listed]);
  const [tab, setTab] = useState<string>(() => providers[0] ?? '');
  const [q, setQ] = useState('');
  const [typed, setTyped] = useState('');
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
  useEffect(() => {
    if (!providers.includes(tab) && providers[0]) setTab(providers[0]);
  }, [providers, tab]);

  const query = q.trim().toLowerCase();
  const rows = query ? listed.filter((m) => `${modelName(m)} ${m.model} ${providerLabel(m.provider)} ${m.source ? sourceLabel(m.source) : ''}`.toLowerCase().includes(query)) : listed.filter((m) => m.provider === tab);
  // Group: by provider while searching across all; by source within a harness tab.
  const groups = new Map<string, CatalogRow[]>();
  for (const m of rows) {
    const g = query ? providerLabel(m.provider) : m.source && m.source !== m.provider ? sourceLabel(m.source) : '';
    groups.set(g, [...(groups.get(g) ?? []), m]);
  }
  const sorted = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));

  return (
    <div ref={box} className="op-picker" role="dialog" aria-label="Pick models">
      <div className="op-picker-tabs" role="tablist" aria-label="Providers">
        {providers.map((p) => (
          <button key={p} type="button" role="tab" aria-selected={!query && tab === p} className="op-picker-tab" onClick={() => (setTab(p), setQ(''))}>
            {providerLabel(p)}
          </button>
        ))}
      </div>
      <div className="op-picker-search">
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <circle cx="11" cy="11" r="7" />
          <path d="M20 20l-3.5-3.5" />
        </svg>
        <input ref={search} type="search" aria-label="Search models" placeholder="Search models" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="op-picker-list" role="listbox" aria-multiselectable="true">
        {providers.length === 0 && <p className="op-empty">No model lists read yet. Optimus reads each provider's list every few minutes.</p>}
        {providers.length > 0 && rows.length === 0 && <p className="op-empty">No model matches.</p>}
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
                      {query && <span className="op-muted"> · {m.source && m.source !== m.provider ? sourceLabel(m.source) : providerLabel(m.provider)}</span>}
                    </span>
                    {m.is_default ? <span className="op-picker-tag">Default</span> : null}
                    {m.vision ? <span className="op-picker-tag">Images</span> : null}
                    {m.context_window ? <span className="op-picker-tag">{m.context_window >= 1_000_000 ? `${Math.round(m.context_window / 1_000_000)}M` : `${Math.round(m.context_window / 1000)}k`}</span> : null}
                    <span className="op-picker-check" aria-hidden="true">
                      {on ? '✓' : ''}
                    </span>
                  </button>
                );
              })}
          </div>
        ))}
      </div>
      <form
        className="op-picker-foot"
        onSubmit={(e) => {
          e.preventDefault();
          const v = typed.trim();
          if (/^[^:\s]+:\S+$/.test(v) && !selected.includes(v)) onToggle(v);
          setTyped('');
        }}
      >
        <input className="op-input op-grow" aria-label="A model not listed, as provider:model" placeholder="Not listed? provider:model" value={typed} onChange={(e) => setTyped(e.target.value)} />
        <button type="submit" className="op-btn op-btn-sm" disabled={!/^[^:\s]+:\S+$/.test(typed.trim())}>
          Add
        </button>
        <button type="button" className="op-btn op-btn-sm op-btn-primary" onClick={onClose}>
          Done
        </button>
      </form>
    </div>
  );
}
