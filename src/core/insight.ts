import { waitInfo } from './waitkind.js';
import { admit, allows, holdKindFor, type HoldKind } from './admission.js';
import { type GovernorCore, type PoolKind } from './governor.js';
import { getPreset, type CatalogModel } from './presets.js';
import { isRoute } from './upstreams.js';
import { deletePolicy, getPolicy, listPolicies, matchPolicies, parseLanes, upsertPolicy, PolicyError, type Lane } from './policies.js';
import { quotaView, windowWords } from './quota.js';
import { SettingsError, updateSettings, type GovernorSettings } from './settings.js';
import type { PolicyInput, Priority, ThreadClassRow } from './types.js';

// Read-only views of the governor: the pool registry, why a thread waits, and what a change
// would do. None of them writes: simulate applies the change inside a transaction it rolls back.

export interface PoolInfo {
  /** The pool's key: the account (`claude-code`, `claude-code:me@x.com`, `codex@mac-mini`), or `<kind>:<policy>` for the others. */
  key: string;
  kind: PoolKind;
  /** The provider whose account usage is read (account pools). */
  provider: string | null;
  /** The account's sign-in, when a reading named it. */
  email: string | null;
  /** Machines whose threads draw on it ('' = the server's own). */
  hosts: string[];
  /** The policies (lanes) that draw on it. */
  lanes: { id: string; name: string; provider: string; model: string }[];
  reading: { state: 'ok' | 'stale' | 'unavailable'; observedAt: number | null; /** Null when the use isn't known: no good reading, or none recorded. */ utilization: number | null; words: string; resetsAt: number | null } | null;
  /** Threads running on it now, through any lane. */
  running: number;
  /** In plain words, what the pool is and how it is treated. */
  note: string;
}

const KIND_NOTE: Record<PoolKind, string> = {
  account: 'an account whose usage is read; every lane on it shares one budget',
  local: 'a machine of yours with no account quota; limited by its slots',
  tokens: 'its own token budget',
  unverified: 'the account it spends is unknown, so it runs only when picked and is never a fallback',
};

/** Every pool the governor knows: each account by machine, and each lane with no account. */
export function pools(core: GovernorCore, now = core.clock.now()): PoolInfo[] {
  const db = core.db;
  const s = core.settings();
  const policies = listPolicies(db, { enabledOnly: true });
  const hosts: (string | null)[] = [
    null,
    ...new Set([
      ...(db.prepare(`SELECT DISTINCT host FROM host_accounts WHERE host != ''`).all() as { host: string }[]).map((r) => r.host),
      ...(db.prepare(`SELECT DISTINCT host_id AS host FROM thread_class WHERE host_id IS NOT NULL`).all() as { host: string }[]).map((r) => r.host),
    ]),
  ];
  const out = new Map<string, PoolInfo>();
  for (const p of policies) {
    for (const host of hosts) {
      const kind = core.poolKind(p, host);
      // A harness's catch-all lane is a route, not a pool: its models are spent from their sources.
      if (kind === 'unverified' && isRoute(p)) continue;
      const account = core.accountOf(p, host);
      // Lanes with no account are one pool per policy, whatever the machine.
      if (kind !== 'account' && host !== null) continue;
      const key = account ?? `${kind}:${p.id}`;
      let info = out.get(key);
      if (!info) {
        const provider = kind === 'account' ? core.quotaProviderFor(p) : null;
        const email = account
          ? ((db.prepare(`SELECT email FROM host_accounts WHERE account = ? AND email IS NOT NULL LIMIT 1`).get(account) as { email: string } | undefined)?.email ?? null)
          : null;
        const q = account ? quotaView(db, account, now, s, p) : null;
        info = {
          key,
          kind,
          provider,
          email,
          hosts: [],
          lanes: [],
          reading: q
            ? {
                state: q.state,
                observedAt: q.observedAt,
                utilization: q.measured ? q.utilization : null,
                words: q.windows.length ? q.windows.map((w) => windowWords(q, w, now)).join(', ') : 'usage not read',
                // When its fullest window resets: the one its use is judged by.
                resetsAt: [...q.windows].filter((w) => w.applies).sort((a, b) => b.used - a.used)[0]?.resetsAt ?? null,
              }
            : null,
          running: 0,
          note: KIND_NOTE[kind],
        };
        out.set(key, info);
      }
      const h = host ?? '';
      if (!info.hosts.includes(h)) info.hosts.push(h);
      if (!info.lanes.some((l) => l.id === p.id)) info.lanes.push({ id: p.id, name: p.display_name, provider: p.provider, model: p.model_pattern });
    }
  }
  for (const info of out.values()) {
    if (info.kind === 'account') {
      info.running = (db.prepare(`SELECT COUNT(*) AS n FROM reservations WHERE pool = ?`).get(info.key) as { n: number }).n;
    } else {
      const ids = info.lanes.map((l) => l.id);
      info.running = (
        db.prepare(`SELECT COUNT(DISTINCT thread_id) AS n FROM lease_policies WHERE policy_id IN (${ids.map(() => '?').join(',')})`).get(...ids) as { n: number }
      ).n;
    }
  }
  return [...out.values()];
}

