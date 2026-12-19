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
