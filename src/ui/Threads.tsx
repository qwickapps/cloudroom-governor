import { setFeedbackContext } from './feedback/context.js';
import { useBbNavigate } from '@cloudroom-dev/plugin-sdk/app';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ThreadLive } from '../core/activity.js';
import type { ChangeOp, ChangeRecord } from '../core/changes.js';
import type { Explanation } from '../core/insight.js';
import { machineName as machineNameOf } from '../core/machines.js';
import { laneLabel, PRIORITY_HELP, PRIORITY_NAMES, shortTitle } from '../core/labels.js';
import type { Preset } from '../core/presets.js';
import type { Priority } from '../core/types.js';
import { at, forWords, inTime } from './format.js';
import { useAsk } from './OptimusAsk.js';
import { Card, ErrorNote, Loading, Pill, useGov, useLive, type Go } from './shared.js';
import { ThreadActions } from './ThreadActions.js';
import { useMachines } from './Machines.js';
import { ChooseModel } from './ChooseModel.js';
import { eventWords } from './Overview.js';

/** Where a thread runs, in a few words: the model alone ("Claude Opus"), else its harness. */
function whereWords(t: { provider: string | null; model: string | null }): string | null {
  return t.provider ? laneLabel({ provider: t.provider, model: t.model }).split(' (')[0]! : null;
}

/** One plain line for a thread Optimus holds: how long it has waited for room, or worked. */
/** Running steps pulse; finished ones carry a mark you can tell apart: a tick, a cross or a stop (and say it to a screen reader). */
function FeedMark({ outcome }: { outcome: 'running' | 'done' | 'failed' | 'stopped' }) {
  const label = { running: 'Running', done: 'Done', failed: 'Failed', stopped: 'Stopped' }[outcome];
  const glyph = { done: 'M5 12l5 5 9-10', failed: 'M6 6l12 12M18 6L6 18', stopped: 'M7 7h10v10H7z', running: '' }[outcome];
  return (
    <span className={`op-feed-mark op-feed-${outcome}`}>
      {outcome === 'running' ? (
        <span className="op-live-dot" aria-hidden="true" />
      ) : (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d={glyph} />
        </svg>
      )}
      <span className="op-sr-only">{label}: </span>
    </span>
  );
}

/**
 * The thread list's scroller: a named region the keyboard can reach, with a visible "more below" button while
 * rows are out of sight, so a long list never looks cut off.
 */
