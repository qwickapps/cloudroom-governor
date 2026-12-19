import { readingFromUsageLimits, type QuotaReading } from "./quota.js";

/**
 * Where Optimus reads account usage from.
 *
 * Cloudroom's own Provider Usage plugin keeps every provider's usage readings in one place, the
 * same readings its usage box shows. It asks the provider on its own schedule (for Claude every
 * 15 to 45 minutes, and shortly after a turn), and keeps the last good reading through a pause.
 * Optimus reads that store, so it adds no asks of its own to the provider. Cloudroom's Director
 * plugin reads usage the same way.
 *
 * When that store can't be read (the plugin is off, or the machine isn't in it), Optimus asks
 * through `bb.sdk.system.usageLimits`, which does ask the provider, on Optimus's own schedule
 * ("Read account usage every", and longer after the provider pauses checks).
 */

export const STORE_PLUGIN = "provider-usage";
export const STORE_METHOD = "getUsage";
/** How old a reading in Cloudroom's store may be before it reads again (it decides for Claude). */
export const STORE_MAX_AGE_MS = 5 * 60_000;
/** One store read serves a whole round of machines. */
export const STORE_REUSE_MS = 15_000;

export interface StoreWindow {
  label?: string | null;
  usedPercent?: number;
  resetsAt?: string | null;
  model?: string | null;
}
export interface StoreProvider {
  providerId?: string;
  accountId?: string;
  inUse?: boolean;
  usage?: {
    status?: string;
    accountEmail?: string | null;
    message?: string;
    windows?: StoreWindow[];
  } | null;
}
export interface StoreMachine {
  id?: string;
  primary?: boolean;
  status?: string;
  providers?: StoreProvider[];
}
export interface StoreSnapshot {
  machines?: StoreMachine[];
}

export interface UsageSourceDeps {
  now(): number;
  /** Read Cloudroom's usage store. Throws when it can't be read. */
  readStore(): Promise<StoreSnapshot>;
  /** Ask the provider through Cloudroom (`bb.sdk.system.usageLimits`). */
  askDirect(
    hostId: string | null,
    providerId?: string,
  ): Promise<Record<string, unknown>>;
}

/**
 * Cloudroom's store names windows for display ("Five-hour limit", "Weekly · Fable"); the provider
 * check names them "Current session", "Weekly limit" and "Fable". Optimus keeps the second
 * names, so a window's history carries on whichever way it was read.
 */
export function windowFromStore(w: StoreWindow): {
  label: string;
  usedPercent: unknown;
  resetsAt: string | null;
  model: string | null;
} {
  const raw = typeof w.label === "string" ? w.label.trim() : "";
  let label = raw;
  let model =
    typeof w.model === "string" && w.model ? w.model.toLowerCase() : null;
  if (/^five-hour limit$/i.test(raw)) label = "Current session";
  const scoped = /^weekly\s*·\s*(.+)$/i.exec(raw);
  if (scoped) {
    label = scoped[1]!.trim();
    model = model ?? label.toLowerCase();
  }
  return {
    label,
    usedPercent: w.usedPercent,
    resetsAt: w.resetsAt ?? null,
    model,
  };
}

/** The account a machine's provider runs on: the one in use, else the machine's own sign-in. */
function pickEntry(entries: StoreProvider[]): StoreProvider | undefined {
  return (
    entries.find((e) => e.inUse === true) ??
    entries.find((e) => !e.accountId || e.accountId === "local") ??
    entries[0]
  );
}

/**
 * One machine's readings from Cloudroom's store, shaped as `usageLimits` answers. Null when the
 * store doesn't list the machine. Null host: the machine Cloudroom runs on.
 */
export function readingsFromStore(
  snapshot: StoreSnapshot,
  hostId: string | null,
): Record<string, unknown> | null {
  const machines = Array.isArray(snapshot.machines) ? snapshot.machines : [];
  const real = machines.filter(
    (m) => typeof m.id === "string" && !m.id.startsWith("source:"),
  );
  const machine =
    hostId === null
      ? (real.find((m) => m.primary) ?? null)
      : (real.find((m) => m.id === hostId) ?? null);
  if (!machine) return null;
  const byProvider = new Map<string, StoreProvider[]>();
  for (const p of machine.providers ?? []) {
    if (typeof p.providerId !== "string" || !p.providerId) continue;
    byProvider.set(p.providerId, [...(byProvider.get(p.providerId) ?? []), p]);
  }
  const out: Record<string, unknown> = {};
  for (const [providerId, entries] of byProvider) {
    const usage = pickEntry(entries)?.usage;
    if (!usage) continue; // the provider reports no usage at all
    if (usage.status === "ok") {
      out[providerId] = {
        status: "ok",
        accountEmail: usage.accountEmail ?? null,
        windows: (usage.windows ?? []).map(windowFromStore),
      };
    } else if (usage.status === "error") {
      out[providerId] = {
        status: "error",
        message: usage.message ?? "usage could not be read",
      };
    } else if (usage.status) {
      out[providerId] = { status: usage.status };
    }
  }
  return out;
}

export class UsageSource {
  private store: { at: number; snapshot: StoreSnapshot | null } | null = null;
  /** Where the last answer came from, for the status page and tests. */
  lastSource: "cloudroom" | "direct" | null = null;

  constructor(private deps: UsageSourceDeps) {}

  private async snapshot(): Promise<StoreSnapshot | null> {
    const now = this.deps.now();
    if (this.store && now - this.store.at < STORE_REUSE_MS)
      return this.store.snapshot;
    let snapshot: StoreSnapshot | null = null;
    try {
      snapshot = await this.deps.readStore();
    } catch {
      snapshot = null;
    }
    this.store = { at: now, snapshot };
    return snapshot;
  }

  /** Readings for one machine (null: the one Cloudroom runs on), optionally one provider. */
  async read(
    hostId: string | null,
    providerId?: string,
  ): Promise<Record<string, QuotaReading>> {
    const snapshot = await this.snapshot();
    const fromStore = snapshot ? readingsFromStore(snapshot, hostId) : null;
    let raw: Record<string, unknown>;
    if (fromStore && (!providerId || providerId in fromStore)) {
      this.lastSource = "cloudroom";
      raw = providerId ? { [providerId]: fromStore[providerId] } : fromStore;
    } else {
      this.lastSource = "direct";
      raw = (await this.deps.askDirect(hostId, providerId)) ?? {};
    }
    return Object.fromEntries(
      Object.entries(raw).map(([id, entry]) => [
        id,
        readingFromUsageLimits(entry),
      ]),
    );
  }
}
