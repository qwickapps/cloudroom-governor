// What a thread is doing right now, in plain words, from its newest item events: a live view of the
// thread's activity, with a way to go to the thread. Items are Cloudroom's
// thread items: commandExecution, fileChange, fileRead, search, webSearch, webFetch, toolCall,
// reasoning, agentMessage, planSteps, delegation, contextCompaction, imageView, imageGeneration.

/** One `item/started` or `item/completed` event as `threads.events.list` returns it. */
export interface ItemEvent {
  type?: string;
  seq?: number;
  createdAt?: number;
  data?: { item?: Record<string, unknown>; target?: { kind?: unknown } };
}

export interface ThreadLive {
  /** What it is doing now ("Running tests", "Editing server.ts"), or what it did last when nothing is open. */
  doing: string | null;
  /** Whether `doing` is still going on (an item that started and hasn't completed). */
  active: boolean;
  /** When that item started or finished (ms), or null. */
  at: number | null;
  /** Its plan, when it keeps one: the step it is on, out of how many. */
  step: { n: number; of: number; text: string } | null;
  /** The start of its newest reply, kept short. */
  said: string | null;
  /** Its newest items, newest first: what it did, in plain words, and whether each is still going. */
  feed: { id: string; text: string; at: number | null; active: boolean; outcome: 'running' | 'done' | 'failed' | 'stopped' }[];
}

/** How a feed line ended: still going, done, failed, or stopped (interrupted, or its turn ended on it). */
const outcomeOf = (item: { status?: unknown }, done: boolean): 'running' | 'done' | 'failed' | 'stopped' =>
  !done ? 'running' : item.status === 'failed' ? 'failed' : item.status === 'interrupted' || item.status === 'pending' ? 'stopped' : 'done';

const base = (p: unknown): string => (typeof p === 'string' ? (p.split(/[\\/]/).pop() ?? p) : '');

/** Each kind of command: what it is while it runs, and once it has finished. */
const COMMANDS: { test: (c: string) => boolean; now: string; done: string }[] = [];
const kind = (now: string, done: string, test: (c: string) => boolean) => COMMANDS.push({ now, done, test });
// git first: a commit message can say "make" or "build". A git command starts the line or follows
// a separator (; & | or a newline), maybe after sudo, env assignments and options such as -C dir.
const git = (verbs: string) => new RegExp(`(^|[;&|\\n])\\s*(sudo\\s+)?([a-z_][a-z0-9_]*=\\S*\\s+)*git(\\s+-c\\s+\\S+|\\s+-C\\s+\\S+|\\s+--?[a-z-]+(=\\S+)?)*\\s+(${verbs})\\b`, 'i');
kind('Running end-to-end tests', 'Ran end-to-end tests', (c) => /\b(playwright|cypress)\b|\be2e\b/.test(c));
kind('Running unit tests', 'Ran unit tests', (c) => /\b(vitest|jest|pytest|mocha|go test|cargo test|bun test)\b/.test(c));
kind('Running tests', 'Ran tests', (c) => /\b(npm (run )?test|pnpm (run )?test|yarn test)\b/.test(c));
kind('Checking the code', 'Checked the code', (c) => /\b(eslint|prettier|ruff|tsc|lint|typecheck|mypy)\b/.test(c));
kind('Installing packages', 'Installed packages', (c) => /\b(npm|pnpm|yarn|bun) (i|install|add|ci)\b|\bpip install\b|\bbrew install\b|\bapt(-get)? install\b/.test(c));
kind('Syncing with GitHub', 'Synced with GitHub', (c) => git('push|pull|fetch').test(c));
kind('Saving its work in git', 'Saved its work in git', (c) => git('commit|add|merge|rebase|checkout|switch').test(c));
kind('Building', 'Built the project', (c) => /\b(build|webpack|vite build|esbuild|cargo build|make)\b/.test(c));
kind('Working on GitHub', 'Worked on GitHub', (c) => /\bgh (pr|api|run|issue)\b/.test(c));
kind('Fetching from the web', 'Fetched from the web', (c) => /\b(curl|wget)\b/.test(c));
kind('Looking through files', 'Looked through files', (c) => /^\s*(ls|cat|head|tail|sed -n|rg|grep|find|wc)\b/.test(c));

