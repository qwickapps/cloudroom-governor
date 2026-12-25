// What the feedback form may fill in about the page the person is on. Pages publish only coarse facts: which view, which filters are on (not what was
// typed into a search box), counts. Never a thread title, a message, a machine's name or anything the person wrote.
export interface FeedbackContext {
  /** The view: overview, threads, machines, ... */
  view: string;
  /** Plain-language filter facts, e.g. "State: Waiting", "Subagents only". */
  filters: string[];
  /** Coarse counts, e.g. "Threads listed: 12 (3 waiting, 2 running)". */
  notes: string[];
}

let current: FeedbackContext = { view: 'overview', filters: [], notes: [] };
const listeners = new Set<() => void>();

export function setFeedbackContext(next: Partial<FeedbackContext>): void {
  const merged = { ...current, ...next };
  if (JSON.stringify(merged) === JSON.stringify(current)) return;
  current = merged;
  for (const l of listeners) l();
}

export function getFeedbackContext(): FeedbackContext {
  return current;
}

export function onFeedbackContext(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}
