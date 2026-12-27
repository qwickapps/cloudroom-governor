// The pace line, adapted from an earlier pacing script (role-guard/pacing.py, leads/route_lead.py):
// a window may use its budget step by step (day N of a 7-day window allows N/7, hour N of a
// 5-hour window allows N/5), with a reserve held back at the end for P0 and the user.
// Slack = allowance - used. A lane with less than min slack is not eligible for P2/P3 work.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Window length from its label: "5h", "7d", "7d fable", "Weekly limit", "Current session"... Null when unknown. */
/** The longest window length a label may give; a longer one ('999999 hour limit') is unknown. */
const MAX_LABEL_LENGTH = 31 * DAY;

export function windowLengthMs(label: string): number | null {
  const l = label.toLowerCase();
  const m = /(\d+(?:\.\d+)?)\s*(h|hr|hour|hours|d|day|days|w|week|weeks)\b/.exec(l);
  if (m) {
    const n = Number(m[1]);
    const unit = m[2]!;
    const len = unit.startsWith('h') ? n * HOUR : unit.startsWith('d') ? n * DAY : n * 7 * DAY;
    return len > 0 && len <= MAX_LABEL_LENGTH ? len : null;
  }
  if (/week/.test(l)) return 7 * DAY;
  if (/five.?hour|session/.test(l)) return 5 * HOUR;
  if (/day|daily|24/.test(l)) return DAY;
  return null;
}

/**
 * A window's length: its label's when the label gives one; else, when it resets exactly on the 1st at
 * 00:00 UTC (GitHub Copilot's monthly "Chat messages"), the calendar month it ends. Otherwise null.
 * A window that limits one model only never takes a month from its reset: it may share the account
 * window's reset instant, and its own length is not known.
 */
export function windowLength(label: string, resetsAt: number | null, model: string | null = null): number | null {
  const fromLabel = windowLengthMs(label);
  if (fromLabel !== null || model !== null || resetsAt === null || !Number.isFinite(resetsAt)) return fromLabel;
  const d = new Date(resetsAt);
  if (d.getUTCDate() !== 1 || d.getUTCHours() !== 0 || d.getUTCMinutes() !== 0 || d.getUTCSeconds() !== 0 || d.getUTCMilliseconds() !== 0) return null;
  return resetsAt - Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1);
}

export interface PaceLine {
  /** Share of the window the pace allows by now, in percent (reserve excluded). */
  allowance: number;
  /** allowance - used, in points. Negative: ahead of pace. */
  slack: number;
  /** Which step of the window we are in (1-based) and how many there are. */
  step: number;
  steps: number;
  /** When the allowance next rises above what is used (null when it already is). */
  opensAt: number | null;
  /** Days to the reset (at least 1, as in route_lead.py's score). */
  ttrDays: number;
  /** When the window began, how long a step is and how much each step allows. */
  start: number;
  stepMs: number;
  per: number;
}

/**
 * The stepped pace line. Steps are days for windows of two days or more, hours otherwise.
 * allowance(step) = step / steps * (100 - reservePct). Returns null when the window's
 * length is unknown or the reset is not in the future.
 */
export function paceLine(usedPct: number, resetsAt: number, lengthMs: number | null, now: number, reservePct: number): PaceLine | null {
  if (lengthMs === null || !(resetsAt > now)) return null;
  const stepMs = lengthMs >= 2 * DAY ? DAY : HOUR;
  const steps = Math.max(1, Math.round(lengthMs / stepMs));
  const start = resetsAt - lengthMs;
  const step = Math.min(steps, Math.max(1, Math.floor((now - start) / stepMs) + 1));
  const per = (100 - reservePct) / steps;
  const allowance = step * per;
  let opensAt: number | null = null;
  if (usedPct >= allowance) {
    const need = Math.floor(usedPct / per) + 1; // first step whose allowance is above what is used
    opensAt = need <= steps ? start + (need - 1) * stepMs : resetsAt;
  }
  return { allowance, slack: allowance - usedPct, step, steps, opensAt, ttrDays: Math.max((resetsAt - now) / DAY, 1), start, stepMs, per };
}

/** When a later step first allows `need` percent: the start of that step, or the reset when no step does. */
export function stepOpens(line: PaceLine, need: number): number {
  const step = Math.ceil(need / line.per);
  return step <= line.steps ? line.start + (step - 1) * line.stepMs : line.start + line.steps * line.stepMs;
}

/**
 * How much slower non-P0 starts go as slack shrinks: 1x with plenty of slack, rising
 * linearly to 4x at the min-slack line (where P2/P3 stop being eligible).
 */
export function launchIntervalFactor(slack: number | null, minSlack: number): number {
  if (slack === null) return 1;
  const wide = 3 * minSlack;
  if (slack >= wide) return 1;
  if (slack <= minSlack) return 4;
  return 1 + (3 * (wide - slack)) / (wide - minSlack);
}
