// The live server's own checks on the calls Optimus makes, so the fake host refuses what the real one refuses. From the server's
// server-contract (threads.ts, provider-event.ts), Dec 2026. The SDK types allow more than the server takes.
const SORTS = ['updated', 'created'];
const EVENT_TYPES = [
  'client/turn/rejected', 'client/turn/requested', 'item/agentMessage/delta', 'item/backgroundTask/completed',
  'item/backgroundTask/progress', 'item/commandExecution/outputDelta', 'item/completed', 'item/delegation/completed',
  'item/delegation/progress', 'item/fileChange/outputDelta', 'item/mcpToolCall/progress', 'item/plan/delta',
  'item/reasoning/summaryTextDelta', 'item/reasoning/textDelta', 'item/started', 'item/toolCall/progress', 'provider/error', 'system/error',
  'system/provider-turn-watchdog', 'system/thread/interrupted', 'thread/compacted', 'thread/contextWindowUsage/updated',
  'thread/goal/cleared', 'thread/goal/updated', 'thread/started', 'thread/tokenUsage/updated', 'turn/completed', 'turn/diff/updated',
  'turn/input/accepted', 'turn/plan/updated', 'turn/started',
];

export function refuseAsRealServer(path: string, args: unknown): void {
  const a = (args ?? {}) as { sort?: string; beforeId?: string; types?: string[] };
  if (path === 'threads.list') {
    if (a.sort !== undefined && !SORTS.includes(a.sort)) throw new Error('HTTP 400: Invalid option: expected one of "updated"|"created"');
    if (a.beforeId !== undefined) throw new Error('HTTP 400: the server has no beforeId');
  }
  if (path === 'threads.events.list' && a.types?.some((t) => !EVENT_TYPES.includes(t))) throw new Error('HTTP 400: Invalid thread event types');
}
