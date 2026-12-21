import { usePct } from '../core/quota.js';

export const P_LABEL = ['P0', 'P1', 'P2', 'P3'] as const;

/** Tailwind default-palette classes per tier (host tokens have no tier colors). */
export const P_BG = ['bg-orange-500', 'bg-blue-500', 'bg-teal-500', 'bg-violet-500'] as const;
export const P_TEXT = ['text-orange-600', 'text-blue-600', 'text-teal-600', 'text-violet-600'] as const;

export function fmtTokens(n: number): string {
  return n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n));
}

export function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${(s / 3600).toFixed(1)}h`;
}

export function clock(t: number): string {
  return new Date(t).toLocaleTimeString();
}

/** Use 0..1 as a whole percent that never rounds small use down to 0%: 0.3% is "<1%". */
export function usedPct(x: number): string {
  return Number.isFinite(x) ? usePct(x) : pct0(x);
}

/** 0..1 as a whole percent, or a dash. */
export function pct0(x: number | null | undefined): string {
  return x === null || x === undefined || !Number.isFinite(x) ? '–' : `${Math.round(x * 100)}%`;
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** A clock time, with the day when it isn't today: "4:10 PM", "Sun 9 PM". */
export function at(t: number, now = Date.now()): string {
  const d = new Date(t);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: d.getMinutes() ? '2-digit' : undefined });
  if (sameDay(d, new Date(now))) return time;
  if (t - now < 6 * 86_400_000 && t > now) return `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
}

/** When something happened: "Today 2:05 PM", "Yesterday 9:12 AM", "Dec 16". */
export function when(t: number, now = Date.now()): string {
  const d = new Date(t);
  const n = new Date(now);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (sameDay(d, n)) return `Today ${time}`;
  const y = new Date(now - 86_400_000);
  if (sameDay(d, y)) return `Yesterday ${time}`;
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
}

/** How long until a time: "in 12 min", "in 3 h". */
export function inTime(t: number, now = Date.now()): string {
  const ms = t - now;
  if (ms <= 60_000) return 'in a moment';
  if (ms < 3_600_000) return `in ${Math.round(ms / 60_000)} min`;
  if (ms < 48 * 3_600_000) return `in ${Math.round(ms / 3_600_000)} h`;
  return `in ${Math.round(ms / 86_400_000)} days`;
}

/** How long something has gone on, in plain words: "a moment", "4 min", "1 h 20 min", "2 days". */
export function forWords(ms: number): string {
  const min = Math.round(Math.max(0, ms) / 60_000);
  if (min < 1) return 'a moment';
  if (min < 60) return `${min} min`;
  if (min < 48 * 60) {
    const h = Math.floor(min / 60);
    const m = min % 60;
    return m ? `${h} h ${m} min` : `${h} h`;
  }
  return `${Math.round(min / 1440)} days`;
}

/** "1 thread" / "3 threads". */
export function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