function ScrollRegion({ label, children }: { label: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  const measure = () => {
    const el = box.current;
    if (el) setMore(el.scrollHeight - el.scrollTop - el.clientHeight > 4);
  };
  useEffect(() => {
    measure();
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  });
  return (
    <div className="op-thread-scroll-wrap">
      <div ref={box} className="op-thread-scroll" data-testid="thread-list-scroll" role="region" aria-label={label} tabIndex={0} onScroll={measure}>
        {children}
      </div>
      {more && (
        <button type="button" className="op-more-below" onClick={() => box.current?.scrollTo({ top: box.current.scrollHeight, behavior: 'smooth' })}>
          ↓ More threads below
        </button>
      )}
    </div>
  );
}

export function heldLine(t: { governed: string | null; since: number | null; provider: string | null; model: string | null; stuck?: boolean; retry?: boolean; unverified?: boolean; moving?: boolean; retryAt?: number | null; refusals?: number; ahead?: number | null; ignored?: number | null; turnProvider?: string | null; turnModel?: string | null }, now: number): string | null {
  if (!t.governed || t.since === null) return null;
  const span = forWords(now - t.since);
  const where = whereWords(t);
  // Three different holds: only the first is waiting for room.
  if (t.governed === 'waiting' && t.stuck && (t.refusals ?? 0) >= 3) return `Switch refused ${t.refusals} times over ${span}: the pending turn may be this message itself, so it will not start by itself`;
  if (t.governed === 'waiting' && t.stuck) return `Stuck for ${span}, not waiting for room: it will not start by itself`;
  if (t.governed === 'waiting' && t.moving) return `Switching its model (${span}): the thread was just moved to its preset's model; a queued message cannot follow a model change, so it is checked again in a moment and marked stuck if it still asks for another model`;
  if (t.governed === 'waiting' && t.unverified) return `Held ${span}: its preset's models can't be verified, so it does not start on the model it asked for; asking again${t.retryAt ? ` at ${new Date(t.retryAt).toISOString().slice(11, 16)} UTC` : ' shortly'}`;
  if (t.governed === 'waiting' && t.retry && t.refusals === 0) return `Model switch failed. Retrying${t.retryAt ? ` at ${new Date(t.retryAt).toISOString().slice(11, 16)} UTC` : ' shortly'}`;
  if (t.governed === 'waiting' && t.retry) return `Switch refused for ${span}: asking again${t.retryAt ? ` at ${new Date(t.retryAt).toISOString().slice(11, 16)} UTC` : ' shortly'}`;
  if (t.governed === 'waiting') {
    const line = where ? `Waiting ${span} for room on ${where}` : `Waiting ${span} for room`;
    const n = t.ahead ?? 0;
    const skipped = t.ignored ?? 0;
    return `${line}${n > 0 ? `, ${n} ${n === 1 ? 'thread' : 'threads'} ahead` : ''}${skipped > 0 ? ` (${skipped} stuck, not counted)` : ''}`;
  }
  if (t.governed === 'stopping') return 'Stopping to make room for more urgent work';
  // The turn runs on the lane it asked for; the thread's own setting applies to its next message.
  const turn = t.turnProvider ? whereWords({ provider: t.turnProvider, model: t.turnModel ?? null }) : null;
  const on = turn ?? where;
  const differs = !!turn && !!where && turn !== where;
  // Only what the turn was admitted for is known: Cloudroom's events do not name the model that executed. A new message can name its own model,
  // so the thread's setting is not a promise about the next one.
  const base = turn ? `Admitted for ${turn} · ${span}` : on ? `Working on ${on} for ${span}` : `Working for ${span}`;
  return differs ? `${base} · Thread set to ${where}` : base;
}

/** What a thread is doing now, one short line: "Running tests · 2 min" or "Last: Editing server.ts". */
export function liveLine(l: ThreadLive | null | undefined, now: number): string | null {
  if (!l?.doing) return null;
  if (!l.active) return `Last: ${l.doing}`;
  return l.at ? `${l.doing} · ${forWords(now - l.at)}` : l.doing;
}

/** Each thread's live activity, read every few seconds while the page is open. */
function useThreadLive(ids: string[]) {
  const rpc = useGov();
  const key = ids.join(',');
  return useLive(async () => (ids.length ? ((await rpc.call('threads.live', { threadIds: ids.slice(0, 40) })) as { live: Record<string, ThreadLive | null> }).live : {}), [rpc, key], 5_000);
}

/** One thread as `threads.all` lists it: Cloudroom's thread, with its Optimus preset and priority. */
export interface ListedRow {
  id: string;
  title: string | null;
  status: string;
  provider: string | null;
  model: string | null;
  updatedAt: number | null;
  parentThreadId: string | null;
  priority: number | null;
  preset: string | null;
  governed: 'running' | 'waiting' | 'stopping' | null;
  /** Since when Optimus has held it (started, or waiting for room). */
  since: number | null;
  /** The machine it runs on (Cloudroom host id), when known. */
  hostId?: string | null;
  /** Cloudroom waits on the person: a question to answer or a permission to grant. */
  needsYou?: boolean;
  /** Why its last turn failed and what Optimus does next. */
  failure?: string | null;
  /** Why Optimus holds it, when it waits. */
  reason?: string | null;
  /** It is held, but not for capacity: it needs a resend or a pick. */
  stuck?: boolean;
  /** Cloudroom refused a switch because its turn is pending or running: Optimus asks again by itself. */
  retry?: boolean;
  /** Held because no verified, eligible preset lane exists to move it to: asked again by itself. */
  unverified?: boolean;
  /** Optimus has just switched its thread to the preset's model: it is asked again in a moment. */
  moving?: boolean;
  retryAt?: number | null;
  /** How many times Cloudroom refused the switch. */
  refusals?: number;
  /** The lane the turn that is running now was requested on (the thread's own setting is provider/model). */
  turnProvider?: string | null;
  turnModel?: string | null;
  /** Threads in front of it for room on the same model, and earlier ones set aside as stuck (a capacity wait only). */
  ahead?: number | null;
  ignored?: number | null;
  /** Its permission mode at its last start, when Optimus saw it. */
  permissionMode?: string | null;
}

const BUSY = new Set(['active', 'running', 'starting', 'queued', 'waiting']);

type StateKey = 'needs' | 'waiting' | 'failed' | 'stopping' | 'running' | 'idle';
const STATE_WORDS: Record<StateKey, { text: string; tone: 'ok' | 'warn' | undefined }> = {
  needs: { text: 'Needs you', tone: 'warn' },
  waiting: { text: 'Waiting', tone: 'warn' },
  failed: { text: 'Failed', tone: 'warn' },
  stopping: { text: 'Stopping', tone: 'warn' },
  running: { text: 'Running', tone: 'ok' },
  idle: { text: 'Idle', tone: undefined },
};

/**
 * Its one state: Cloudroom waiting on the person first; then a message Optimus holds; then
 * Cloudroom's failure, which wins over a running lease Optimus still has (a stale one); then
 * Optimus stopping it to make room; then running (Optimus's lease or Cloudroom's own word).
 */
export function stateOf(t: ListedRow): StateKey {
  if (t.needsYou) return 'needs';
  if (t.governed === 'waiting') return 'waiting';
  if (t.status === 'failed' || t.status === 'error') return 'failed';
  if (t.governed === 'stopping') return 'stopping';
  if (t.governed === 'running' || t.status === 'active') return 'running';
  return 'idle';
}

/** Its state in a word. */
function stateWord(t: ListedRow): { text: string; tone: 'ok' | 'warn' | undefined } {
  const k = stateOf(t);
  if (k === 'waiting' && t.stuck) return { text: 'Stuck', tone: 'warn' };
  if (k === 'waiting' && t.retry) return { text: 'Retrying', tone: 'warn' };
  if (k === 'waiting' && t.unverified) return { text: 'Held', tone: 'warn' };
  if (k === 'waiting' && t.moving) return { text: 'Switching', tone: 'warn' };
  return STATE_WORDS[k];
}

/** A family's one state: the most urgent of its threads (needs you, then failed, waiting, stopping, running, idle). */
const FAMILY_ORDER: StateKey[] = ['needs', 'failed', 'waiting', 'stopping', 'running', 'idle'];
export function familyState(rows: ListedRow[]): StateKey {
  const seen = new Set(rows.map(stateOf));
  return FAMILY_ORDER.find((k) => seen.has(k)) ?? 'idle';
}

/** Busy threads first (waiting, then running), then the rest by newest activity. */
export function orderThreads(rows: ListedRow[]): ListedRow[] {
  const rank = (t: ListedRow) => (t.governed === 'waiting' ? 0 : t.governed || BUSY.has(t.status) ? 1 : 2);
  return [...rows].sort((a, b) => rank(a) - rank(b) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

/** Insert each matching thread's ancestry in busy-first order, then visit each family together. */
function families(rows: ListedRow[], matches: ListedRow[]) {
  const byId = new Map(rows.map(row => [row.id, row]));
  const children = new Map<string | null, ListedRow[]>();
  const added = new Set<string>();
  const visiting = new Set<string>();
  function insert(row: ListedRow) {
    if (added.has(row.id)) return;
    added.add(row.id);
    visiting.add(row.id);
    const parent = row.parentThreadId && !visiting.has(row.parentThreadId) && byId.get(row.parentThreadId);
    if (parent) insert(parent);
    visiting.delete(row.id);
    const key = parent ? parent.id : null;
    const siblings = children.get(key) ?? [];
    siblings.push(row);
    children.set(key, siblings);
  }
  for (const row of matches) insert(row);
  const result: { row: ListedRow; depth: number }[] = [];
  function visit(parent: string | null, depth: number) {
    for (const row of children.get(parent) ?? []) {
      result.push({ row, depth });
      visit(row.id, depth + 1);
    }
  }
  visit(null, 0);
  return result;
}

type Show = 'all' | StateKey;
/** Every state has a count, so they add up to All; Stopping shows only when there are some. */
const SHOW: { id: Show; label: string; always: boolean }[] = [
  { id: 'all', label: 'All', always: true },
  { id: 'needs', label: 'Needs you', always: true },
  { id: 'waiting', label: 'Waiting', always: true },
  { id: 'failed', label: 'Failed', always: true },
  { id: 'running', label: 'Running', always: true },
  { id: 'stopping', label: 'Stopping', always: false },
  { id: 'idle', label: 'Idle', always: true },
];

/** Which count a thread falls under: its one state. */
export function showOf(t: ListedRow): StateKey {
  return stateOf(t);
}

/** Narrow screens show the thread under the list: picking one moves focus to it, and Back returns. */
const narrow = () => typeof document !== 'undefined' && ['phone', 'tablet'].includes((document.querySelector('.op') as HTMLElement | null)?.dataset.layout ?? '');

const FOLDED_KEY = 'optimus.threads.folded';
function readFolded(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 500) : [];
  } catch {
    return [];
  }
}
function writeFolded(ids: string[]): void {
  try {
    localStorage.setItem(FOLDED_KEY, JSON.stringify(ids.slice(-500)));
  } catch {
    /* storage may be unavailable: folding then lasts for the visit */
  }
}

export function Threads({ go, selected }: { go: Go; selected: string | null }) {
  const rpc = useGov();
  const nav = useBbNavigate();
  const all = useLive(async () => (await rpc.call('threads.all', null)) as { threads: ListedRow[]; more?: boolean; blocks?: string[] }, [rpc], 5_000, 'threads.all');
  const machines = useMachines();
  const presets = useLive(async () => ((await rpc.call('presets.list', null)) as { presets: Preset[] }).presets, [rpc], 0, 'threads.presets');
  const [find, setFind] = useState('');
  const [show, setShow] = useState<Show>('all');
  // Filters on top of the state: subagents only, and threads on chosen machines; families on or off.
  const [onlyKids, setOnlyKids] = useState(false);
  const [onHosts, setOnHosts] = useState<string[]>([]);
  const [grouped, setGrouped] = useState(true);
  // The pick shows at once, in place: the page doesn't wait for Cloudroom's navigation to come back.
  const [picked, setPicked] = useState<string | null>(selected);
  useEffect(() => setPicked(selected), [selected]);
  const choose = (id: string) => {
    setPicked(id);
    go(`threads/${encodeURIComponent(id)}`);
  };
  const [attnAll, setAttnAll] = useState(false);
  const rows = orderThreads(all.data?.threads ?? []);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const q = find.trim().toLowerCase();
  const nameOfHost = (id: string | null | undefined) => (id ? (machines.data?.machines.find((m) => m.id === id)?.name ?? '') : '');
  // Search covers the title, its parent's title, its machine and its model.
  const haystack = (t: ListedRow) => [t.title, t.parentThreadId ? byId.get(t.parentThreadId)?.title : null, nameOfHost(t.hostId), t.model, t.provider].filter(Boolean).join(' ').toLowerCase();
  const matches = rows.filter(
    (t) => (show === 'all' || showOf(t) === show) && (!onlyKids || !!t.parentThreadId) && (!onHosts.length || (!!t.hostId && onHosts.includes(t.hostId))) && (!q || haystack(t).includes(q)),
  );
  const filtered = show !== 'all' || onlyKids || onHosts.length > 0;
  // A filter lists the threads alone; otherwise each with its family, unless families are off.
  const shown = grouped && !filtered ? families(rows, matches) : matches.map((row) => ({ row, depth: 0 }));
  const searching = q.length > 0 || filtered || !grouped;
  const hostsHere = [...new Set(rows.map((t) => t.hostId).filter((h): h is string => !!h))]
    .map((id) => ({ id, name: nameOfHost(id) }))
    .filter((h) => h.name)
    .sort((a, b) => a.name.localeCompare(b.name));
  // Each top-level thread with its family, in the order families() gives.
  const groups: { root: ListedRow; rows: { row: ListedRow; depth: number }[]; waiting: number; rootWaiting: boolean; state: StateKey }[] = [];
  for (const item of shown) {
    if (item.depth === 0 || !groups.length) groups.push({ root: item.row, rows: [], waiting: 0, rootWaiting: false, state: 'idle' });
    const g = groups[groups.length - 1]!;
    g.rows.push(item);
    if (item.row.governed === 'waiting') {
      // The top thread counts too (a folded family shows no row to say it waits), but apart, so the number never reads as a subagent count.
      if (item.depth > 0) g.waiting++;
      else g.rootWaiting = true;
    }
  }
  for (const g of groups) g.state = familyState(g.rows.map((x) => x.row));
  // What the feedback form may say about this page: the filters that are on and counts, never names or what was typed into the search.
  const stateCounts = rows.reduce<Record<string, number>>((acc, t) => ({ ...acc, [stateOf(t)]: (acc[stateOf(t)] ?? 0) + 1 }), {});
  const filterFacts = [
    show !== 'all' ? `State: ${STATE_WORDS[show as StateKey].text}` : null,
    onlyKids ? 'Subagents only' : null,
    onHosts.length ? `${onHosts.length} machine${onHosts.length === 1 ? '' : 's'} chosen` : null,
    !grouped ? 'Group by parent is off' : null,
    q ? 'A search is active' : null,
  ].filter((x): x is string => !!x);
  const noteFacts = [`Threads listed: ${matches.length} of ${rows.length}`, ...Object.entries(stateCounts).map(([k, n]) => `${n} ${STATE_WORDS[k as StateKey].text.toLowerCase()}`)];
  const contextKey = JSON.stringify([filterFacts, noteFacts]);
  useEffect(() => {
    setFeedbackContext({ view: 'threads', filters: filterFacts, notes: noteFacts });
    return () => setFeedbackContext({ filters: [], notes: [] });
  }, [contextKey]);
  const titles = new Map(rows.map(t => [t.id, shortTitle(t.title)]));
  const live = useThreadLive(matches.slice(0, 40).map(row => row.id));
  const [selection, setSelection] = useState({ query: q, id: null as string | null });
  const [notice, setNoticeText] = useState('');
  const [noticeCount, setNoticeCount] = useState(0);
  const setNotice = (text: string) => {
    setNoticeText(text);
    setNoticeCount((n) => n + 1);
  };
  // Which thread the focus panel shows, to move focus to its title only when another is picked (narrow screens).
  const shownPick = useRef<string | null>(null);
  const focusPick = useRef(false);
  // Folded families, by top-level thread id: kept while searching (clearing the search restores them) and across a page refresh.
  const [collapsed, setCollapsedState] = useState<string[]>(readFolded);
  const setCollapsed = (next: (c: string[]) => string[]) =>
    setCollapsedState((c) => {
      const v = next(c);
      writeFolded(v);
      return v;
    });
  const noticeRef = useRef<HTMLParagraphElement>(null);
  // A long list draws its first families at once and the rest a moment later, so the page opens fast.
  const [drawAll, setDrawAll] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setDrawAll(true), 0);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice, noticeCount]);
  const previouslyShown = selection.query === q && matches.some(t => t.id === selection.id);
  const defaultId = previouslyShown ? selection.id : matches[0]?.id ?? null;
  if (selection.query !== q || selection.id !== defaultId) setSelection({ query: q, id: defaultId });
  if (!all.data) {
    const err = all.error;
    return <main className="op-main">{err ? <ErrorNote error={`Couldn't load: ${err}`} /> : <Loading lines={6} />}</main>;
  }
  const current = picked ?? defaultId;
  const pick = current ? rows.find((t) => t.id === current) ?? null : null;
  focusPick.current = shownPick.current !== null && shownPick.current !== current && narrow();
  shownPick.current = current;
  const now = Date.now();
  const counts = Object.fromEntries(SHOW.map(({ id }) => [id, id === 'all' ? rows.length : rows.filter((t) => showOf(t) === id).length])) as Record<Show, number>;
  const blocks = all.data.blocks ?? [];
  // What needs the person: a question, a failed turn, then threads Optimus holds.
  const attention = (['needs', 'failed', 'waiting'] as const).flatMap((k) => rows.filter((t) => stateOf(t) === k));
  // Its listed descendants, each once (a parent cycle or a self-parent is counted once, never forever).
  const descendants = (id: string): number => {
    const seen = new Set<string>([id]);
    const queue = [id];
    while (queue.length) {
      const cur = queue.shift()!;
      for (const t of rows)
        if (t.parentThreadId === cur && !seen.has(t.id)) {
          seen.add(t.id);
          queue.push(t.id);
        }
    }
    return seen.size - 1;
  };
  const machineOf = (hostId: string | null) => {
    if (hostId && !machines.data) return machines.error ? "Couldn't read the machines" : 'Checking its machine…';
    return `On ${machineNameOf(hostId, machines.data?.machines)}`;
  };
  const presetName = (id: string | null) => (id ? (presets.data?.find((p) => p.id === id)?.name ?? id) : null);
  // Back to the list: the thread's own row, or, when its family is folded and the row is not there, that family's header.
  const backToList = () => {
    const row = document.querySelector<HTMLButtonElement>(`[data-thread-row="${CSS.escape(current ?? '')}"]`);
    if (row) return row.focus();
    const g = groups.find((x) => x.rows.some((r) => r.row.id === current));
    if (g) document.querySelector<HTMLButtonElement>(`[data-family="${CSS.escape(g.root.id)}"]`)?.focus();
  };
  // The families on screen that can fold (none while searching, filtering or with grouping off).
  const roots = searching ? [] : groups.filter((g) => g.rows.length > 1).map((g) => g.root.id);
  const allFolded = roots.length > 0 && roots.every((id) => collapsed.includes(id));
  return (
    <main className="op-main" data-testid="optimus-threads">
      {notice && (
        <p ref={noticeRef} role="status" tabIndex={-1}>
          {notice}
        </p>
      )}
      <div className="op-stack">
        <h1 className="op-h1-sm">Thread workspace</h1>
        <p className="op-muted">What needs you first, then everything else. Browsing and selecting change nothing.</p>
      </div>
      <div className="op-counts" role="group" aria-label="Show threads">
        {SHOW.filter((x) => x.always || counts[x.id] > 0 || show === x.id).map(({ id, label }) => (
          <button key={id} type="button" className="op-count" aria-pressed={show === id} onClick={() => setShow(id)}>
            <span>{label} </span>
            <b>{counts[id]}</b>
          </button>
        ))}
      </div>
      {(attention.length > 0 || blocks.length > 0) && (
        <section className="op-card op-stack op-attn" aria-labelledby="op-attn-h">
          <h2 id="op-attn-h" className="op-h2">
            Needs attention
          </h2>
          {blocks.map((line) => (
            <p key={line} className="op-small">
              {line}.
            </p>
          ))}
          <ul className="op-stack" style={{ gap: 10 }}>
            {attention.slice(0, attnAll ? attention.length : 3).map((t) => {
              const name = shortTitle(t.title) ?? 'Untitled thread';
              return (
                <li key={t.id} className="op-attn-row">
                  <div className="op-grow">
                    <div className="op-h3" data-redact>{name}</div>
                    <p className="op-small op-muted">
                      {stateOf(t) === 'needs'
                        ? 'Waiting for your answer in Cloudroom: open the thread to reply.'
                        : stateOf(t) === 'failed'
                          ? t.failure
                            ? `Its last turn failed: ${t.failure}.`
                            : 'Its last turn failed in Cloudroom: open the thread to see why and try again.'
                          : t.stuck
                            ? `Stuck, not waiting for capacity${t.reason ? `: ${t.reason}` : ''}. It will not start by itself: remove the message and send it again.`
                            : t.moving
                              ? `${heldLine(t, now)}. If it is marked stuck, remove the message and send it again.`
                              : t.unverified
                              ? `${heldLine(t, now)}${t.reason ? `: ${t.reason}` : ''}. Nothing is wrong with the thread, and it holds nobody else up. It is asked again when a preset model can be verified; if its queued message still asks for a model the preset does not list, it will be marked stuck and needs a resend.`
                              : t.retry && t.refusals === 0
                              ? `${heldLine(t, now)}. ${t.reason ?? ''}`
                              : t.retry
                              ? `${heldLine(t, now)}${t.reason ? `: ${t.reason}` : ''}. It is asked again. If the switch is accepted but the queued message still asks for another model, it is marked stuck and needs a resend; after three refusals it is marked stuck too, because the pending turn may be this message itself.`
                              : `${heldLine(t, now) ?? 'Waiting for room'}${t.reason ? `: ${t.reason}` : ''}. It starts by itself when there is room.`}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="op-btn op-btn-sm"
                    aria-label={`See details: ${name}`}
                    onClick={() => {
                      setShow('all');
                      setFind('');
                      setOnlyKids(false);
                      setOnHosts([]);
                      choose(t.id);
                    }}
                  >
                    See details
                  </button>
                </li>
              );
            })}
          </ul>
          {attention.length > 3 && !attnAll && (
            <button type="button" className="op-link" onClick={() => setAttnAll(true)}>
              Show {attention.length - 3} more that need attention
            </button>
          )}
        </section>
      )}
      <div className="op-split">
        <Card className="op-stack op-split-list" label="op-th-h">
          <div className="op-between">
            <h2 id="op-th-h" className="op-h2">
              Thread queue
            </h2>
            <span className="op-muted">
              {matches.length === rows.length ? (all.data.more ? `The ${rows.length} newest threads` : `${rows.length} ${rows.length === 1 ? 'thread' : 'threads'}`) : `${matches.length} of ${rows.length}`}
              {(['running', 'waiting', 'stopping', 'failed'] as const).map((k) => [k, rows.filter((t) => stateOf(t) === k).length] as const).filter(([, n]) => n > 0).map(([k, n]) => ` · ${n} ${k}`)}
            </span>
          </div>
          <label className="op-field">
            <span className="op-sr-only">Find a thread</span>
            <input className="op-input" type="search" placeholder="Find by title, parent, machine or model" value={find} onChange={(ev) => setFind(ev.target.value)} />
          </label>
          <div className="op-chips" role="group" aria-label="Filter threads">
            <button type="button" className="op-chip" aria-pressed={onlyKids} onClick={() => setOnlyKids((v) => !v)}>
              Subagents
            </button>
            {hostsHere.map((h) => (
              <button key={h.id} type="button" className="op-chip" aria-pressed={onHosts.includes(h.id)} onClick={() => setOnHosts((v) => (v.includes(h.id) ? v.filter((x) => x !== h.id) : [...v, h.id]))}>
                On {h.name}
              </button>
            ))}
            <button type="button" className="op-chip" aria-pressed={grouped} onClick={() => setGrouped((v) => !v)}>
              Group by parent
            </button>
            <button
              type="button"
              className="op-chip"
              disabled={!roots.length}
              onClick={() => setCollapsed((c) => (allFolded ? c.filter((x) => !roots.includes(x)) : [...new Set([...c, ...roots])]))}
            >
              {allFolded ? 'Open all' : 'Collapse all'}
            </button>
          </div>
          {shown.length === 0 && (
            <p className="op-empty">
              {q || filtered ? (all.data.more ? `No thread matches among the ${rows.length} newest.` : 'No thread matches.') : 'No threads yet. Every thread that is not archived shows here.'}{' '}
              {(q || filtered) && (
                <button type="button" className="op-link" onClick={() => { setFind(''); setShow('all'); setOnlyKids(false); setOnHosts([]); }}>
                  Show all
                </button>
              )}
            </p>
          )}
          <ScrollRegion label="Thread list, scrolls">
          <ul className="op-stack op-queue-list" style={{ gap: 6 }} aria-label="Threads, live">
            {(drawAll ? groups : groups.slice(0, 40)).map((g) => {
              const kids = g.rows.length - 1;
              const open = searching || !collapsed.includes(g.root.id);
              const rootName = shortTitle(g.root.title) ?? 'Untitled thread';
              return (
                <li key={g.root.id} className={kids ? 'op-family' : undefined}>
                  {kids > 0 && (
                    <button
                      type="button"
                      className="op-family-toggle"
                      aria-expanded={open}
                      data-family={g.root.id}
                      aria-controls={open ? `op-family-${g.root.id}` : undefined}
                      disabled={searching}
                      title={searching ? 'Clear the search to fold or unfold families' : rootName}
                      onClick={() => setCollapsed((c) => (c.includes(g.root.id) ? c.filter((x) => x !== g.root.id) : [...c, g.root.id]))}
                    >
                      <span aria-hidden="true">{open ? '▾' : '▸'}</span>
                      {/* One line: the name takes what is left and is cut with an ellipsis; the state and the counts keep their room. */}
                      <span className="op-family-name">Family: {rootName}</span>
                      <span className="op-family-state">
                        <Pill tone={STATE_WORDS[g.state].tone}>{STATE_WORDS[g.state].text}</Pill>
                      </span>
                      <span className="op-muted op-small op-family-counts">
                        <span className="op-family-full">
                          {kids} {kids === 1 ? 'subagent' : 'subagents'}
                          {g.waiting ? `, ${g.waiting} waiting` : ''}{g.rootWaiting ? ', top thread waiting' : ''}
                        </span>
                        {/* On a phone the same counts, shorter, so the line still shows them. */}
                        <span className="op-family-short">{kids}{g.waiting || g.rootWaiting ? ` · ${g.waiting + (g.rootWaiting ? 1 : 0)} waiting` : ''}</span>
                      </span>
                    </button>
                  )}
                  {/* A folded family is its header and counts only: no rows, no blank space, nothing to Tab into. */}
                  {(open || kids === 0) && (
                  <ul id={`op-family-${g.root.id}`} className="op-stack" style={{ gap: 4 }}>
                    {g.rows.map(({ row: t, depth }) => {
              const l = live.data?.[t.id];
              const doing = liveLine(l, now);
              const name = shortTitle(t.title) ?? 'Untitled thread';
              const word = stateWord(t);
              const where = whereWords(t);
              const plain = [presetName(t.preset), t.priority === null ? null : `${PRIORITY_NAMES[t.priority as Priority]} priority`, where].filter(Boolean).join(' · ');
              return (
                <li key={t.id} className="op-thread-row" style={{ marginInlineStart: Math.min(depth, 3) * 12 }} aria-current={t.id === current ? 'true' : undefined}>
                  <button type="button" className="op-thread-btn" data-thread-row={t.id} onClick={() => choose(t.id)}>
                    <span className="op-grow" style={{ minWidth: 0 }}>
                      {/* The title gets the row's full width and up to three lines; its state goes under it. */}
                      <span className="op-h3 op-clamp3" title={t.title ?? undefined}>
                        {name}{t.parentThreadId && <span className="op-muted op-small"> · Subagent<span className="op-sr-only">{titles.get(t.parentThreadId) ? ' of ' + titles.get(t.parentThreadId) : ', parent outside this list'}</span></span>}
                      </span>
                      <span className="op-row-state">
                        {t.priority === 0 && <Pill tone="warn">Urgent</Pill>}
                        <Pill tone={word.tone}>{word.text}</Pill>
                      </span>
                      {/* A hold never hides a step that is still running: both show. */}
                      {doing && (l?.active || (word.text !== 'Idle' && t.governed !== 'waiting')) && (
                        <span className="op-live op-ellipsis">
                          {l?.active && <span className="op-live-dot" aria-hidden="true" />}
                          {doing}
                        </span>
                      )}
                      {(!doing || t.governed === 'waiting' || (!l?.active && word.text === 'Idle')) && (
                        <span className="op-muted op-ellipsis" style={{ display: 'block' }}>
                          {heldLine(t, now) ?? (plain || 'No preset or priority yet')}
                        </span>
                      )}
                      {l?.step && word.text !== 'Idle' && (
                        <span className="op-muted op-ellipsis" style={{ display: 'block' }}>
                          Step {l.step.n} of {l.step.of}: {l.step.text}
                        </span>
                      )}
                    </span>
                  </button>
                  <button type="button" className="op-btn op-btn-sm" aria-label={`Open ${name}`} title="Open this thread in Cloudroom" onClick={() => nav.toThread(t.id)}>
                    Open
                  </button>
                </li>
              );
            })}
                  </ul>
                  )}
                </li>
              );
            })}
          </ul>
          </ScrollRegion>
        </Card>
        <div className="op-stack-lg op-split-detail">
          {pick && (
            <div className="op-board">
              <FocusPanel key={pick.id} row={pick} parent={pick.parentThreadId ? (titles.get(pick.parentThreadId) ?? null) : null} machine={machineOf(pick.hostId ?? null)} live={live.data?.[pick.id]} now={now} focusOnMount={focusPick.current} onOpen={() => nav.toThread(pick.id)} onBack={backToList} />
              <ThreadMachine key={`m-${pick.id}`} hostId={pick.hostId ?? null} go={go} />
            </div>
          )}
          {current ? (
            <WhyPanel key={current} threadId={current} listed={pick} descendants={descendants(current)} presets={presets.data ?? []} titles={new Map(rows.map((t) => [t.id, t.title]))} go={go} onOpen={() => nav.toThread(current)} onRemoved={message => { setNotice(message); setPicked(null); all.reload(); go('threads'); }} />
          ) : (
            <Card>
              <p className="op-empty">Pick a thread to see what it is doing and change its preset or priority.</p>
            </Card>
          )}
        </div>
      </div>
    </main>
  );
}

