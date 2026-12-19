// With the real `bb.sdk` port: account usage comes from Cloudroom's Provider Usage plugin, and
// `bb.sdk.system.usageLimits` (which asks the provider) is used only when that plugin can't answer.
import { createFakePluginHost } from "@cloudroom-dev/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { sdkPort } from "../../server.js";
import { FakeClock } from "../helpers.js";

const DAY = 86_400_000;

function load(store: "on" | "off") {
  const clock = new FakeClock();
  const calls: { plugin: string[]; direct: number } = { plugin: [], direct: 0 };
  const reset = new Date(clock.t + 3 * DAY).toISOString();
  const host = createFakePluginHost({
    pluginId: "usage-governor",
    sdk: {
      plugins: {
        callRpc: async (args: {
          pluginId: string;
          method: string;
          input: unknown;
          outputSchema: { parse(v: unknown): unknown };
        }) => {
          calls.plugin.push(`${args.pluginId}.${args.method}`);
          if (store === "off")
            throw new Error("Plugin provider-usage is disabled.");
          expect(args.input).toEqual({
            force: false,
            machineIds: null,
            providerId: null,
            maxAgeMs: 300_000,
          });
          return args.outputSchema.parse({
            machines: [
              {
                id: "h1",
                displayName: "rupa",
                primary: true,
                status: "connected",
                error: null,
                providers: [
                  {
                    providerId: "claude-code",
                    usage: {
                      status: "ok",
                      accountEmail: "raaj@x",
                      planLabel: "Max",
                      windows: [
                        {
                          label: "Weekly limit",
                          usedPercent: 30,
                          resetsAt: reset,
                          cost: null,
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          });
        },
      } as never,
      system: {
        usageLimits: () => {
          calls.direct++;
          return {
            "claude-code": {
              status: "ok",
              accountEmail: "raaj@x",
              windows: [
                { label: "Weekly limit", usedPercent: 31, resetsAt: reset },
              ],
            },
          };
        },
      } as never,
    },
  });
  return { port: sdkPort(host.bb, clock), calls };
}

describe("usage from Cloudroom's Provider Usage plugin", () => {
  it("reads the store and never asks the provider while it answers", async () => {
    const { port, calls } = load("on");
    expect(await port.usageLimits(null)).toMatchObject({
      "claude-code": {
        status: "ok",
        account: "raaj@x",
        windows: [{ label: "Weekly limit", usedPercent: 30 }],
      },
    });
    expect(await port.usageLimits(null, "claude-code")).toMatchObject({
      "claude-code": { status: "ok" },
    });
    expect(calls).toEqual({ plugin: ["provider-usage.getUsage"], direct: 0 });
  });

  it("asks through usageLimits when the store is off", async () => {
    const { port, calls } = load("off");
    expect(await port.usageLimits(null)).toMatchObject({
      "claude-code": { status: "ok", windows: [{ usedPercent: 31 }] },
    });
    expect(calls.direct).toBe(1);
  });
});