/** A shell command in a few words: what kind of work, not the command line; in the past once it has finished. */
export function commandWords(command: string, done = false): string {
  const c = command.toLowerCase();
  const k = COMMANDS.find((x) => x.test(c));
  return k ? (done ? k.done : k.now) : done ? 'Ran a command' : 'Running a command';
}

/** Added and removed lines of a unified diff, headers left out. */
function diffCount(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return { added, removed };
}

/** "+30 -2" for an edit's added and removed lines: Cloudroom's counts, else counted from the edit's own diff. */
function diffWords(changes: { diff?: unknown; diffStats?: { added?: unknown; removed?: unknown } }[]): string {
  const stats = changes.map((c) => c.diffStats ?? (typeof c.diff === 'string' && c.diff ? diffCount(c.diff) : undefined)).filter((d): d is { added?: unknown; removed?: unknown } => !!d);
  if (!stats.length) return '';
  const added = stats.reduce((n, d) => n + (Number(d.added) || 0), 0);
  const removed = stats.reduce((n, d) => n + (Number(d.removed) || 0), 0);
  return ` +${added}${removed || changes.some((c) => (c.diffStats || c.diff) && (c as { kind?: unknown }).kind !== 'add') ? ` -${removed}` : ''}`;
}

/** Whether an item has finished, by its own status (Cloudroom: pending, completed, failed, interrupted). */
function finished(item: Record<string, unknown>): boolean {
  return item.status === 'completed' || item.status === 'failed' || item.status === 'interrupted';
}

/** One item in plain words: what it is doing, or (done) what it did. */
export function itemWords(item: Record<string, unknown>, done = false): string | null {
  const words = itemText(item, done);
  if (!words || !done) return words;
  if (item.status === 'failed') return `${words} (failed)`;
  if (item.status === 'interrupted') return `${words} (stopped)`;
  return words;
}

function itemText(item: Record<string, unknown>, done: boolean): string | null {
  const pick = (now: string, then: string) => (done ? then : now);
  switch (item.type) {
    case 'commandExecution':
      return commandWords(String(item.command ?? ''), done);
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? (item.changes as { path?: unknown; kind?: unknown; diff?: unknown; diffStats?: { added?: unknown; removed?: unknown } }[]) : [];
      if (!done) return changes.length === 1 ? `Editing ${base(changes[0]!.path)}` : changes.length ? `Editing ${changes.length} files` : 'Editing files';
      const verb = changes.length === 1 && changes[0]!.kind === 'add' ? 'Created' : changes.length === 1 && changes[0]!.kind === 'delete' ? 'Deleted' : 'Edited';
      const what = changes.length === 1 ? base(changes[0]!.path) : changes.length ? `${changes.length} files` : 'files';
      return `${verb} ${what}${verb === 'Deleted' ? '' : diffWords(changes)}`;
    }
    case 'fileRead':
      return item.path ? `${pick('Reading', 'Read')} ${base(item.path)}` : pick('Reading files', 'Read files');
    case 'search':
      return pick('Searching the code', 'Searched the code');
    case 'webSearch':
      return pick('Searching the web', 'Searched the web');
    case 'webFetch':
      return pick('Reading a web page', 'Read a web page');
    case 'toolCall': {
      const tool = String(item.tool ?? '').replace(/^mcp__[^_]+__/, '').replace(/[_-]+/g, ' ').trim();
      return tool ? `${pick('Using', 'Used')} ${tool}` : pick('Using a tool', 'Used a tool');
    }
    case 'reasoning':
      return pick('Thinking', 'Thought it through');
    case 'agentMessage':
      return pick('Writing a reply', 'Wrote a reply');
    case 'plan':
    case 'planSteps':
      return pick('Planning', 'Made a plan');
    case 'delegation':
      return item.label ? `${pick('Working', 'Worked')} with a helper on ${String(item.label)}` : pick('Working with a helper', 'Worked with a helper');
    case 'contextCompaction':
      return pick('Making room in its memory', 'Made room in its memory');
    case 'imageView':
      return pick('Looking at an image', 'Looked at an image');
    case 'imageGeneration':
      return pick('Making an image', 'Made an image');
    case 'backgroundTask':
      return pick('Running a background task', 'Ran a background task');
    default:
      return null;
  }
}

