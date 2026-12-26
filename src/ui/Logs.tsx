import { useRealtime } from '@cloudroom-dev/plugin-sdk/app';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { LogPage, LogRow } from '../core/logs.js';
import { PRIORITY_NAMES, shortTitle } from '../core/labels.js';
import type { StatusSnapshot } from '../core/stats.js';
import type { ModelPolicy, Priority } from '../core/types.js';
import { when } from './format.js';
import { eventWords } from './Overview.js';
import { Card, cachedView, ErrorNote, Loading, Pill, saveView, useGov, useLive, type Go } from './shared.js';

const PAGE = 50;
const RANGES = [
  { id: '1h', name: 'Last hour', ms: 3_600_000 },
  { id: '24h', name: 'Last 24 hours', ms: 86_400_000 },
  { id: '7d', name: 'Last 7 days', ms: 7 * 86_400_000 },
  { id: 'all', name: 'Everything kept', ms: 0 },
];

type Page = LogPage & { groups: { id: string; name: string }[] };

function tone(kind: string): 'ok' | 'warn' | 'bad' | 'accent' | 'quiet' {
  if (['admitted', 'resumed', 'returned', 'change_applied', 'provider_up'].includes(kind)) return 'ok';
  if (['held', 'rerouted', 'no_lane', 'moved_by_hand', 'retry_scheduled', 'change_proposed', 'reserved', 'stall_restarted', 'stall_left', 'director_stalled', 'quota_paused'].includes(kind)) return 'warn';
  if (['preempted', 'hard_stop', 'rate_limited', 'stop_failed', 'resume_failed', 'reroute_failed', 'quota_unavailable', 'recovery_escalated', 'stall_escalated', 'lane_closed', 'provider_down', 'host_busy'].includes(kind)) return 'bad';
  if (kind.startsWith('change_') || kind.endsWith('_updated') || kind.endsWith('_set')) return 'accent';
  return 'quiet';
}

