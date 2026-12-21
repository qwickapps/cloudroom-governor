// What a thread is doing right now, in plain words, from its newest item events: a live view of the
// thread's activity, with a way to go to the thread. Items are Cloudroom's
// thread items: commandExecution, fileChange, fileRead, search, webSearch, webFetch, toolCall,
// reasoning, agentMessage, planSteps, delegation, contextCompaction, imageView, imageGeneration.

/** One `item/started` or `item/completed` event as `threads.events.list` returns it. */
export interface ItemEvent {
  type?: string;
  seq?: number;
  createdAt?: number;
  data?: { item?: Record<string, unknown> };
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
  feed: { id: string; text: string; at: number | null; active: boolean }[];
}

const base = (p: unknown): string => (typeof p === 'string' ? (p.split(/[\\/]/).pop() ?? p) : '');

/** A shell command in a few words: what kind of work, not the command line. */
export function commandWords(command: string): string {
  const c = command.toLowerCase();
  if (/\b(vitest|jest|pytest|mocha|playwright|go test|cargo test|npm (run )?test|pnpm (run )?test|yarn test|bun test)\b/.test(c)) return 'Running tests';
  if (/\b(eslint|prettier|ruff|tsc|lint|typecheck|mypy)\b/.test(c)) return 'Checking the code';
  if (/\b(npm|pnpm|yarn|bun) (i|install|add|ci)\b|\bpip install\b|\bbrew install\b|\bapt(-get)? install\b/.test(c)) return 'Installing packages';
  // git first: a commit message can say "make" or "build". A git command starts the line or follows
  // a separator (; & | or a newline), maybe after sudo, env assignments and options such as -C dir.
  const git = (verbs: string) => new RegExp(`(^|[;&|\\n])\\s*(sudo\\s+)?([a-z_][a-z0-9_]*=\\S*\\s+)*git(\\s+-c\\s+\\S+|\\s+-C\\s+\\S+|\\s+--?[a-z-]+(=\\S+)?)*\\s+(${verbs})\\b`, 'i');
  if (git('push|pull|fetch').test(c)) return 'Syncing with GitHub';
  if (git('commit|add|merge|rebase|checkout|switch').test(c)) return 'Saving its work in git';
  if (/\b(build|webpack|vite build|esbuild|cargo build|make)\b/.test(c)) return 'Building';
  if (/\bgh (pr|api|run|issue)\b/.test(c)) return 'Working on GitHub';
  if (/\b(curl|wget)\b/.test(c)) return 'Fetching from the web';
  if (/^\s*(ls|cat|head|tail|sed -n|rg|grep|find|wc)\b/.test(c)) return 'Looking through files';
  return 'Running a command';
}

/** One item in plain words. */
export function itemWords(item: Record<string, unknown>): string | null {
  switch (item.type) {
    case 'commandExecution':
      return commandWords(String(item.command ?? ''));
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? (item.changes as { path?: unknown }[]) : [];
      if (changes.length === 1) return `Editing ${base(changes[0]!.path)}`;
      return changes.length ? `Editing ${changes.length} files` : 'Editing files';
    }
    case 'fileRead':
      return item.path ? `Reading ${base(item.path)}` : 'Reading files';
    case 'search':
      return 'Searching the code';
    case 'webSearch':
      return 'Searching the web';
    case 'webFetch':
      return 'Reading a web page';
    case 'toolCall': {
      const tool = String(item.tool ?? '').replace(/^mcp__[^_]+__/, '').replace(/[_-]+/g, ' ').trim();
      return tool ? `Using ${tool}` : 'Using a tool';
    }
    case 'reasoning':
      return 'Thinking';
    case 'agentMessage':
      return 'Writing a reply';
    case 'plan':
    case 'planSteps':
      return 'Planning';
    case 'delegation':
      return item.label ? `Working with a helper on ${String(item.label)}` : 'Working with a helper';
    case 'contextCompaction':
      return 'Making room in its memory';
    case 'imageView':
      return 'Looking at an image';
    case 'imageGeneration':
      return 'Making an image';
    case 'backgroundTask':
      return 'Running a background task';
    default:
      return null;
  }
}

function shortText(text: string, max = 90): string {
  const line = text.replace(/[`*_#>]/g, '').split(/\n+/).map((l) => l.trim()).find(Boolean) ?? '';
  return line.length > max ? `${line.slice(0, max).replace(/\s+\S*$/, '')}…` : line;
}

/** A thread's live state from its newest item events (any order; newest wins). */
export function liveFrom(events: ItemEvent[]): ThreadLive {
  const rows = events.filter((e) => e?.data?.item && typeof e.data.item.id === 'string').sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0));
  const done = new Set(rows.filter((e) => e.type === 'item/completed').map((e) => String(e.data!.item!.id)));
  // What it is doing: the newest item that started and hasn't completed, else the newest one that finished.
  const open = rows.find((e) => e.type === 'item/started' && !done.has(String(e.data!.item!.id)) && itemWords(e.data!.item!) !== null);
  const last = open ?? rows.find((e) => e.type === 'item/completed' && e.data!.item!.type !== 'userMessage' && itemWords(e.data!.item!) !== null);
  const planItem = rows.find((e) => e.data!.item!.type === 'planSteps')?.data?.item;
  let step: ThreadLive['step'] = null;
  if (planItem && Array.isArray(planItem.steps) && planItem.steps.length) {
    const steps = planItem.steps as { step?: unknown; status?: unknown }[];
    const at = steps.findIndex((s) => s.status === 'active');
    const i = at >= 0 ? at : steps.findIndex((s) => s.status !== 'completed');
    if (i >= 0) step = { n: i + 1, of: steps.length, text: shortText(String(steps[i]!.step ?? ''), 70) };
  }
  const reply = rows.find((e) => e.data!.item!.type === 'agentMessage' && typeof e.data!.item!.text === 'string' && String(e.data!.item!.text).trim());
  const feed: ThreadLive['feed'] = [];
  const seen = new Set<string>();
  for (const e of rows) {
    const item = e.data!.item!;
    const id = String(item.id);
    if (seen.has(id) || item.type === 'userMessage') continue;
    seen.add(id);
    const said = item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim() ? `Said: ${shortText(item.text)}` : null;
    const text = said ?? itemWords(item);
    if (!text) continue;
    feed.push({ id, text, at: e.createdAt ?? null, active: e.type === 'item/started' && !done.has(id) });
    if (feed.length >= 12) break;
  }
  return {
    feed,
    doing: last ? itemWords(last.data!.item!) : null,
    active: !!open,
    at: last?.createdAt ?? null,
    step,
    said: reply ? shortText(String(reply.data!.item!.text)) : null,
  };
}