/** Its activity as two tabs: Live (its newest items from Cloudroom) and Recorded (what Optimus logged for it). */
function ActivityTabs({ threadId }: { threadId: string }) {
  const [tab, setTab] = useState<'live' | 'recorded'>('live');
  const tabs = [
    { id: 'live' as const, label: 'Live' },
    { id: 'recorded' as const, label: 'Recorded' },
  ];
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const move = (to: 'live' | 'recorded') => {
    setTab(to);
    refs.current[to]?.focus();
  };
  return (
    <section className="op-stack" aria-labelledby="op-activity-h">
      <h3 id="op-activity-h" className="op-h3">
        Activity
      </h3>
      <div className="op-tabs" role="tablist" aria-label="Activity">
        {tabs.map((t, i) => (
          <button
            key={t.id}
            ref={(el) => {
              refs.current[t.id] = el;
            }}
            type="button"
            role="tab"
            id={`op-tab-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={`op-tabpanel-${t.id}`}
            tabIndex={tab === t.id ? 0 : -1}
            className="op-tab"
            onClick={() => setTab(t.id)}
            onKeyDown={(ev) => {
              if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
                ev.preventDefault();
                move(tabs[(i + (ev.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length]!.id);
              } else if (ev.key === 'Home' || ev.key === 'End') {
                ev.preventDefault();
                move(ev.key === 'Home' ? 'live' : 'recorded');
              }
            }}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="op-tabpanel-live" aria-labelledby="op-tab-live" hidden={tab !== 'live'}>
        {tab === 'live' && <LiveFeed threadId={threadId} />}
      </div>
      <div role="tabpanel" id="op-tabpanel-recorded" aria-labelledby="op-tab-recorded" hidden={tab !== 'recorded'}>
        {tab === 'recorded' && <RecordedFeed threadId={threadId} />}
      </div>
    </section>
  );
}

/** What Optimus recorded for this thread, newest first: its starts, waits, moves and changes. */
function RecordedFeed({ threadId }: { threadId: string }) {
  const rpc = useGov();
  const log = useLive(async () => (await rpc.call('logs.query', { threadId, limit: 12 })) as { events: { id: number; kind: string; at: number; detail: string | null }[] }, [rpc, threadId], 15_000, `thread.log:${threadId}`);
  if (!log.data) return log.error ? <ErrorNote error={`Couldn't read its record: ${log.error}`} /> : <Loading lines={2} />;
  if (!log.data.events.length) return <p className="op-muted">Nothing recorded yet. Optimus records each start, wait and change here.</p>;
  return (
    <ol className="op-feed" aria-label="What Optimus recorded" tabIndex={0}>
      {log.data.events.map((e) => (
        <li key={e.id} className="op-feed-row">
          <span className="op-feed-dot" aria-hidden="true" />
          <span className="op-grow">
            <span className="op-strong">{eventWords(e.kind)}</span>
            {e.detail ? ` · ${e.detail}` : ''}
          </span>
          <span className="op-muted op-small">{at(e.at)}</span>
        </li>
      ))}
    </ol>
  );
}

interface MachineFitRow {
  id: string;
  name: string;
  online: boolean;
  state: 'current' | 'can' | 'cannot' | 'unknown';
  why: string | null;
}

/** Each machine for this thread, read only: its own, where it could start, where it can't and why. */
function WhereItRuns({ threadId, hostId, provider, model }: { threadId: string; hostId: string | null; provider: string | null; model: string | null }) {
  const rpc = useGov();
  const fits = useLive(async () => (await rpc.call('threads.machines', { threadId, hostId, provider, model })) as { lane: { provider: string; model: string | null } | null; mode: string | null; machines: MachineFitRow[] }, [rpc, threadId, hostId, provider, model], 60_000, `thread.machines:${threadId}:${hostId}:${provider}:${model}`);
  const words = { current: 'Its machine', can: 'Can start here', cannot: "Can't start here", unknown: "Can't check" } as const;
  const tone = { current: undefined, can: 'ok', cannot: 'warn', unknown: undefined } as const;
  return (
    <section className="op-stack op-rule-top" style={{ paddingTop: 16 }} aria-labelledby="op-where-h">
      <h3 id="op-where-h" className="op-h3">
        Where it runs
      </h3>
      <p className="op-small op-muted">Read only. Optimus never moves a thread to another machine; that is done in Cloudroom.</p>
      {!fits.data ? (
        fits.error ? <ErrorNote error={`Couldn't read the machines: ${fits.error}`} /> : <Loading lines={2} />
      ) : !fits.data.machines.length ? (
        <p className="op-muted">{fits.data.lane ? 'Cloudroom lists no machines.' : "Its model isn't known yet, so its machines can't be checked."}</p>
      ) : (
        <ul className="op-stack op-fit-list" aria-label="Machines for this thread">
          {fits.data.machines.map((m) => (
            <li key={m.id} className="op-fit-row">
              <span className="op-grow">
                <span className="op-strong">{m.name}</span>
                {!m.online && <span className="op-muted"> (offline)</span>}
                {m.why && <span className="op-small op-muted" style={{ display: 'block' }}>{m.why}</span>}
              </span>
              <Pill tone={tone[m.state]}>{words[m.state]}</Pill>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The newest items of one thread, read every few seconds while its page is open. */
function LiveFeed({ threadId }: { threadId: string }) {
  const live = useThreadLive([threadId]);
  const l = live.data?.[threadId] ?? null;
  const now = Date.now();
  return (
    <section className="op-live-card" aria-labelledby="op-feed-h">
      <h3 id="op-feed-h" className="op-h3">
        Live activity
      </h3>
      {live.error && <ErrorNote error={`Couldn't read its activity: ${live.error}`} />}
      {l?.step && (
        <div className="op-small">
          Step {l.step.n} of {l.step.of}: {l.step.text}
        </div>
      )}
      {!l?.feed?.length ? (
        <p className="op-muted">{live.data ? 'Nothing yet. Its work shows here as it happens.' : 'Reading…'}</p>
      ) : (
        <ol className="op-feed" aria-label="Its newest activity" aria-live="polite" tabIndex={0}>
          {l.feed.map((f) => (
            <li key={f.id} className="op-feed-row">
              <FeedMark outcome={f.outcome} />
              <span className="op-grow">{f.text}</span>
              {f.at && <span className="op-muted op-small">{f.active ? forWords(now - f.at) : `${forWords(now - f.at)} ago`}</span>}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function WhyPanel({ threadId, listed, descendants, presets, titles, go, onOpen, onRemoved }: { threadId: string; listed: ListedRow | null; descendants: number; presets: Preset[]; titles: Map<string, string | null>; go: Go; onOpen: () => void; onRemoved: (message: string) => void }) {
  const ask = useAsk();
  const rpc = useGov();
  const ex = useLive(async () => (await rpc.call('threads.explain', { threadId })) as Explanation, [rpc, threadId], 10_000, `thread.explain:${threadId}`);
  // Each preset checked against this thread's own machine; reading it changes nothing.
  const fit = useLive(async () => (await rpc.call('presets.forThread', { threadId })) as { hostId: string | null; scoped: boolean; presets: { id: string; usable: number; unknown: number; total: number }[] }, [rpc, threadId], 0, `thread.presets:${threadId}`);
  const machines = useMachines();
  const machineName = fit.data?.hostId && machines.data ? machineNameOf(fit.data.hostId, machines.data.machines) : "this thread's machine";
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const e = ex.data;
  if (!e) return <Card>{ex.error ? <ErrorNote error={ex.error} /> : <Loading lines={6} />}</Card>;

  const apply = async (key: string, title: string, ops: ChangeOp[], doneText: string) => {
    setBusy(key);
    setError(null);
    setDone(null);
    try {
      const r = (await rpc.call('changes.apply', { title, ops })) as { ok: boolean; error: string | null; change: ChangeRecord | null };
      if (!r.ok) setError(r.error);
      else setDone(doneText);
      ex.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };
  const title = e.title ?? listed?.title ?? null;
  const name = shortTitle(title) ?? 'This thread';
  const shortened = !!title && name !== title.trim();
  const preset = e.preset;
  const okAlts = e.alternatives.filter((a) => a.ok).slice(0, 2);
  const waiting = e.state === 'waiting';
  // Only a capacity wait starts by itself. Switching, Held, Retrying and Stuck make no such promise, and Urgent does not help them.
  const capacityWait = waiting && (e.waiting?.kind ?? 'capacity') === 'capacity';
  const held = e.policies.filter((p) => !p.admits);
  const sendAt = e.waiting?.sendAt ?? held.map((p) => p.retryAt).filter((x): x is number => x !== null).sort((a, b) => a - b)[0] ?? null;

  const steps: { ok: boolean | null; title: string; body: string }[] = [];
  if (e.lane)
    steps.push({
      ok: null,
      title: `Model: ${laneLabel(e.lane)}${e.pinned ? ', your pick' : preset ? `, from ${preset.name}` : ''}`,
      body: e.pinned
        ? 'A model someone picked by hand is never swapped for another.'
        : e.home
          ? `Moved here from ${laneLabel(e.home)}. It goes back when that has room.`
          : preset
            ? 'Optimus runs it on the first model in its preset that has room, and never below the preset.'
            : 'It runs on the model it was given. Give it a preset to let Optimus pick.',
    });
  steps.push({
    ok: null,
    title: `Priority: ${e.priority === null ? 'not set yet' : PRIORITY_NAMES[e.priority]}`,
    body: e.priorityReason ? `Set by hand: ${e.priorityReason}` : e.priority === null ? 'It gets one on its first start.' : `${PRIORITY_HELP[e.priority]}${e.prioritySource ? ` (${e.prioritySource})` : ''}`,
  });
  for (const p of e.policies)
    steps.push({
      ok: p.admits,
      title: `${p.name}: ${p.admits ? 'has room' : 'holding'}`,
      body: p.admits ? `Counts against ${p.kind === 'account' ? 'the account' : p.kind === 'local' ? 'your machine' : p.kind === 'unverified' ? 'an unknown account' : 'its token budget'}; it would let this start now.` : `${p.reason ?? 'No room now.'}${p.retryAt ? ` May clear ${inTime(p.retryAt)} (${at(p.retryAt)}).` : ''}`,
    });

  return (
    <Card className="op-stack-lg" label="op-why-h">
      <div className="op-stack">
        <h2 id="op-why-h" className="op-h2">
          {listed ? 'Details' : name}
        </h2>
        {!listed && (
          <>
            <p className="op-muted">This thread isn't in the list: it may be archived, hidden, or past the list's first page.</p>
            <div className="op-inline">
              <button type="button" className="op-btn" onClick={() => ask(`What should I do about ${name}?`, { draft: true })}>
                Ask about this thread
              </button>
              <button type="button" className="op-btn op-btn-primary" onClick={onOpen}>
                Open thread
              </button>
            </div>
          </>
        )}
        <p className="op-lead">{e.summary}</p>
        <p className="op-muted">
          {[preset ? preset.name : null, e.priority === null ? null : `${PRIORITY_NAMES[e.priority]} priority`, e.waiting ? `waiting since ${at(e.waiting.since)}` : null].filter(Boolean).join(' · ')}
        </p>
        {shortened && (
          <details className="op-small">
            <summary>What it was asked</summary>
            <p style={{ whiteSpace: 'pre-wrap', marginTop: 6 }}>{title}</p>
          </details>
        )}
      </div>
      <details className="op-why-steps" open={waiting}>
        <summary className="op-h3">How Optimus decided</summary>
        <ol className="op-steps">
          {steps.map((s, i) => (
            <li key={i} className="op-step">
              <span className={`op-step-n${s.ok === true ? ' op-ok' : s.ok === false ? ' op-held' : ''}`} aria-hidden="true">
                {i + 1}
              </span>
              <div>
                <div className="op-h3" data-redact>{s.title}</div>
                <div className="op-small">{s.body}</div>
              </div>
            </li>
          ))}
        </ol>
      </details>

      <ErrorNote error={error} />
      {done && (
        <div className="op-note" role="status">
          {done}
        </div>
      )}

      {/* Wide screens: what it is doing beside what you can do about it. */}
      <div className="op-detail-cols" data-testid="thread-detail-columns">
      <div className="op-detail-col">
        <ActivityTabs threadId={threadId} />
      </div>
      <section className="op-stack-lg op-detail-col" aria-labelledby="op-actions-h">
      <h3 id="op-actions-h" className="op-h3">
        Actions
      </h3>
      {waiting && (
        <div className="op-stack">
          <h3 className="op-h3">What you can do</h3>
          <div className="op-options">
            {capacityWait ? (
              <div className="op-option">
                <div className="op-h3">Wait</div>
                <div className="op-small">{sendAt ? `It should start ${at(sendAt)}, once there's room. Nothing else changes.` : "It starts as soon as there's room. Nothing else changes."}</div>
                <button type="button" className="op-btn" onClick={() => setDone('It keeps waiting.')}>
                  Keep waiting
                </button>
              </div>
            ) : (
              <div className="op-option">
                <div className="op-h3">It needs you</div>
                <div className="op-small">Waiting will not start it. A queued message keeps the model it was queued with and Cloudroom cannot change it. Remove the message in Cloudroom and send it again. Do that before picking a model here: a pick pins the thread, and the old message would still not follow it.</div>
              </div>
            )}
            {okAlts.map((a) => (
              <div className="op-option" key={`${a.lane.provider}:${a.lane.model}`}>
                <div className="op-h3">Use {laneLabel(a.lane)}</div>
                <div className="op-small">
                  {a.why || 'It has room now.'} It stays there until you give it a preset or another model.
                </div>
                <button
                  type="button"
                  className="op-btn"
                  disabled={!!busy}
                  onClick={() =>
                    void apply('move', `${name}: moved to ${laneLabel(a.lane)} by hand`, [{ kind: 'threadMove', threadId, provider: a.lane.provider, model: a.lane.model }], `Moved to ${laneLabel(a.lane)}. It starts there when Cloudroom sends its next message, and stays there. This shows in History.`)
                  }
                >
                  {busy === 'move' ? 'Moving…' : `Start on ${laneLabel(a.lane).split(' (')[0]}`}
                </button>
              </div>
            ))}
            {capacityWait && e.priority !== 0 && (
              <div className="op-option">
                <div className="op-h3">Start now as Urgent</div>
                <div className="op-small">Uses the reserve kept for urgent work. Other threads on the same account may wait longer.</div>
                <button
                  type="button"
                  className="op-btn"
                  disabled={!!busy}
                  onClick={() => void apply('urgent', `${name}: priority Urgent`, [{ kind: 'threadPriority', threadId, priority: 0, reason: 'Started now from the page' }], 'It is Urgent now and starts first. Undo it from History when it is done.')}
                >
                  {busy === 'urgent' ? 'Starting…' : 'Start now'}
                </button>
              </div>
            )}
          </div>
          <p className="op-muted">Each choice applies to this thread only and shows in History.</p>
        </div>
      )}

      <section className="op-stack op-rule-top" style={{ paddingTop: 16 }} aria-labelledby="op-standing-h">
        <div className="op-inline">
          <h3 id="op-standing-h" className="op-h3">
            Standing settings
          </h3>
          <Pill>stay until you change them</Pill>
        </div>
        <p className="op-small op-muted">Priority is who goes first when there isn't room for all. The preset is how smart: which models it may use. Both apply at its next start; nothing here moves it now.</p>
        {preset?.lanes.filter(l => !l.usable).map(l => <p className="op-muted" key={JSON.stringify(l.lane)}>{laneLabel(l.lane)} · {l.why}</p>)}
        <div className="op-inline" style={{ alignItems: 'flex-end', gap: 16 }}>
          <label className="op-field">
            <span className="op-muted">Preset</span>
            <select
              className="op-select"
              value={preset?.id ?? ''}
              disabled={!!busy}
              onChange={(ev) => {
                const v = ev.target.value || null;
                const pname = v ? (presets.find((p) => p.id === v)?.name ?? v) : 'none';
                void apply('preset', `${name}: preset ${pname}`, [{ kind: 'threadPreset', threadId, preset: v }], v ? `Preset is ${pname} now. Optimus picks its model from it on the next start.` : 'No preset now. It keeps the model it has.');
              }}
            >
              <option value="">No preset (keep its model)</option>
              {presets.map((p) => {
                const f = fit.data?.scoped ? fit.data.presets.find((x) => x.id === p.id) : undefined;
                return (
                  <option key={p.id} value={p.id}>
                    {!f
                      ? p.name
                      : f.unknown === f.total
                        ? `${p.name} (couldn't check ${machineName})`
                        : `${p.name} (${f.usable} of ${f.total} ${f.total === 1 ? 'model' : 'models'} on ${machineName}${f.unknown ? `, ${f.unknown} not checked` : ''})`}
                  </option>
                );
              })}
            </select>
          </label>
          <div className="op-field" role="radiogroup" aria-labelledby={`op-prio-${threadId}`}>
            <span className="op-muted" id={`op-prio-${threadId}`}>
              Priority
            </span>
            <div className="op-radios">
              {([0, 1, 2, 3] as Priority[]).map((p) => (
                <label key={p} className="op-radio">
                  <input
                    type="radio"
                    name={`op-prio-${threadId}`}
                    value={p}
                    checked={e.priority === p}
                    disabled={!!busy}
                    onChange={() => void apply('prio', `${name}: priority ${PRIORITY_NAMES[p]}`, [{ kind: 'threadPriority', threadId, priority: p, reason: 'Set from the page' }], `Priority is ${PRIORITY_NAMES[p]} now.`)}
                  />
                  {PRIORITY_NAMES[p]}
                </label>
              ))}
            </div>
          </div>
          <button type="button" className="op-link" onClick={() => go(`logs?thread=${encodeURIComponent(threadId)}`)}>
            This thread's log
          </button>
        </div>
      </section>
      <WhereItRuns threadId={threadId} hostId={listed?.hostId ?? null} provider={listed?.provider ?? null} model={listed?.model ?? null} />
      <section className="op-stack op-rule-top" style={{ paddingTop: 16 }} aria-labelledby="op-model-h">
        <h3 id="op-model-h" className="op-h3">
          Model
        </h3>
        <p className="op-small">
          {e.lane ? laneLabel(e.lane) : listed?.model ? laneLabel({ provider: listed.provider ?? '', model: listed.model }) : 'Not known yet'}
          {listed?.permissionMode ? ` · ${listed.permissionMode} permission` : ''}
        </p>
        <p className="op-small op-muted">Pick any model on its machine that can take it now. Nothing changes until you choose.</p>
        <ChooseModel threadId={threadId} onDone={setDone} />
      </section>
      <section className="op-stack op-rule-top" style={{ paddingTop: 16 }} aria-labelledby="op-clean-h">
        <h3 id="op-clean-h" className="op-h3">
          Clean up
        </h3>
        <ThreadActions threadId={threadId} name={name} titles={titles} onRemoved={onRemoved} />
        <p className="op-small op-muted">{descendants ? `Applies to this thread and its ${descendants} ${descendants === 1 ? 'subagent' : 'subagents'}. The dialog lists them before anything happens.` : 'Applies to this thread only.'}</p>
      </section>
      </section>
      </div>
    </Card>
  );
}

/** The selected thread, why it is where it is, and the next step, with Ask and Open beside it. */
function FocusPanel({ row, parent, machine, live, now, focusOnMount, onOpen, onBack }: { row: ListedRow; parent: string | null; machine: string; live: ThreadLive | null | undefined; now: number; focusOnMount: boolean; onOpen: () => void; onBack: () => void }) {
  const ask = useAsk();
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusOnMount) title.current?.focus();
    // Only when this panel first shows a newly picked thread.
  }, []);
  const name = shortTitle(row.title) ?? 'Untitled thread';
  const word = stateWord(row);
  const waiting = row.governed === 'waiting';
  // Held and still running a step: say both, the live step first.
  const held = heldLine(row, now);
  const doing = live?.active || !held ? liveLine(live, now) : null;
  const reason = [doing, held].filter(Boolean).join(' · ') || (word.text === 'Idle' ? 'No turn is running or waiting.' : null);
  return (
    <section className="op-focus" aria-labelledby="op-focus-h">
      <div className="op-between">
        <span className="op-focus-eyebrow">{waiting ? 'Needs attention' : 'Selected thread'}</span>
        <Pill tone={word.tone}>{word.text}</Pill>
      </div>
      <h2 id="op-focus-h" ref={title} tabIndex={-1} className="op-focus-title" title={row.title ?? undefined} data-redact>
        {name}
      </h2>
      <p className="op-focus-by">
        <span data-redact>{row.parentThreadId ? `Subagent of ${shortTitle(parent) ?? 'a thread outside this list'}` : 'Top-level thread'}</span> · {machine}
        {row.updatedAt ? ` · active ${now - row.updatedAt < 60_000 ? 'just now' : `${forWords(now - row.updatedAt)} ago`}` : ''}
      </p>
      {reason && <p className="op-focus-reason">{reason}</p>}
      {waiting && !row.stuck && !row.retry && !row.unverified && !row.moving && <p className="op-focus-reason">It starts by itself when there is room. What you can do is under Details.</p>}
      {waiting && (row.stuck || row.retry || row.unverified || row.moving) && <p className="op-focus-reason">It will not necessarily start by itself. What you can do is under Details.</p>}
      <div className="op-inline">
        <button type="button" className="op-btn op-focus-ask" onClick={() => ask(`What should I do about ${name}?`, { draft: true })}>
          Ask about this thread
        </button>
        <button type="button" className="op-btn op-btn-primary" onClick={onOpen}>
          Open thread
        </button>
        <button type="button" className="op-link op-back" onClick={onBack}>
          ← Back to the list
        </button>
      </div>
    </section>
  );
}

/**
 * The selected thread's machine in one or two lines: online or not, how many harnesses list
 * models there, and which couldn't be read. Its full catalog is on the Machines page.
 */
function ThreadMachine({ hostId, go }: { hostId: string | null; go: Go }) {
  const read = useMachines();
  if (!read.data) return read.error ? <ErrorNote error={`Couldn't read the machines: ${read.error}`} /> : <Card><Loading lines={1} /></Card>;
  const m = hostId ? read.data.machines.find((x) => x.id === hostId) : undefined;
  const listed = m ? m.providers.filter((p) => !p.error && p.models.length) : [];
  const failed = m ? m.providers.filter((p) => p.error) : [];
  return (
    <Card className="op-stack" label="op-thread-machine-h">
      <div data-testid="thread-machine-status" className="op-between">
        <div>
          <h2 id="op-thread-machine-h" className="op-h3">
            {m ? `Machine: ${machineNameOf(m.id, read.data.machines)}` : 'Machine'}
          </h2>
          <p className="op-small op-muted">
            {!m
              ? 'It runs on an unknown machine.'
              : !m.online
                ? `Offline${m.reason ? `: ${m.reason}` : ''}`
                : `Online · ${listed.length} ${listed.length === 1 ? 'harness lists' : 'harnesses list'} models${failed.length ? ` · couldn't read ${failed.map((p) => p.name).join(', ')}` : ''}`}
          </p>
        </div>
        <button type="button" className="op-btn op-btn-sm" onClick={() => go('machines')}>
          See its models
        </button>
      </div>
    </Card>
  );
}
