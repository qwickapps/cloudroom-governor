/**
 * Lanes Optimus starts no agent work on because of what a turn answered there: the account is
 * signed out or out of monthly quota, or the model is gone. A meter or a model list can still say
 * the lane is fine, so these are kept apart from both.
 */
import { laneLabel, providerLabel } from './labels.js';
import { accountWords, machineName, type MachineRef } from './machines.js';
import type { Lane } from './policies.js';
import type { DB } from './schema.js';

export type BlockKind = 'signed-out' | 'model-gone' | 'quota-out' | 'missing' | 'silent';

/** '' as model or host stands for every model or every machine. */
export interface LaneBlock {
  provider: string;
  model: string;
  host_id: string;
  account: string;
  kind: BlockKind;
  until: number;
  strikes: number;
  since: number;
}

const COVERS = `provider = ? AND model IN ('', ?) AND host_id IN ('', ?)`;
const of = (lane: Lane, host: string | null) => [lane.provider, lane.model ?? '', host ?? ''] as const;

/** The block in force on a lane of a machine, the longest first. */
export function laneBlock(db: DB, lane: Lane, host: string | null, now: number): LaneBlock | undefined {
  return db.prepare(`SELECT * FROM lane_blocks WHERE ${COVERS} AND until > ? ORDER BY until DESC LIMIT 1`).get(...of(lane, host), now) as LaneBlock | undefined;
}

/** Every block to show: those in force, and a sign-out until a turn shows the account works. */
export function laneBlocks(db: DB, now: number): LaneBlock[] {
  return db.prepare(`SELECT * FROM lane_blocks WHERE until > ? OR kind = 'signed-out' ORDER BY since, provider`).all(now) as LaneBlock[];
}

/**
 * Close a lane. An empty quota closes every model and machine of the account's provider. Turns that
 * were already running fail one after another, so a block still in force is left as it is.
 */
export function closeLane(db: DB, kind: BlockKind, lane: Lane, host: string | null, account: string, now: number, until: (strikes: number) => number): LaneBlock {
  const [model, hostId] = kind === 'quota-out' ? ['', ''] : [kind === 'missing' ? '' : lane.model ?? '', host ?? ''];
  const prev = db.prepare(`SELECT * FROM lane_blocks WHERE provider = ? AND model = ? AND host_id = ?`).get(lane.provider, model, hostId) as LaneBlock | undefined;
  if (prev && prev.kind === kind && prev.until > now) return prev;
  // A silent stall says less than a sign-out or a model that is gone: it never replaces one still in force.
  if (kind === 'silent' && prev && prev.kind !== 'silent' && (prev.until > now || prev.kind === 'signed-out')) return prev;
  const strikes = (prev?.strikes ?? 0) + 1;
  // A sign-out nobody has fixed stays the same one; a quota that ran out again is a new one.
  const since = prev?.kind === 'signed-out' && kind === 'signed-out' ? prev.since : now;
  const row: LaneBlock = { provider: lane.provider, model, host_id: hostId, account, kind, until: until(strikes), strikes, since };
  db.prepare(
    `INSERT OR REPLACE INTO lane_blocks (provider, model, host_id, account, kind, until, strikes, since)
     VALUES (@provider, @model, @host_id, @account, @kind, @until, @strikes, @since)`,
  ).run(row);
  return row;
}

/** A signed-out or silent lane whose pause is over lets one start try it; the others wait another, longer pause. */
export function claimLane(db: DB, lane: Lane, host: string | null, now: number, pause: (strikes: number, kind: BlockKind) => number): void {
  const due = db.prepare(`SELECT * FROM lane_blocks WHERE ${COVERS} AND kind IN ('signed-out', 'silent') AND until <= ?`).all(...of(lane, host), now) as LaneBlock[];
  for (const b of due)
    db.prepare(`UPDATE lane_blocks SET strikes = ?, until = ? WHERE provider = ? AND model = ? AND host_id = ?`).run(b.strikes + 1, now + pause(b.strikes + 1, b.kind), b.provider, b.model, b.host_id);
}

/** A turn that began after the block ended normally: the lane works. True when something opened. */
export function openLane(db: DB, lane: Lane, host: string | null, startedAt: number): boolean {
  return db.prepare(`DELETE FROM lane_blocks WHERE ${COVERS} AND since < ?`).run(...of(lane, host), startedAt).changes > 0;
}

const day = (t: number) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** One plain line: what is closed and until when. */
export function blockWords(b: LaneBlock, machines: readonly MachineRef[] = []): string {
  const model = laneLabel({ provider: b.provider, model: b.model || null });
  if (b.kind === 'quota-out') return `${b.account.includes(':') ? accountWords(b.account) : providerLabel(b.provider)} is out of monthly quota until ${day(b.until)}`;
  if (b.kind === 'silent') return `${model}: not answering, trying again at ${new Date(b.until).toISOString().slice(11, 16)} UTC`;
  if (b.kind === 'missing') return `${providerLabel(b.provider)} could not launch on ${machineName(b.host_id, machines)} (ENOENT)`;
  if (b.kind === 'model-gone') return `${model} is gone, so it is left out until ${day(b.until)}`;
  return `${model} is signed out${b.host_id ? ` on ${machineName(b.host_id, machines)}` : ''}: sign in there and it is tried again by itself`;
}

/** Without a reading of the reset, a monthly quota comes back on the 1st. */
export function monthlyReset(resets: (number | null)[], now: number): number {
  // A reset days away is the month's; a nearer one belongs to a shorter window.
  const month = resets.filter((t): t is number => t !== null && t > now + 2 * 86_400_000);
  if (month.length) return Math.max(...month);
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}
