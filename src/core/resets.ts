// Usage resets: a one-off reset an account's provider grants (Claude's "free reset" clears the
// five-hour and weekly usage once, before a date). While one is available, quota left unused is
// lost at the reset anyway, so Optimus stops pacing that account and lets work use it up, then
// asks for the reset when the account is nearly full or the reset is about to expire.
//
// No provider documents a way for a program to see or press such a reset, so the user enters it
// (account and expiry) and presses it where the provider offers it. A provider that gains a
// supported way can fill in its hook below; Optimus then uses it instead of asking.

import type { GovernorSettings } from './settings.js';

export interface UsageReset {
  id: string;
  /** The account (quota provider id, such as claude-code) whose windows it clears. */
  account: string;
  /** When it can no longer be used (ms). */
  expiresAt: number;
  /** Your own words, such as where it came from. */
  note: string | null;
  /** When it was used (ms): pressed by you, or seen in the usage readings. Null while it waits. */
  usedAt: number | null;
}

export interface ResetHook {
  /** Where the user presses it, in plain words. */
  howTo: string;
  /** Press it. None of the providers offers a supported way yet, so none is filled in. */
  trigger?: (account: string) => Promise<void>;
}

const HOOKS: Record<string, ResetHook> = {
  'claude-code': { howTo: 'Open Settings > Usage on claude.ai and use the reset there.' },
};

export function resetHook(account: string): ResetHook {
  return HOOKS[account] ?? { howTo: "Use it where your provider's usage page offers it." };
}

/**
 * The available reset for an account: on, not used and not expired. The soonest to expire first.
 * A reset entered for a provider (claude-code) also covers that provider's account read on another
 * machine (claude-code@host_…).
 */
export function openReset(s: GovernorSettings, account: string, now: number): UsageReset | null {
  if (!s.use_resets) return null;
  const base = account.split('@')[0];
  return s.usage_resets.filter((r) => (r.account === account || r.account === base) && r.usedAt === null && r.expiresAt > now).sort((a, b) => a.expiresAt - b.expiresAt)[0] ?? null;
}

export interface ResetAdvice {
  /** push: no pacing, use the quota; use_now: press the reset now. */
  state: 'push' | 'use_now';
  why: string;
}

/**
 * What to do about an available reset, from how full the account's fullest window is (0..1) and
 * how long the reset has left. Use it when a window is nearly full (it would hold work otherwise),
 * or when it is about to expire (whatever is used by then comes back).
 */
export function resetAdvice(r: UsageReset, fullest: { label: string; used: number } | null, now: number, s: GovernorSettings): ResetAdvice {
  const left = r.expiresAt - now;
  if (fullest && fullest.used >= s.reset_use_at_pct) {
    return { state: 'use_now', why: `the ${fullest.label} window is ${Math.round(fullest.used * 100)}% used, so the reset now brings it back to 0` };
  }
  if (left <= s.reset_use_within_ms) {
    return { state: 'use_now', why: `the reset expires in ${Math.max(1, Math.round(left / 60_000))} min; use it before then to get back what is used now` };
  }
  return {
    state: 'push',
    why: `Optimus doesn't pace this account while the reset is available, so work can use it up; it asks you to use the reset when a window reaches ${Math.round(s.reset_use_at_pct * 100)}%, or ${Math.round(s.reset_use_within_ms / 60_000)} min before it expires`,
  };
}

/** The resets as stored, with one marked used (or removed). */
export function markUsed(list: UsageReset[], id: string, at: number): UsageReset[] {
  return list.map((r) => (r.id === id ? { ...r, usedAt: at } : r));
}

export function validResets(v: unknown): string | null {
  if (!Array.isArray(v) || v.length > 20) return 'must be a list of at most 20 resets';
  for (const r of v as Record<string, unknown>[]) {
    if (!r || typeof r !== 'object') return 'each reset must be an object';
    if (typeof r.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(r.id)) return 'each reset needs an id';
    if (typeof r.account !== 'string' || !/^[a-z0-9][a-z0-9:_.-]{0,80}$/i.test(r.account)) return 'each reset needs an account id';
    if (typeof r.expiresAt !== 'number' || !Number.isFinite(r.expiresAt)) return 'each reset needs an expiry time';
    if (r.note !== null && (typeof r.note !== 'string' || r.note.length > 200)) return 'a note is text of at most 200 characters';
    if (r.usedAt !== null && (typeof r.usedAt !== 'number' || !Number.isFinite(r.usedAt))) return 'usedAt is a time or null';
  }
  return null;
}
