// What each of Cloudroom's machines can run: its providers and their models, as Cloudroom's own
// catalog reports them (hosts.list, then providers.list and providers.models per machine). Read
// only; nothing here wakes, moves or changes a machine or a thread.

import { providerLabel } from './labels.js';

export interface MachineModel {
  model: string;
  displayName: string | null;
  isDefault: boolean;
  /** Listed only for a thread already using it; a new start can't pick it. */
  selectedOnly: boolean;
}

export interface MachineProvider {
  /** Cloudroom's provider id (a registered gateway is a provider like any other). */
  id: string;
  name: string;
  available: boolean;
  /** 'workspace': the list can differ per project. */
  scope: 'host' | 'workspace' | null;
  /** Why its list couldn't be read, in plain words; null when it was read. */
  error: string | null;
  /** What would fix a failed list: set the harness up, sign in, or just check again. */
  fix?: HarnessFix | null;
  /** The permission modes it offers there (Cloudroom's capabilities), or null when it doesn't say. */
  modes?: string[] | null;
  models: MachineModel[];
}

export interface MachineCatalog {
  id: string;
  name: string;
  online: boolean;
  /** Why it is offline or couldn't be read; null when its catalog was read. */
  reason: string | null;
  providers: MachineProvider[];
}

/** What a page or message needs to name a machine: Cloudroom's id (internal), its name, whether it is online. */
export interface MachineRef {
  id: string;
  name: string;
  online: boolean;
}

/** A Cloudroom host id, as it may sit in text built before its name was known. */
const HOST_ID = /\bhost_[A-Za-z0-9_-]+/g;

/**
 * A machine in words, for every page, dialog, toast and server-built message. Ids stay internal:
 * a machine Cloudroom lists is its name ("Studio Mac", "Build Box (offline)"); '' is the Cloudroom
 * server itself; anything else is "an unknown machine".
 */
export function machineName(id: string | null | undefined, machines: readonly MachineRef[] | null | undefined): string {
  if (id === '') return 'the Cloudroom server';
  const m = id ? machines?.find((x) => x.id === id) : undefined;
  if (!m) return 'an unknown machine';
  const name = m.name.trim();
  if (!name || name === m.id) return 'an unnamed machine';
  return m.online ? name : `${name} (offline)`;
}

