/**
 * Stalled turns: a running turn that makes no progress.
 *
 * Pure helpers; `GovernorCore` runs the check from its control loop. A turn counts as stalled when
 * the thread has written no progress event (an item, output, token use, a turn event) for
 * `stall_after_ms`, or when Cloudroom's own idle watchdog (`system/provider-turn-watchdog`) fired
 * on it and nothing has happened since. The governor then stops the turn and queues it again
 * through Cloudroom's `message.dispatch` checkpoint, like any other start.
 */

/** Cloudroom's own idle watchdog, as it last fired on a thread. */
export interface Watchdog {
  firedAt: number;
  /** Sequence of the last activity event the watchdog had seen when it fired. */
  lastActivitySeq: number;
  /** How long the turn had been quiet when it fired. */
  thresholdMs: number;
}

/**
 * The thread's newest item that started and has not completed: a tool call, command or other
 * step still running in the foreground. Such a step can be quiet for a long time (a build, a long
 * test run) without being stuck.
 */
export interface OpenItem {
  id: string;
  /** The item's kind (`commandExecution`, `toolCall`, ...), or null when it carries none. */
  kind: string | null;
  /** When it started (ms), or null. */
  startedAt: number | null;
}

/** What a running turn has done lately, as read from the thread's events. */
export interface TurnActivity {
  /** Sequence of the thread's newest progress event, or null when it has none. */
  progressSeq: number | null;
  /** When that event was written (ms), or null. */
  progressAt: number | null;
  /** The newest time Cloudroom's idle watchdog fired on the thread, or null. */
  watchdog: Watchdog | null;
  /** The newest item that started and hasn't completed, or null (absent: none). */
  openItem?: OpenItem | null;
  /** When the thread last wrote any output (an item: reasoning, text, a tool call), or null if never; absent when it wasn't read. */
  itemAt?: number | null;
}

/** What the governor remembers about one running turn between checks (in memory). */
export interface StallWatch {
  /** The turn: when its lease was taken. A new lease is a new turn. */
  turn: number;
  /** Latest time progress is known to have happened. */
  lastProgressAt: number;
  /** Newest progress sequence seen at the last check. */
  seq: number | null;
  /** Whether the thread's events have been read for this turn yet. */
  probed: boolean;
  /** When they were last read (the turn's start before the first read). */
  probedAt: number;
}

/** A turn with no output at all is stalled this soon: a free model out of quota answers nothing and says nothing (Dec 26). */
export const SILENT_STALL_MS = 4 * 60_000;

/** Whether the turn has written no output since it started (false when that wasn't read). */
export function isSilent(w: StallWatch, a: TurnActivity): boolean {
  return a.itemAt !== undefined && !a.openItem && (a.itemAt === null || a.itemAt < w.turn);
}

/** A running turn's events are read at most this often. */
export const STALL_PROBE_MS = 60_000;

/** Restarts of one thread are counted over this long for `stall_max_restarts`. */
export const STALL_RESTART_WINDOW_MS = 86_400_000;

/**
 * How recent a stall restart must be for a `provider-turn-idle` failure on the same thread to
 * count as the same stall (Cloudroom's own idle stop racing the governor's), and how long the
 * idle of a turn the governor stopped is waited for. Also: a stall left `pending` this long was
 * cut short (the plugin stopped mid-way) and is handled again like a stop that failed.
 */
export const STALL_RECENT_MS = 5 * 60_000;

export function newWatch(turn: number): StallWatch {
  return { turn, lastProgressAt: turn, seq: null, probed: false, probedAt: turn };
}

/**
 * Fold a reading of the thread's events into the watch. The first reading trusts the newest
 * progress event's time (never later than now); after that, a new sequence number means progress
 * happened since the previous reading, whatever the event's own clock says.
 */
export function observe(w: StallWatch, a: TurnActivity, now: number): StallWatch {
  let last = w.lastProgressAt;
  if (a.progressSeq !== null) {
    const at = a.progressAt !== null ? Math.min(now, a.progressAt) : null;
    if (!w.probed) {
      if (at !== null) last = Math.max(last, at);
    } else if (a.progressSeq !== w.seq) {
      last = Math.max(last, w.probedAt, at ?? w.probedAt);
    }
  }
  return { ...w, lastProgressAt: last, seq: a.progressSeq, probed: true, probedAt: now };
}

/**
 * Why the watched turn is stalled now, in plain words, or null when it isn't. While a step (a
 * tool call, a command) is still open, the turn is waiting on it: only `openItemMs` of quiet
 * counts as a stall then, and Cloudroom's watchdog alone does not.
 */
export function stallReason(w: StallWatch, a: TurnActivity, now: number, afterMs: number, openItemMs = afterMs): string | null {
  const quiet = now - w.lastProgressAt;
  const open = a.openItem ?? null;
  if (open) {
    return quiet >= Math.max(afterMs, openItemMs) ? `no progress for ${duration(quiet)} while ${itemWords(open.kind)} ran` : null;
  }
  if (isSilent(w, a) && quiet >= Math.min(afterMs, SILENT_STALL_MS)) return `no output at all for ${duration(quiet)}`;
  if (quiet >= afterMs) return `no progress for ${duration(quiet)}`;
  const wd = a.watchdog;
  // The watchdog fired during this turn, after the newest progress the governor knows of, and no
  // progress came after what it had seen.
  if (wd && wd.firedAt >= w.turn && wd.firedAt >= w.lastProgressAt && (a.progressSeq === null || a.progressSeq <= wd.lastActivitySeq)) {
    return `Cloudroom's watchdog saw no activity for ${duration(Math.max(wd.thresholdMs, now - w.lastProgressAt))}`;
  }
  return null;
}

/** An open item's kind in plain words. */
function itemWords(kind: string | null): string {
  switch (kind) {
    case 'commandExecution':
      return 'a command';
    case 'toolCall':
    case 'mcpToolCall':
      return 'a tool call';
    case 'fileChange':
      return 'a file change';
    case 'delegation':
      return 'a delegation';
    case 'webSearch':
    case 'search':
      return 'a search';
    case 'webFetch':
      return 'a fetch';
    default:
      return kind ? `a step (${kind})` : 'a step';
  }
}

/** The reason a restart is queued with (shown on its queued card), restating the goal. */
export function restartReason(n: number, max: number, why: string, goal: string | null): string {
  return `restart ${n} of ${max} after ${why}${goal ? `; goal: ${clip(goal)}` : ''}`;
}

/** The message sent instead when Cloudroom won't queue the turn again (the agent reads it). */
export function resumeMessage(why: string, goal: string | null): string {
  return (
    `The usage governor stopped your last turn: ${why}. Carry on with your task from where you stopped` +
    `${goal ? ` (your goal: ${clip(goal)})` : ''}; check your last steps before redoing anything.`
  );
}

/** One line, at most `max` characters. */
export function clip(text: string, max = 200): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

export function duration(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.max(0, Math.round(ms / 1000))} s`;
}

/** The `recovery_attempts` key of one stalled turn: a turn is handled once. */
export function stallKey(threadId: string, turn: number): string {
  return `stall:${threadId}:${turn}`;
}