export interface PolicyCheck {
  id: string;
  name: string;
  pool: string;
  kind: PoolKind;
  /** Whether this policy would let the thread start now. */
  admits: boolean;
  hold: HoldKind | null;
  reason: string | null;
  /** When the hold is a timer, when it may clear. */
  retryAt: number | null;
}

export interface Explanation {
  threadId: string;
  title: string | null;
  state: 'running' | 'waiting' | 'idle' | 'ungoverned' | 'unknown';
  priority: Priority | null;
  prioritySource: string | null;
  /** Why the priority was set by hand, when it was. */
  priorityReason: string | null;
  /** The thread's preset: the governor picks its model from these lanes, best first. */
  preset: { id: string; name: string; lanes: { lane: Lane; stepDown: boolean; usable: boolean; why: string | null }[] } | null;
  pinned: boolean;
  lane: Lane | null;
  /** Where the governor moved it from, when it is away from home. */
  home: Lane | null;
  waiting: { reason: string; since: number; sendAt: number | null; stuck: boolean; /** capacity: starts by itself; the others do not promise a start. */ kind: 'capacity' | 'retry' | 'unverified' | 'moving' | 'stuck' } | null;
  policies: PolicyCheck[];
  /** The lanes it could move to (none when pinned), and whether each could take it now. */
  alternatives: { lane: Lane; kind: PoolKind | 'ungoverned'; ok: boolean; why: string }[];
  /** One plain sentence. */
  summary: string;
}

/** How each policy a thread on this lane counts against judges a start at this tier now. */
export function checkLane(core: GovernorCore, lane: Lane, priority: Priority, host: string | null, now = core.clock.now(), s = core.settings()): PolicyCheck[] {
  return core.policiesFor(lane.provider, lane.model).map((p) => {
    const adm = admit(p, core.load(p, now, s, host), now);
    const ok = allows(adm, priority);
    return {
      id: p.id,
      name: p.display_name,
      pool: core.accountOf(p, host) ?? `${core.poolKind(p, host)}:${p.id}`,
      kind: core.poolKind(p, host),
      admits: ok,
      hold: ok ? null : holdKindFor(adm, priority),
      reason: ok ? null : (adm.holdReason ?? (priority === 0 ? `${p.display_name} is full` : 'held')),
      retryAt: ok || adm.retryInMs === null ? null : now + adm.retryInMs,
    };
  });
}

/**
 * Whether a lane could take this thread's work now, for what the page and Ask say. laneCapacity
 * judges budget alone (routing needs that); this also asks each policy's admission, so a free slot
 * kept for Urgent is not shown as room for Normal work. A launch-interval hold clears in seconds
 * and counts as room.
 */