/** Several machines in words: "the Cloudroom server, Studio Mac and Build Box (offline)". */
export function machineNames(ids: readonly string[], machines: readonly MachineRef[] | null | undefined): string {
  const names = [...new Set(ids.map((id) => machineName(id, machines)))];
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** "claude-code:me@example.com" is "Claude Code (me@example.com)"; "codex@<host id>" is "Codex on Studio Mac". */
export function accountWords(account: string, machines: readonly MachineRef[] = []): string {
  const at = account.indexOf(':');
  if (at > 0) return `${providerLabel(account.slice(0, at))} (${account.slice(at + 1)})`;
  const on = account.indexOf('@');
  if (on > 0) return `${providerLabel(account.slice(0, on))} on ${machineName(account.slice(on + 1), machines)}`;
  return providerLabel(account);
}

/** An account key as the CLI and Ask show it: "codex@<host id>" is "codex on Studio Mac"; other keys as they are. */
export function poolWords(key: string, machines: readonly MachineRef[] | null | undefined): string {
  const at = key.indexOf('@');
  if (at > 0 && !key.includes(':')) return `${key.slice(0, at)} on ${machineName(key.slice(at + 1), machines)}`;
  return key;
}

/** Text built earlier (a stored event, a log line) with each Cloudroom host id in it named. */
export function nameMachines(text: string, machines: readonly MachineRef[] | null | undefined): string {
  return text.replace(HOST_ID, (id) => machineName(id, machines));
}

export type LaneAvailability = { state: 'available' | 'selected-only' | 'absent' | 'unknown'; why: string | null };

const LOAD_ERRORS: Record<string, string> = {
  auth_required: 'it needs signing in on this machine',
  failed: "its model list couldn't be read",
  missing_executable: "it isn't installed on this machine",
  provider_unavailable: "it isn't available on this machine",
  timeout: 'reading its model list timed out',
};

export type HarnessFix = 'setup' | 'sign-in' | 'recheck';

/** What would fix a harness whose list failed with this modelLoadError code. */
export function fixForCode(code: string | null | undefined): HarnessFix {
  if (code === 'missing_executable' || code === 'provider_unavailable') return 'setup';
  if (code === 'auth_required') return 'sign-in';
  return 'recheck';
}

/**
 * A harness that offers no models on a machine, as one that needs attention: its list failed, it
 * isn't available there, or it lists nothing without saying why. Null when it lists models.
 */
export function needsAttention<P extends Pick<MachineProvider, 'available' | 'error' | 'fix' | 'models'>>(p: P): (P & { error: string; fix: HarnessFix }) | null {
  if (p.error) return { ...p, error: p.error, fix: p.fix ?? 'recheck' };
  if (!p.available) return { ...p, error: "it isn't available on this machine", fix: 'setup' };
  if (!p.models.length) return { ...p, error: 'it reports no models on this machine', fix: 'recheck' };
  return null;
}

/**
 * What a person can do about a failed harness on one machine, in words. Setting up and signing in
 * happen in Cloudroom, by the person: Optimus only says where.
 */
export function fixWords(m: { name: string }, p: { name: string; error: string | null; fix?: HarnessFix | null }): string {
  if (p.fix === 'setup')
    return `To set up ${p.name} on ${m.name}: in Cloudroom, open Settings → Agents, choose ${m.name}, and follow ${p.name}'s setup steps there. Optimus doesn't install anything; check again here when it is done.`;
  if (p.fix === 'sign-in')
    return `To sign in to ${p.name} on ${m.name}: in Cloudroom, open Settings → Agents, choose ${m.name}, and sign in to ${p.name} there. Optimus never signs in for you; check again here afterwards.`;
  return `Check ${p.name} on ${m.name} again; if its list still can't be read, look at ${p.name} in Cloudroom's Settings → Agents for ${m.name}.`;
}

/** Cloudroom's modelLoadError in plain words. Never the raw detail. */
export function loadErrorWords(err: { code: string; hostUnavailable?: string | null }): string {
  if (err.hostUnavailable) return `the machine is ${err.hostUnavailable}`;
  return LOAD_ERRORS[err.code] ?? "its model list couldn't be read";
}

/**
 * Whether a lane (`provider` or `provider:model`) can run on one machine. A list that couldn't be
 * read is 'unknown', never 'absent': only a list read successfully can say a model isn't there.
 */
export function laneOnMachine(m: MachineCatalog, lane: { provider: string; model: string | null }): LaneAvailability {
  if (!m.online) return { state: 'unknown', why: m.reason ?? `${m.name} is offline` };
  if (m.reason) return { state: 'unknown', why: m.reason };
  const p = m.providers.find((x) => x.id === lane.provider);
  if (!p) return { state: 'absent', why: `${lane.provider} isn't set up on ${m.name}` };
  if (p.error) return { state: 'unknown', why: p.error };
  if (!p.available) return { state: 'absent', why: `${p.name} isn't available on ${m.name}` };
  // An empty list with no error proves nothing (Cloudroom gives one when it resolves no host).
  if (!p.models.length) return { state: 'unknown', why: `${p.name} reports no model list on ${m.name}` };
  const normal = p.models.filter((x) => !x.selectedOnly);
  if (lane.model === null) return normal.length ? { state: 'available', why: null } : { state: 'absent', why: `${p.name} lists no models on ${m.name}` };
  const hit = p.models.find((x) => x.model === lane.model);
  if (!hit) return { state: 'absent', why: `${lane.model} isn't in ${p.name}'s list on ${m.name}` };
  return hit.selectedOnly ? { state: 'selected-only', why: 'Only for threads already using it' } : { state: 'available', why: null };
}

/** One machine's catalog in plain words, for Ask: what it can run, and what couldn't be checked. */
export function machineSummary(m: MachineCatalog, limit = 60): string {
  if (!m.online) return `${m.name} is offline (${m.reason ?? 'not connected'}), so its models can't be checked until it is back.`;
  if (m.reason) return `${m.name}: ${m.reason}.`;
  const can: string[] = [];
  const other: string[] = [];
  const guides: string[] = [];
  for (const p of m.providers) {
    const bad = needsAttention(p);
    if (bad) {
      other.push(p.error || p.available ? `${p.name} couldn't be checked (${bad.error})` : `${p.name} isn't available there`);
      guides.push(fixWords(m, bad));
    }
    else
      for (const x of p.models) {
        const name = `${x.displayName ?? x.model} (${p.name})`;
        if (x.selectedOnly) other.push(`${name} is only for threads already using it`);
        else can.push(name);
      }
  }
  const more = can.length > limit ? `, and ${can.length - limit} more` : '';
  return `${m.name} can run ${can.length ? can.slice(0, limit).join(', ') + more : 'no models it could list'}.${other.length ? ` ${other.slice(0, 20).join('; ')}.` : ''}${guides.length ? ` ${guides.slice(0, 10).join(' ')}` : ''}`;
}

/** Whether a thread could start on one machine, read only: Optimus never moves a thread to another machine. */
export interface MachineFit {
  id: string;
  name: string;
  online: boolean;
  state: 'current' | 'can' | 'cannot' | 'unknown';
  why: string | null;
}

/**
 * Each machine for one thread: its own, then those its model and permission mode could start on,
 * then the ones it can't, then the ones that couldn't be checked, each with why.
 */
export function threadFits(machines: MachineCatalog[], lane: { provider: string; model: string | null }, mode: string | null, hostId: string | null): MachineFit[] {
  const rank = { current: 0, can: 1, cannot: 2, unknown: 3 } as const;
  return machines
    .map((m): MachineFit => {
      const base = { id: m.id, name: m.name, online: m.online };
      if (m.id === hostId) return { ...base, state: 'current', why: null };
      const p = m.providers.find((x) => x.id === lane.provider);
      // A harness that isn't installed there is a definite no, not an unknown.
      if (m.online && !m.reason && p?.error && p.fix === 'setup') return { ...base, state: 'cannot', why: `${p.name}: ${p.error}` };
      const st = laneOnMachine(m, lane);
      if (st.state === 'unknown') return { ...base, state: 'unknown', why: st.why };
      if (st.state !== 'available') return { ...base, state: 'cannot', why: st.why };
      if (mode && p?.modes?.length && !p.modes.includes(mode)) return { ...base, state: 'cannot', why: `${p.name} there has no ${mode} permission, the mode this thread runs in` };
      return { ...base, state: 'can', why: null };
    })
    .sort((a, b) => rank[a.state] - rank[b.state] || a.name.localeCompare(b.name));
}

/** One harness on a machine, for a task: whether it can take it now, on which model, or why not. */
export interface CapacityFit {
  provider: string;
  name: string;
  ok: boolean;
  model: string | null;
  why: string;
}
