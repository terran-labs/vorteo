import { describe, expect, it } from "vitest";
import type { AccountOrder } from "@getpaseo/protocol/account-order";
import type { AccountOrderTurnOptions } from "./owner-send.js";
import { readAccountOrderStatus } from "./status.js";

const NOW = Date.parse("2026-12-09T20:00:00.000Z");
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const MODEL = "claude-opus-5-5";
/**
 * A Claude account as Settings connects it: a web sign-in with its own config folder on
 * Anthropic's address and no `installationAccountId`, which connected accounts never carry.
 */
function connected(label: string) {
  return {
    extends: "claude",
    label,
    env: {
      VORTEO_CLAUDE_SIGN_IN: "full",
      CLAUDE_CONFIG_DIR: `/tmp/fixture/${label}`,
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
    },
  };
}

const settings = {
  providers: {
    "claude-home": connected("Home"),
    "claude-endgame": connected("Endgame"),
    "claude-spare": connected("Spare"),
    "claude-studio": connected("Studio"),
    "claude-token": { ...connected("Token"), env: { CLAUDE_CONFIG_DIR: "/tmp/fixture/token" } },
    codex: { label: "Codex" },
  },
};
const ACCOUNTS = Object.keys(settings.providers);

function measured(providerId: string, remainingPct: number, resetsAt: string) {
  return {
    providerId,
    displayName: providerId,
    status: "available",
    planLabel: "Max 20x",
    fetchedAt: at(-1),
    windows: [{ id: "weekly", label: "Weekly", remainingPct, resetsAt }],
    details: [{ id: "extra_usage", label: "Extra usage", value: "Disabled" }],
  };
}

const usage = {
  fetchedAt: at(-1),
  providers: [
    measured("claude-home", 34, at(20 * 60)),
    measured("claude-endgame", 80, at(30 * 60)),
    measured("claude-spare", 1, at(10)),
    measured("claude-studio", 62, at(40 * 60)),
  ],
};

function snapshot(provider: string, models: string[]) {
  return { provider, enabled: true, status: "ready", models: models.map((id) => ({ id })) };
}

function thread(id: string, provider: string, leftSpareUntil?: string) {
  return {
    id,
    provider,
    cwd: "/tmp/fixture/workspace",
    lifecycle: "idle",
    runtimeInfo: { model: MODEL },
    config: { model: MODEL },
    profileSwitches: leftSpareUntil
      ? [
          {
            marker: { reason: "auto", from: { provider: "claude-spare" }, to: { provider } },
            accountOrderReturnAfter: leftSpareUntil,
          },
        ]
      : [],
  };
}

function options(order: AccountOrder, readings = usage): AccountOrderTurnOptions {
  return {
    store: { read: async () => ({ kind: "stored", order, revision: 3 }) },
    getSettings: () => settings,
    readUsage: () => readings,
    readProviders: async () => [
      snapshot("claude-home", [MODEL]),
      snapshot("claude-endgame", ["another-model"]),
      snapshot("claude-spare", [MODEL]),
      snapshot("claude-studio", [MODEL]),
      snapshot("claude-token", [MODEL]),
      snapshot("codex", ["gpt"]),
    ],
    switchDependencies: {
      agentManager: {
        listAgents: () => [
          thread("a", "claude-home"),
          thread("b", "claude-home", at(10)),
          { ...thread("c", "claude-studio"), internal: true },
        ],
        isAccountQuotaAllowed: async () => ({ allowed: true }),
      },
    },
    now: () => NOW,
  } as unknown as AccountOrderTurnOptions;
}

const order: AccountOrder = {
  version: 1,
  enabled: true,
  afterLast: "wait",
  // Rows name local providers, as the Settings order source produces them.
  rows: [...ACCOUNTS, "claude-gone"].map((account) => ({ account })),
};

describe("account order status", () => {
  it("judges each row with the move rule's reasons and names now and next", async () => {
    const status = await readAccountOrderStatus(options(order));
    expect(status.enabled).toBe(true);
    expect(status.model).toBe(MODEL);
    expect(
      status.rows.map(({ providerId, movable, eligible, reason }) => [
        providerId,
        movable,
        eligible,
        reason,
      ]),
    ).toEqual([
      ["claude-home", true, true, "room"],
      ["claude-endgame", true, false, "model"],
      ["claude-spare", true, false, "resets-soon"],
      ["claude-studio", true, true, "room"],
      ["claude-token", false, false, "unsupported"],
      ["codex", false, false, "unsupported"],
      ["claude-gone", false, false, "missing"],
    ]);
    expect(status.now).toBe("claude-home");
    // Endgame and Spare come first in the order but the mover skips them.
    expect(status.next).toBe("claude-studio");
    const spare = status.rows[2]!;
    expect(spare).toMatchObject({ remainingPct: 1, resetsAt: at(10), heldOff: 1 });
    // Internal threads are not ordinary threads and are not counted.
    expect(status.rows.map(({ threads }) => threads)).toEqual([2, 0, 0, 0, 0, 0, 0]);
  });

  it("names a row held back by the floor its owner set", async () => {
    const floored = options(order);
    floored.getSettings = () =>
      ({
        providers: {
          ...settings.providers,
          "claude-home": { ...connected("Home"), moveOnAtPct: 40 },
        },
      }) as never;
    const home = (await readAccountOrderStatus(floored)).rows[0]!;
    expect(home).toMatchObject({ eligible: false, reason: "floor", floorPct: 40 });
  });

  it("counts accounts that would take a thread on a model no account lists any more", async () => {
    const retired = options(order);
    retired.readProviders = async () =>
      ACCOUNTS.map((id) => snapshot(id, ["another-model"])) as never;
    const status = await readAccountOrderStatus(retired);
    expect(status.model).toBe(MODEL);
    expect(
      status.rows.filter(({ eligible }) => eligible).map(({ providerId }) => providerId),
    ).toEqual(["claude-home", "claude-endgame", "claude-studio"]);
  });

  it("judges rows for a requested model and reports an order that is off", async () => {
    const status = await readAccountOrderStatus(options({ ...order, enabled: false }), "other");
    expect(status.enabled).toBe(false);
    expect(status.model).toBe("other");
    expect(status.rows.filter((row) => row.movable).map(({ reason }) => reason)).toEqual([
      "model",
      "model",
      "model",
      "model",
    ]);
    expect(status.now).toBeNull();
    expect(status.next).toBeNull();
  });

  it("takes a Max reading silent on extra usage, and names a confirmed plan or extra usage", async () => {
    const studio = (
      planLabel: string,
      details: { id: string; label: string; value: string }[],
    ) => ({
      ...usage,
      providers: usage.providers.map((entry) =>
        entry.providerId === "claude-studio"
          ? Object.assign({}, entry, { planLabel, details })
          : entry,
      ),
    });
    const judged = async (readings: typeof usage) => {
      const row = (await readAccountOrderStatus(options(order, readings))).rows.find(
        (entry) => entry.providerId === "claude-studio",
      );
      return row?.routeCause ? `${row.reason}: ${row.routeCause}` : row?.reason;
    };
    // A Max plan whose reading does not say whether extra usage is on takes a thread.
    expect(await judged(studio("Max 20x", []))).toBe("room");
    // A reading that shows another plan, or extra usage on, is a confirmed skip, and the row
    // names that cause from the same reading.
    expect(await judged(studio("Team", []))).toBe("route: plan");
    expect(
      await judged(
        studio("Max 20x", [{ id: "extra_usage", label: "Extra usage", value: "Enabled" }]),
      ),
    ).toBe("route: extra-usage");
  });
});