export function laneOpen(core: GovernorCore, lane: Lane, threadId: string, priority: Priority, host: string | null, now = core.clock.now(), s = core.settings(), scoped = false): { ok: boolean; why: string } {
  const cap = core.laneCapacity(lane, threadId, priority, now, s, host, scoped);
  if (!cap.ok) return { ok: false, why: 'has no room for this tier now' };
  const held = checkLane(core, lane, priority, host, now, s).find((p) => !p.admits && p.hold !== 'interval');
  if (!held) return { ok: true, why: cap.measured ? 'has room now' : 'may have room: its account records no use, so its room isn’t measured' };
  if (held.hold === 'slots') return { ok: false, why: /kept for P0/.test(held.reason ?? '') ? 'no shared slot is open now; the free slot is kept for Urgent' : 'all its slots are busy' };
  return { ok: false, why: 'has no room for this tier now' };
}

export interface ModelChoice {
  provider: string;
  model: string;
  /** It could start there now. */
  ok: boolean;
  why: string;
}

/**
 * Every model the thread's own machine lists (Cloudroom's catalog for its environment, or its
 * host), each checked for this thread: a harness that lacks its permission mode (when the mode
 * isn't known, a reload since its last message, Cloudroom decides), an account Optimus can't see, no room for its tier now. The
 * ones it could start on now come first. Only its own machine is asked, so no choice changes
 * machine. Reads only.
 */
export async function modelChoices(core: GovernorCore, threadId: string): Promise<{ error: string | null; current: Lane | null; choices: ModelChoice[]; unread: { provider: string; why: string }[] }> {
  const c = core.db.prepare(`SELECT priority, provider, model, host_id FROM thread_class WHERE thread_id = ?`).get(threadId) as
    | { priority: Priority; provider: string | null; model: string | null; host_id: string | null }
    | undefined;
  const out = { error: null as string | null, current: null as Lane | null, choices: [] as ModelChoice[], unread: [] as { provider: string; why: string }[] };
  if (!c?.provider) return { ...out, error: 'Optimus has not seen this thread start yet' };
  out.current = { provider: c.provider, model: c.model };
  if (!core.port.threadCatalog) return { ...out, error: 'Cloudroom cannot list the models on this thread’s machine' };
  let providers: string[] = [];
  try {
    providers = await core.port.providers();
  } catch {
    return { ...out, error: 'Could not read which harnesses are ready' };
  }
  let catalog = new Map<string, CatalogModel[]>();
  try {
    catalog = await core.port.threadCatalog(threadId, providers, c.host_id);
  } catch {
    // Nothing read: every provider is reported as unread below.
  }
  if (!catalog.size) return { ...out, error: 'Could not read the models on this thread’s machine' };
  const host = c.host_id;
  const mode = core.threadPermissionMode(threadId);
  const now = core.clock.now();
  const s = core.settings();
  for (const provider of providers) {
    const models = catalog.get(provider);
    if (!models) {
      out.unread.push({ provider, why: 'its model list could not be read on this thread’s machine' });
      continue;
    }
    for (const m of models) {
      if (m.selectedOnly || (provider === c.provider && m.model === c.model)) continue;
      const lane: Lane = { provider, model: m.model };
      const modes = m.permissionModes ?? null;
      let why: string | null = null;
      if (modes?.length && mode && !modes.includes(mode)) why = `its harness does not support ${mode} permission`;
      else if (core.laneKind(lane, host) === 'unverified') why = 'its account is unknown, so Optimus can’t tell what it would spend';
      if (why) {
        out.choices.push({ provider, model: m.model, ok: false, why });
        continue;
      }
      const open = laneOpen(core, lane, threadId, c.priority, host, now, s, true);
      out.choices.push({ provider, model: m.model, ok: open.ok, why: open.why });
    }
  }
  out.choices.sort((a, b) => (a.ok !== b.ok ? (a.ok ? -1 : 1) : a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model, undefined, { numeric: true })));
  return out;
}

