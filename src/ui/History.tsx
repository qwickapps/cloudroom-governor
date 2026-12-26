import { useState } from 'react';
import type { ChangeRecord, ChangeStatus } from '../core/changes.js';
import { whoText } from './ChangeCard.js';
import { when } from './format.js';
import { Card, ErrorNote, Loading, Pill, useGov, useLive } from './shared.js';

const FILTERS: { id: string; name: string; status?: ChangeStatus[] }[] = [
  { id: 'all', name: 'All' },
  { id: 'proposed', name: 'Waiting for your OK', status: ['proposed'] },
  { id: 'applied', name: 'Applied', status: ['applied'] },
  { id: 'undone', name: 'Undone or discarded', status: ['undone', 'discarded'] },
];

export function History() {
  const rpc = useGov();
  const [filter, setFilter] = useState('all');
  const [older, setOlder] = useState<ChangeRecord[]>([]);
  const [next, setNext] = useState<number | null | undefined>(undefined);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const status = FILTERS.find((f) => f.id === filter)?.status;
  const page = useLive(async () => (await rpc.call('changes.list', { status, limit: 25 })) as { changes: ChangeRecord[]; nextBefore: number | null }, [rpc, filter], 15_000, `history:${filter}`);

  const first = page.data?.changes ?? [];
  const items = [...first, ...older.filter((o) => !first.some((f) => f.id === o.id))];
  const cursor = next === undefined ? (page.data?.nextBefore ?? null) : next;

  const more = async () => {
    if (!cursor) return;
    const r = (await rpc.call('changes.list', { status, before: cursor, limit: 25 })) as { changes: ChangeRecord[]; nextBefore: number | null };
    setOlder((o) => [...o, ...r.changes]);
    setNext(r.nextBefore);
  };
  const act = async (c: ChangeRecord, what: 'apply' | 'discard' | 'undo') => {
    setBusy(c.id);
    setError(null);
    try {
      const r = (await rpc.call(what === 'apply' ? 'changes.apply' : what === 'discard' ? 'changes.discard' : 'changes.undo', { id: c.id })) as { ok: boolean; error: string | null };
      if (!r.ok) setError(r.error);
      setOlder([]);
      setNext(undefined);
      page.reload();
    } finally {
      setBusy(null);
    }
  };

  return (
    <main className="op-main" data-testid="optimus-history">
      <div className="op-stack">
        <h1 className="op-h1-sm">History</h1>
        <p className="op-lead">Every change to Optimus, who made it and what it did. Undo puts things back as they were just before.</p>
      </div>
      <div className="op-inline" role="group" aria-label="Show">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            className="op-chip"
            aria-pressed={filter === f.id}
            onClick={() => {
              setFilter(f.id);
              setOlder([]);
              setNext(undefined);
            }}
          >
            {f.name}
          </button>
        ))}
      </div>
      <ErrorNote error={error ?? page.error} />
      <Card>
        {!page.data ? (
          <Loading lines={5} />
        ) : items.length === 0 ? (
          <p className="op-empty">No changes yet. Changes you make on these pages, from Ask or from an agent show here.</p>
        ) : (
          <ol className="op-timeline">
            {items.map((c) => (
              <li key={c.id}>
                <div className="op-muted">{when(c.at)}</div>
                <div className="op-stack" style={{ gap: 4 }}>
                  <div className="op-h3">{c.title}</div>
                  {c.lines.slice(0, 4).map((l, i) => (
                    <div key={i} className="op-small">
                      {l.label}: <span className="op-was">{l.before}</span> → <span className="op-now">{l.after}</span>
                    </div>
                  ))}
                  {c.lines.length > 4 && <div className="op-muted">and {c.lines.length - 4} more</div>}
                  {c.note && <div className="op-small">{c.note}</div>}
                  <div className="op-muted">
                    {whoText(c)}
                    {c.undoneAt ? ` · undone ${when(c.undoneAt)}` : ''}
                  </div>
                </div>
                <div className="op-inline" style={{ justifyContent: 'flex-end' }}>
                  {c.status === 'proposed' ? (
                    <>
                      <button type="button" className="op-btn op-btn-primary op-btn-sm" disabled={busy === c.id} onClick={() => void act(c, 'apply')}>
                        Apply
                      </button>
                      <button type="button" className="op-btn op-btn-sm" disabled={busy === c.id} onClick={() => void act(c, 'discard')}>
                        Discard
                      </button>
                    </>
                  ) : c.canUndo ? (
                    <button type="button" className="op-btn op-btn-sm" disabled={busy === c.id} onClick={() => void act(c, 'undo')}>
                      {busy === c.id ? 'Undoing…' : 'Undo'}
                    </button>
                  ) : (
                    <Pill tone={c.status === 'applied' ? 'ok' : 'quiet'}>{c.status === 'applied' ? 'Applied' : c.status === 'undone' ? 'Undone' : 'Discarded'}</Pill>
                  )}
                </div>
              </li>
            ))}
          </ol>
        )}
        {cursor && (
          <div style={{ textAlign: 'center', marginTop: 12 }}>
            <button type="button" className="op-btn" onClick={() => void more()}>
              Show older
            </button>
          </div>
        )}
      </Card>
    </main>
  );
}