function shortText(text: string, max = 90): string {
  const line = text.replace(/[`*_#>]/g, '').split(/\n+/).map((l) => l.trim()).find(Boolean) ?? '';
  return line.length > max ? `${line.slice(0, max).replace(/\s+\S*$/, '')}…` : line;
}

/**
 * A thread's live state from its newest item events (any order; newest wins). An item has finished
 * once Cloudroom says so: its item/completed event, its own status, or the end of its turn
 * (turn/completed). A finished item is never said as still going.
 */
export function liveFrom(events: ItemEvent[]): ThreadLive {
  // A turn ends when it completes or is interrupted, or when a newer turn is requested (a steer
  // joins the running turn, so it doesn't end it).
  const ends = (e: ItemEvent) =>
    e?.type === 'turn/completed' || e?.type === 'system/thread/interrupted' || (e?.type === 'client/turn/requested' && (e.data as { target?: { kind?: unknown } } | undefined)?.target?.kind !== 'steer');
  const turnEnd = events.filter(ends).reduce((m, e) => Math.max(m, e.seq ?? 0), -Infinity);
  const rows = events.filter((e) => e?.data?.item && typeof e.data.item.id === 'string').sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0));
  // Each item's newest event: what it last said about itself.
  const newest = new Map<string, ItemEvent>();
  for (const e of rows) if (!newest.has(String(e.data!.item!.id))) newest.set(String(e.data!.item!.id), e);
  const isDone = (e: ItemEvent) => e.type === 'item/completed' || finished(e.data!.item!) || (e.seq ?? 0) < turnEnd;
  const items = [...newest.values()].filter((e) => e.data!.item!.type !== 'userMessage' && itemWords(e.data!.item!) !== null);
  // What it is doing: the newest item still going, else the newest one that finished.
  const open = items.find((e) => !isDone(e));
  const last = open ?? items.find((e) => isDone(e));
  const planItem = rows.find((e) => e.data!.item!.type === 'planSteps')?.data?.item;
  let step: ThreadLive['step'] = null;
  if (planItem && Array.isArray(planItem.steps) && planItem.steps.length) {
    const steps = planItem.steps as { step?: unknown; status?: unknown }[];
    const at = steps.findIndex((s) => s.status === 'active');
    const i = at >= 0 ? at : steps.findIndex((s) => s.status !== 'completed');
    if (i >= 0) step = { n: i + 1, of: steps.length, text: shortText(String(steps[i]!.step ?? ''), 70) };
  }
  const reply = rows.find((e) => e.data!.item!.type === 'agentMessage' && typeof e.data!.item!.text === 'string' && String(e.data!.item!.text).trim());
  const feed: (ThreadLive['feed'][number] & { reads?: number })[] = [];
  for (const e of items) {
    const item = e.data!.item!;
    const done = isDone(e);
    const said = item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim() ? `Said: ${shortText(item.text)}` : null;
    // Files read one after another are one line: "Read 3 files".
    const prev = feed[feed.length - 1];
    if (item.type === 'fileRead' && done && item.status !== 'failed' && prev?.reads) {
      prev.reads += 1;
      prev.text = `Read ${prev.reads} files`;
      continue;
    }
    if (feed.length >= 12) break;
    feed.push({ id: String(item.id), text: said ?? itemWords(item, done)!, at: e.createdAt ?? null, active: !done, outcome: outcomeOf(item, done), ...(item.type === 'fileRead' && done && item.status !== 'failed' ? { reads: 1 } : {}) });
  }
  return {
    feed: feed.map(({ reads: _reads, ...f }) => f),
    doing: last ? itemWords(last.data!.item!, isDone(last)) : null,
    active: !!open,
    at: last?.createdAt ?? null,
    step,
    said: reply ? shortText(String(reply.data!.item!.text)) : null,
  };
}