/** Why a thread is running, waiting or idle, from what the governor stores. Writes nothing. */
export async function explainThread(core: GovernorCore, threadId: string) {
  const id = core.threadPreset(threadId);
  const preset = id && getPreset(core.db, id);
  return explain(core, threadId, core.clock.now(), preset ? await core.catalogForPreset(threadId, preset) : undefined);
}

/**
 * When a held thread has no other lane to go to, say so and why, so a wait is not read as Optimus ignoring the other lanes: each is out for a
 * stated reason (a harness that cannot run in the thread's permission mode, an unknown account) or has no room for this tier now.
 */
export function soleLane(name: string, alternatives: { lane: Lane; ok: boolean; why: string }[], preset: string | null): string {
  if (!preset || alternatives.length === 0 || alternatives.some((a) => a.ok)) return '';
  const reasons = new Map<string, number>();
  for (const a of alternatives) reasons.set(a.why, (reasons.get(a.why) ?? 0) + 1);
  const list = [...reasons.entries()].map(([why, n]) => `${n} ${n === 1 ? 'lane' : 'lanes'}: ${why}`).join('; ');
  // A lane out only for lack of room can open up; any other reason (a harness that cannot run in this permission mode, an unknown account) cannot change by waiting.
  const short = (why: string) => /room|slots are busy|kept for Urgent/.test(why);
  const n = alternatives.length;
  const ending = alternatives.every((a) => !short(a.why)) ? ' It cannot move, so it waits for this lane.' : ' It moves when a lane that is only short of room has room; the others cannot change by waiting.';
  return ` ${name} is the only lane it can run on right now. The other ${n} ${n === 1 ? 'lane' : 'lanes'} of ${preset} ${n === 1 ? 'is' : 'are'} out (${list}).${ending}`;
}