export function Logs({ go, thread }: { go: Go; thread: string | null }) {
  const rpc = useGov();
  const [groups, setGroups] = useState<string[]>([]);
  const [threadId, setThreadId] = useState<string>(thread ?? '');
  const [lane, setLane] = useState('');
  const [text, setText] = useState('');
  const [find, setFind] = useState('');
  const [range, setRange] = useState('24h');
  const [live, setLive] = useState(true);
  const [cursors, setCursors] = useState<(number | undefined)[]>([undefined]);
  // The newest page as last seen with the same filters draws at once; the read refreshes it.
  const viewKey = `logs:${JSON.stringify([groups, threadId, lane, find, range])}`;
  const [page, setPage] = useState<Page | null>(() => cachedView<Page>(viewKey));
  const [rows, setRows] = useState<LogRow[]>(() => cachedView<Page>(viewKey)?.events ?? []);
  const [fresh, setFresh] = useState<Set<number>>(new Set());
  const [unseen, setUnseen] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);
  const status = useLive(async () => (await rpc.call('status', null)) as StatusSnapshot, [rpc], 30_000, 'status');
  const policies = useLive(async () => ((await rpc.call('policies.list', null)) as { policies: ModelPolicy[] }).policies, [rpc], 0, 'policies');

  useEffect(() => setThreadId(thread ?? ''), [thread]);
  useEffect(() => {
    const t = setTimeout(() => setFind(text.trim()), 300);
    return () => clearTimeout(t);
  }, [text]);

  const since = RANGES.find((r) => r.id === range)!.ms;
  const filters = useCallback(
    () => ({
      groups: groups.length ? groups : undefined,
      threadId: threadId || undefined,
      policyId: lane || undefined,
      text: find || undefined,
      since: since ? Date.now() - since : undefined,
    }),
    [groups, threadId, lane, find, since],
  );
  const index = cursors.length - 1;

  const load = useCallback(async () => {
    const my = ++seq.current;
    setLoading(true);
    try {
      const p = (await rpc.call('logs.query', { ...filters(), before: cursors[index], limit: PAGE })) as Page;
      if (my !== seq.current) return;
      if (index === 0) saveView(viewKey, p);
      setPage(p);
      setRows(p.events);
      setFresh(new Set());
      setUnseen(0);
      setError(null);
    } catch (err) {
      if (my === seq.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, [rpc, filters, cursors, index, viewKey]);

  useEffect(() => {
    void load();
  }, [load]);

  // Reset to the newest page whenever a filter changes.
  useEffect(() => setCursors([undefined]), [groups, threadId, lane, find, range]);

  const newest = rows[0]?.id;
  const pull = useCallback(async () => {
    if (index !== 0 || !live) {
      setUnseen((n) => n + 1);
      return;
    }
    try {
      const p = (await rpc.call('logs.query', { ...filters(), after: newest ?? 0, limit: 100 })) as Page;
      if (!p.events.length) return;
      setRows((r) => [...p.events, ...r].slice(0, 500));
      setFresh(new Set(p.events.map((e) => e.id)));
      setPage((old) => (old ? { ...old, total: p.total, newestId: p.newestId } : old));
    } catch {
      // the next event or refresh catches up
    }
  }, [rpc, filters, newest, index, live]);
  useRealtime('event', () => void pull());

  const toggle = (g: string) => setGroups((gs) => (gs.includes(g) ? gs.filter((x) => x !== g) : [...gs, g]));
  const threads = [...(status.data?.running ?? []), ...(status.data?.waiting ?? [])];
  const knownThread = threads.find((t) => t.thread_id === threadId);
  const first = index * PAGE + 1;
  const last = index * PAGE + rows.length;

  return (
    <main className="op-main" data-testid="optimus-logs">
      <div className="op-between" style={{ alignItems: 'flex-end' }}>
        <div className="op-stack">
          <h1 className="op-h1-sm">Logs</h1>
          <p className="op-lead">Everything Optimus decided and every change, newest first.</p>
        </div>
        <label className="op-inline" style={{ gap: 8 }}>
          <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />
          <span className="op-strong">Live</span>
          <span className="op-dot" style={{ background: live ? 'var(--op-ok-dot)' : 'var(--op-ink3)' }} aria-hidden="true" />
        </label>
      </div>

      <Card className="op-stack">
        <div className="op-inline" role="group" aria-label="What to show">
          <button type="button" className="op-chip" aria-pressed={groups.length === 0} onClick={() => setGroups([])}>
            Everything
          </button>
          {(page?.groups ?? []).map((g) => (
            <button key={g.id} type="button" className="op-chip" aria-pressed={groups.includes(g.id)} onClick={() => toggle(g.id)}>
              {g.name}
            </button>
          ))}
        </div>
        <div className="op-filters">
          <label className="op-field">
            <span className="op-muted">Thread</span>
            <select className="op-select" value={threadId} onChange={(e) => setThreadId(e.target.value)}>
              <option value="">Every thread</option>
              {threadId && !knownThread && <option value={threadId}>{shortTitle(rows.find((r) => r.thread_id === threadId)?.title) ?? 'This thread'}</option>}
              {threads.map((t) => (
                <option key={t.thread_id} value={t.thread_id}>
                  {shortTitle(t.title) ?? t.thread_id}
                </option>
              ))}
            </select>
          </label>
          <label className="op-field">
            <span className="op-muted">Lane</span>
            <select className="op-select" value={lane} onChange={(e) => setLane(e.target.value)}>
              <option value="">Every lane</option>
              {(policies.data ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.display_name}
                </option>
              ))}
            </select>
          </label>
          <label className="op-field">
            <span className="op-muted">When</span>
            <select className="op-select" value={range} onChange={(e) => setRange(e.target.value)}>
              {RANGES.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>
          <label className="op-field op-grow" style={{ minWidth: 200 }}>
            <span className="op-muted">Find</span>
            <input className="op-input" type="search" value={text} placeholder="Words in the detail or a thread's title" onChange={(e) => setText(e.target.value)} />
          </label>
        </div>
      </Card>

      <ErrorNote error={error} />
      {unseen > 0 && (
        <button type="button" className="op-btn" style={{ alignSelf: 'center' }} onClick={() => (setCursors([undefined]), void load())}>
          New events: show the newest
        </button>
      )}

      <Card>
        {!page && loading ? (
          <Loading lines={8} />
        ) : rows.length === 0 ? (
          <p className="op-empty">Nothing matches these filters.</p>
        ) : (
          <div className="op-scroll-x">
            <table className="op-table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>What</th>
                  <th>Thread</th>
                  <th className="op-hide-sm">Detail</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((e) => (
                  <tr key={e.id} className={fresh.has(e.id) ? 'op-fresh' : undefined}>
                    <td className="op-nowrap op-muted">{when(e.at)}</td>
                    <td className="op-nowrap">
                      <Pill tone={tone(e.kind)}>{eventWords(e.kind)}</Pill>
                    </td>
                    <td>
                      {e.thread_id ? (
                        <button type="button" className="op-link" data-redact style={{ fontSize: 13, textAlign: 'left' }} onClick={() => go(`threads/${encodeURIComponent(e.thread_id!)}`)}>
                          {shortTitle(e.title) ?? 'A thread'}
                        </button>
                      ) : (
                        <span className="op-muted">–</span>
                      )}
                      {e.priority !== null && <span className="op-muted"> · {PRIORITY_NAMES[e.priority as Priority]}</span>}
                      {e.detail && <div className="op-show-sm op-small">{e.detail}</div>}
                    </td>
                    <td className="op-hide-sm op-small">{e.detail ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="op-between" style={{ marginTop: 14, alignItems: 'center' }}>
          <span className="op-muted">{page && rows.length ? `Showing ${first}–${last} of ${page.total >= 10000 ? 'more than 10,000' : page.total.toLocaleString()}` : ''}</span>
          <span className="op-inline">
            <button type="button" className="op-btn op-btn-sm" disabled={index === 0 || loading} onClick={() => setCursors((c) => c.slice(0, -1))}>
              Newer
            </button>
            <button type="button" className="op-btn op-btn-sm" disabled={!page?.nextBefore || loading} onClick={() => page?.nextBefore && setCursors((c) => [...c, page.nextBefore!])}>
              Older
            </button>
          </span>
        </div>
      </Card>
    </main>
  );
}
