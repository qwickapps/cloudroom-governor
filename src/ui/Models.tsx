import { useState } from 'react';
import { providerLabel } from '../core/labels.js';
import { modelName, type CatalogRow } from './ModelPicker.js';
import { ErrorNote, useGov, useLive } from './shared.js';

export function Models() {
  const rpc = useGov();
  const [query, setQuery] = useState('');
  const list = useLive(async () => (await rpc.call('models.list', null)) as { models: CatalogRow[]; ready: string[] }, [rpc], 60_000);
  const rows = list.data?.models.filter((m) => `${modelName(m)} ${providerLabel(m.provider)}`.toLowerCase().includes(query.toLowerCase())) ?? [];
  return <div className="op-stack"><label className="op-field"><span>Search models</span><input className="op-input" type="search" value={query} onChange={(e) => setQuery(e.target.value)} /></label><ErrorNote error={list.error} />{!list.data ? <p>Loading models…</p> : <><p className="op-small">{rows.length} models</p><ul className="op-preset-models" style={{ maxHeight: 480, overflowY: 'auto' }} aria-label="Models">{rows.map((m) => <li key={`${m.provider}:${m.model}`}><span className="op-grow"><strong>{modelName(m)}</strong><span className="op-small">{providerLabel(m.provider)}</span></span><span className="op-small">{m.in_catalog && list.data!.ready.includes(m.provider) ? 'Ready' : 'Not available'}</span></li>)}</ul>{!rows.length && <p>No models match.</p>}</>}</div>;
}