export function explain(core: GovernorCore, threadId: string, now = core.clock.now(), catalog?: Awaited<ReturnType<GovernorCore['catalogForPreset']>>): Explanation {
  const db = core.db;
  const s = core.settings();
  const c = db.prepare(`SELECT * FROM thread_class WHERE thread_id = ?`).get(threadId) as ThreadClassRow | undefined;
  const w = db.prepare(`SELECT reason, first_seen_at, send_at, stuck FROM waiters WHERE thread_id = ?`).get(threadId) as { reason: string; first_seen_at: number; send_at: number | null; stuck: number } | undefined;
  const leased = !!db.prepare(`SELECT 1 FROM leases WHERE thread_id = ?`).get(threadId);
  const laneRow = db.prepare(`SELECT * FROM thread_lanes WHERE thread_id = ?`).get(threadId) as { home_provider: string; home_model: string | null } | undefined;
  const lane: Lane | null = c?.provider ? { provider: c.provider, model: c.model } : null;
  const priority = (c?.priority ?? null) as Priority | null;
  const host = c?.host_id ?? null;
  const policies = lane && priority !== null ? checkLane(core, lane, priority, host, now, s) : [];
  const pinned = c?.pinned === 1;
  const home: Lane | null = laneRow ? { provider: laneRow.home_provider, model: laneRow.home_model } : null;

  const presetRow = c?.preset ? getPreset(db, c.preset) : undefined;
  const presetView: Explanation['preset'] = presetRow
    ? { id: presetRow.id, name: presetRow.name, lanes: core.presetCandidates(presetRow, host, catalog, lane, core.threadPermissionMode(threadId)).map((x) => ({ lane: x.lane, stepDown: x.stepDown, usable: x.usable, why: x.why })) }
    : null;
  const alternatives: Explanation['alternatives'] = [];
  if (lane && priority !== null && !pinned && presetRow) {
    for (const x of core.presetCandidates(presetRow, host, catalog, lane, core.threadPermissionMode(threadId))) {
      if (x.lane.provider === lane.provider && (x.lane.model ?? null) === (lane.model ?? null)) continue;
      if (!x.usable) {
        alternatives.push({ lane: x.lane, kind: core.laneKind(x.lane, host), ok: false, why: x.why ?? 'not usable' });
        continue;
      }
      const open = laneOpen(core, x.lane, threadId, priority, host, now, s, !!catalog);
      alternatives.push({ lane: x.lane, kind: core.laneKind(x.lane, host), ok: open.ok, why: `${x.stepDown ? `step-down to ${x.preset}; ` : ''}${open.why}` });
    }
  } else if (lane && priority !== null && !pinned) {
    const homeLane = home ?? lane;
    const hp = matchPolicies(listPolicies(db, { enabledOnly: true }), homeLane.provider, homeLane.model)[0];
    const lanes = [...(home ? [home] : []), ...parseLanes(hp?.fallbacks ?? '')].filter((l) => !(l.provider === lane.provider && (l.model ?? null) === (lane.model ?? null)));
    for (const l of lanes) {
      const kind = core.laneKind(l, host);
      if (kind === 'unverified' && !(home && l.provider === home.provider && (l.model ?? null) === (home.model ?? null))) {
        alternatives.push({ lane: l, kind, ok: false, why: 'its account is unknown, so the governor never moves work there' });
        continue;
      }
      const open = laneOpen(core, l, threadId, priority, host, now, s);
      alternatives.push({ lane: l, kind, ok: open.ok, why: open.why });
    }
  }

  const state: Explanation['state'] = !c ? 'unknown' : leased ? 'running' : w ? 'waiting' : lane && !policies.length ? 'ungoverned' : 'idle';
  const name = lane ? (lane.model ? `${lane.provider} (${lane.model})` : lane.provider) : 'an unknown lane';
  let summary: string;
  if (state === 'unknown') summary = 'The governor has not seen this thread start a turn.';
  else if (state === 'ungoverned') summary = `No policy covers ${name}, so it runs without limits.`;
  else if (state === 'running') {
    const turn = db.prepare(`SELECT turn_provider, turn_model FROM leases WHERE thread_id = ?`).get(threadId) as { turn_provider: string | null; turn_model: string | null } | undefined;
    const turnName = turn?.turn_provider ? (turn.turn_model ? `${turn.turn_provider} (${turn.turn_model})` : turn.turn_provider) : null;
    const setRow = db.prepare(`SELECT set_provider, set_model FROM thread_class WHERE thread_id = ?`).get(threadId) as { set_provider: string | null; set_model: string | null } | undefined;
    const setName = setRow?.set_provider ? (setRow.set_model ? `${setRow.set_provider} (${setRow.set_model})` : setRow.set_provider) : name;
    summary = turnName && turnName !== setName
      ? `Admitted for ${turnName}, which is what its message asked for (Cloudroom's events do not confirm the model that ran). Thread set to ${setName}; a new message can name its own model. Counted against ${policies.map((p) => p.name).join(' and ') || 'no policy'}.`
      : `Running on ${name}, counted against ${policies.map((p) => p.name).join(' and ') || 'no policy'}.`;
  }
  else if (state === 'waiting') {
    const blocked = policies.filter((p) => !p.admits);
    const guard = w!.stuck ? (db.prepare(`SELECT reason FROM reroute_guard WHERE thread_id = ?`).get(threadId) as { reason: string | null } | undefined) : undefined;
    const guardCount = w!.stuck ? ((db.prepare(`SELECT count, stuck FROM reroute_guard WHERE thread_id = ?`).get(threadId) as { count: number; stuck: number } | undefined) ?? null) : null;
    const retry = w!.stuck === 1 && guard?.reason === 'refused' && !((guardCount?.count ?? 0) >= 3 || guardCount?.stuck === 1);
    const justMoved = guard?.reason === 'moved' && (guardCount?.count ?? 0) <= 1 && guardCount?.stuck !== 1;
    const when = justMoved ? ' Optimus has just switched its thread to its preset\'s model. A queued message keeps the model it was queued with and cannot follow a switch: it is checked again in a moment, and if it still asks for another model it is marked stuck and needs a resend.' : guard?.reason === 'unverified' ? ` Its preset's models can't be verified right now, so it does not start on the model it asked for (a missing model list is never permission). It is asked again${w!.send_at ? ` at ${new Date(w!.send_at).toISOString().slice(11, 16)} UTC` : ' shortly'} and holds nobody else up.` : retry ? ` Cloudroom refused the switch while its turn is pending or running. It is asked again${w!.send_at ? ` at ${new Date(w!.send_at).toISOString().slice(11, 16)} UTC` : ' shortly'}; after three refusals it is marked stuck, because the pending turn may be this message itself.` : guard?.reason === 'refused' ? ` Cloudroom refused the switch ${guardCount?.count ?? 3} times: the pending turn may be this message itself, so no retry will end it. It will not start by itself: remove the message and send it again.` : w!.stuck ? ' It is not waiting for capacity and will not start by itself: remove the message and send it again.' : w!.send_at ? ` It is asked again at ${new Date(w!.send_at).toISOString().slice(11, 16)} UTC.` : blocked.length ? ' It starts when capacity frees.' : ' It can start on its next check.';
    summary = `Waiting: ${w!.reason}.${when}${pinned ? ' Its model was picked, so it is never moved.' : presetRow ? ` Its preset is ${presetRow.name}: it runs on the first of its models with room.` : ''}${soleLane(name, alternatives, presetRow?.name ?? null)}`;
  } else summary = `Idle on ${name}; its next turn ${policies.every((p) => p.admits) ? 'could start now' : `would wait (${policies.find((p) => !p.admits)?.reason ?? 'held'})`}.`;
  if (policies.some((p) => p.kind === 'unverified') && policies.every((p) => p.kind === 'unverified')) {
    summary += ' Its account is unknown: it runs only where it was picked.';
  }

  return {
    threadId,
    title: c?.title ?? null,
    state,
    priority,
    prioritySource: c?.source ?? null,
    priorityReason: c?.priority_reason ?? null,
    preset: presetView,
    pinned,
    lane,
    home,
    waiting: w ? { kind: waitInfo(db, core.settings().waiter_stale_ms, now).get(threadId)?.kind ?? 'capacity', reason: w.reason, since: w.first_seen_at, sendAt: w.send_at, stuck: w.stuck === 1 && !(() => { const g = db.prepare(`SELECT reason, count, stuck FROM reroute_guard WHERE thread_id = ?`).get(threadId) as { reason: string | null; count: number; stuck: number } | undefined; return g?.reason === 'unverified' || (g?.reason === 'moved' && g.count <= 1 && g.stuck === 0) || (g?.reason === 'refused' && g.count < 3 && g.stuck === 0); })() } : null,
    policies,
    alternatives,
    summary,
  };
}

