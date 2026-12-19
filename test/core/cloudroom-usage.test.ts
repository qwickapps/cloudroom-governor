// Raaj, Dec 19: usage checks kept getting paused. Cloudroom reads Claude usage itself (its usage
// box, Accounts and Director plugins), and Optimus asked again on top. Optimus now reads
// Cloudroom's own usage store and asks the provider only when that store can't be read.
import { describe, expect, it } from "vitest";
import {
  readingsFromStore,
  STORE_REUSE_MS,
  UsageSource,
  windowFromStore,
  type StoreSnapshot,
} from "../../src/core/cloudroom-usage.js";
import type { QuotaReading } from "../../src/core/quota.js";
import { updateSettings } from "../../src/core/settings.js";
import { setup } from "../helpers.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (t: number) => new Date(t).toISOString();

function snapshotAt(
  t: number,
  claude: { five: number; week: number; fable?: number },
): StoreSnapshot {
  return {
    machines: [
      {
        id: "source:pool",
        providers: [
          {
            providerId: "claude-code",
            usage: { status: "ok", accountEmail: "pool@x", windows: [] },
          },
        ],
      },
      {
        id: "host-main",
        primary: true,
        status: "connected",
        providers: [
          {
            providerId: "claude-code",
            usage: {
              status: "ok",
              accountEmail: "raaj@x",
              windows: [
                {
                  label: "Five-hour limit",
                  usedPercent: claude.five,
                  resetsAt: at(t + 2 * HOUR),
                },
                {
                  label: "Weekly limit",
                  usedPercent: claude.week,
                  resetsAt: at(t + 3 * DAY),
                },
                ...(claude.fable === undefined
                  ? []
                  : [
                      {
                        label: "Weekly · Fable",
                        usedPercent: claude.fable,
                        resetsAt: at(t + 3 * DAY),
                      },
                    ]),
              ],
            },
          },
          {
            providerId: "codex",
            usage: {
              status: "error",
              message: "Codex usage could not be read.",
            },
          },
          { providerId: "opencode", usage: null },
        ],
      },
      {
        id: "host-mini",
        status: "connected",
        providers: [
          {
            providerId: "claude-code",
            accountId: "acc-2",
            inUse: false,
            usage: { status: "ok", accountEmail: "other@x", windows: [] },
          },
          {
            providerId: "claude-code",
            accountId: "acc-1",
            inUse: true,
            usage: {
              status: "ok",
              accountEmail: "raaj@x",
              windows: [
                {
                  label: "Weekly limit",
                  usedPercent: 10,
                  resetsAt: at(t + DAY),
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

describe("Cloudroom's usage store", () => {
  it("keeps the provider check names for windows, so a window carries on however it was read", () => {
    expect(
      windowFromStore({
        label: "Five-hour limit",
        usedPercent: 3,
        resetsAt: null,
      }),
    ).toMatchObject({ label: "Current session", model: null });
    expect(
      windowFromStore({
        label: "Weekly · Fable",
        usedPercent: 3,
        resetsAt: null,
      }),
    ).toMatchObject({ label: "Fable", model: "fable" });
    expect(
      windowFromStore({
        label: "Weekly limit",
        usedPercent: 3,
        resetsAt: null,
      }),
    ).toMatchObject({ label: "Weekly limit", model: null });
  });

  it("reads the server's machine as the primary one, another machine by id, and the account in use there", () => {
    const t = Date.UTC(2026, 11, 19);
    const main = readingsFromStore(
      snapshotAt(t, { five: 20, week: 40, fable: 70 }),
      null,
    )!;
    expect(Object.keys(main).sort()).toEqual(["claude-code", "codex"]);
    expect(main["claude-code"]).toMatchObject({
      status: "ok",
      accountEmail: "raaj@x",
    });
    expect(main.codex).toEqual({
      status: "error",
      message: "Codex usage could not be read.",
    });
    const mini = readingsFromStore(
      snapshotAt(t, { five: 1, week: 1 }),
      "host-mini",
    )!;
    expect(mini["claude-code"]).toMatchObject({
      accountEmail: "raaj@x",
      windows: [{ usedPercent: 10 }],
    });
    expect(
      readingsFromStore(snapshotAt(t, { five: 1, week: 1 }), "host-gone"),
    ).toBeNull();
    // A store without a primary machine doesn't stand in for the server's own.
    expect(
      readingsFromStore(
        { machines: [{ id: "source:pool", providers: [] }] },
        null,
      ),
    ).toBeNull();
  });

  it("reads the store once for a whole round and never asks the provider while the store answers", async () => {
    let t = Date.UTC(2026, 11, 19);
    let storeReads = 0;
    const asked: (string | null)[] = [];
    const source = new UsageSource({
      now: () => t,
      readStore: async () => {
        storeReads++;
        return snapshotAt(t, { five: 20, week: 40, fable: 70 });
      },
      askDirect: async (host) => {
        asked.push(host);
        return {};
      },
    });
    const main = await source.read(null);
    await source.read("host-mini");
    await source.read(null, "claude-code");
    expect(storeReads).toBe(1);
    expect(asked).toEqual([]);
    expect(source.lastSource).toBe("cloudroom");
    const claude = main["claude-code"] as Extract<
      QuotaReading,
      { status: "ok" }
    >;
    expect(claude.account).toBe("raaj@x");
    expect(
      claude.windows.map((w) => [w.label, w.usedPercent, w.model]),
    ).toEqual([
      ["Current session", 20, null],
      ["Weekly limit", 40, null],
      ["Fable", 70, "fable"],
    ]);
    t += STORE_REUSE_MS;
    await source.read(null);
    expect(storeReads).toBe(2);
  });

  it("asks through Cloudroom only when the store is off or lacks the machine or provider", async () => {
    const t = Date.UTC(2026, 11, 19);
    let storeOn = false;
    const asked: [string | null, string | undefined][] = [];
    const source = new UsageSource({
      now: () => t,
      readStore: async () => {
        if (!storeOn) throw new Error("plugin provider-usage is not enabled");
        return snapshotAt(t, { five: 1, week: 1 });
      },
      askDirect: async (host, provider) => {
        asked.push([host, provider]);
        return {
          "claude-code": {
            status: "ok",
            accountEmail: "raaj@x",
            windows: [
              { label: "Weekly limit", usedPercent: 9, resetsAt: at(t + DAY) },
            ],
          },
        };
      },
    });
    expect(await source.read(null)).toMatchObject({
      "claude-code": { status: "ok", windows: [{ usedPercent: 9 }] },
    });
    expect(source.lastSource).toBe("direct");
    storeOn = true;
    const later = new UsageSource({
      now: () => t,
      readStore: async () => snapshotAt(t, { five: 1, week: 1 }),
      askDirect: async (h, p) => (asked.push([h, p]), {}),
    });
    await later.read("host-new");
    await later.read(null, "antigravity");
    expect(asked).toEqual([
      [null, undefined],
      ["host-new", undefined],
      [null, "antigravity"],
    ]);
  });
});

describe("a reading that repeats until Cloudroom reads again", () => {
  it("works out pace and spend over the time since the reading last changed", async () => {
    const { core, cloud, clock } = setup();
    updateSettings(core.db, { quota_poll_ms: 60_000 });
    const reset = clock.t + 4 * DAY;
    const read = (used: number): QuotaReading => ({
      status: "ok",
      windows: [{ label: "7d", usedPercent: used, resetsAt: reset }],
      account: null,
    });
    cloud.quota.set("claude-code", read(10));
    await core.pollQuotas(clock.t, undefined, true);
    const changedAt = (core as unknown as { changedAt: Map<string, number> })
      .changedAt;
    const first = changedAt.get("claude-code");
    expect(first).toBe(clock.t);
    // The same reading handed back for 20 minutes is no news.
    for (let i = 0; i < 4; i++) {
      clock.advance(5 * 60_000);
      await core.pollQuotas(clock.t, undefined, true);
    }
    expect(changedAt.get("claude-code")).toBe(first);
    // A new reading is.
    clock.advance(5 * 60_000);
    cloud.quota.set("claude-code", read(12));
    await core.pollQuotas(clock.t, undefined, true);
    expect(changedAt.get("claude-code")).toBe(clock.t);
  });
});