export interface Change {
  settings?: Record<string, unknown>;
  policies?: PolicyInput[];
  deletePolicies?: string[];
}

export interface Snapshot {
  pools: { key: string; utilization: number | null; slack: number | null; label: string | null }[];
  /** Each held thread: whether it would start now under every policy it counts against. */
  waiting: { threadId: string; title: string | null; priority: Priority; starts: boolean; reason: string | null }[];
  /** Running P2/P3 threads a hard stop would stop. */
  stops: { threadId: string; policy: string }[];
}

export interface Simulation {
  ok: boolean;
  error: string | null;
  before: Snapshot;
  after: Snapshot | null;
  /** Held threads that would start, and running threads that would be stopped, because of the change. */
  effects: { starts: string[]; held: string[]; stops: string[] };
}

class Rollback extends Error {}

/** What the governor would do now with a change applied. Applies it in a transaction it always rolls back. */
export function simulate(core: GovernorCore, change: Change, now = core.clock.now()): Simulation {
  const before = snapshot(core, now);
  let after: Snapshot | null = null;
  let error: string | null = null;
  try {
    core.db.transaction(() => {
      try {
        if (change.settings && Object.keys(change.settings).length) updateSettings(core.db, change.settings);
        for (const p of change.policies ?? []) upsertPolicy(core.db, p, now);
        for (const id of change.deletePolicies ?? []) {
          if (!getPolicy(core.db, id)) throw new PolicyError(`no policy named ${id}`);
          deletePolicy(core.db, id);
        }
      } catch (err) {
        if (err instanceof PolicyError || err instanceof SettingsError) {
          error = err.message;
          throw new Rollback();
        }
        throw err;
      }
      after = snapshot(core, now);
      throw new Rollback();
    })();
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
  const a = after as Snapshot | null;
  const was = new Map(before.waiting.map((x) => [x.threadId, x.starts]));
  const stoppedBefore = new Set(before.stops.map((x) => x.threadId));
  return {
    ok: error === null,
    error,
    before,
    after: a,
    effects: {
      starts: a ? a.waiting.filter((x) => x.starts && !was.get(x.threadId)).map((x) => x.threadId) : [],
      held: a ? a.waiting.filter((x) => !x.starts && was.get(x.threadId)).map((x) => x.threadId) : [],
      stops: a ? [...new Set(a.stops.filter((x) => !stoppedBefore.has(x.threadId)).map((x) => x.threadId))] : [],
    },
  };
}

function snapshot(core: GovernorCore, now: number): Snapshot {
  const db = core.db;
  const s: GovernorSettings = core.settings();
  const enabled = listPolicies(db, { enabledOnly: true });
  const poolRows: Snapshot['pools'] = [];
  const seen = new Set<string>();
  for (const p of enabled) {
    const key = core.accountOf(p, null);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const load = core.load(p, now, s, null);
    poolRows.push({ key, utilization: load.utilization, slack: load.slack ?? null, label: load.slackLabel ?? null });
  }
  const waiting: Snapshot['waiting'] = [];
  for (const w of db
    .prepare(
      `SELECT w.thread_id, w.priority, c.title, c.provider, c.model, c.host_id FROM waiters w LEFT JOIN thread_class c ON c.thread_id = w.thread_id
       WHERE w.thread_id NOT IN (SELECT thread_id FROM leases) ORDER BY w.priority, w.first_seen_at`,
    )
    .all() as { thread_id: string; priority: Priority; title: string | null; provider: string | null; model: string | null; host_id: string | null }[]) {
    if (!w.provider) continue;
    const checks = checkLane(core, { provider: w.provider, model: w.model }, w.priority, w.host_id ?? null, now, s);
    const blocked = checks.find((c) => !c.admits);
    waiting.push({ threadId: w.thread_id, title: w.title, priority: w.priority, starts: !blocked, reason: blocked?.reason ?? null });
  }
  const stops: Snapshot['stops'] = [];
  if (s.stop_at_hard_stop) {
    for (const p of enabled) {
      const victims = db
        .prepare(
          `SELECT l.thread_id, c.host_id FROM leases l JOIN lease_policies lp ON lp.thread_id = l.thread_id LEFT JOIN thread_class c ON c.thread_id = l.thread_id
           WHERE lp.policy_id = ? AND l.status = 'running' AND l.priority >= 2`,
        )
        .all(p.id) as { thread_id: string; host_id: string | null }[];
      for (const v of victims) {
        const b = core.budget(p, now, s, v.host_id ?? null);
        if (b.fallbackReason) continue;
        if (Math.max(b.peak ?? 0, b.utilization) >= p.hard_stop_pct) stops.push({ threadId: v.thread_id, policy: p.id });
      }
    }
  }
  return { pools: poolRows, waiting, stops };
}

