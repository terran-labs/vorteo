import { describe, expect, it } from "vitest";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import type { ProviderOverride } from "@getpaseo/protocol/provider-config";
import type { StoredAgentRecord } from "../agent-storage.js";
import {
  accountOrderReservationHold,
  accountOrderTurnAdmits,
  hasAccountOrderCandidate,
  storedView,
  type AccountOrderTurnOptions,
} from "./owner-send.js";
import { readSharedAccountOrder } from "./shared-order.js";
import { KEPT_READING_DETAIL } from "../../../services/quota-fetcher/last-good-readings.js";

// The money boundary: with the thread's own account out, the mover picks the next account in the
// order only when it is a Claude web sign-in on Anthropic's address with a measured Pro or Max
// plan and extra usage off. Every other account, however much room it reports, is never chosen.

const NOW = Date.parse("2026-12-10T20:00:00.000Z");
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const MODEL = "claude-opus-5-5";

/** A Claude account as Settings connects it: no `installationAccountId`. */
function connected(label: string, order: number): ProviderOverride {
  return {
    extends: "claude",
    label,
    order,
    env: { VORTEO_CLAUDE_SIGN_IN: "full", CLAUDE_CONFIG_DIR: `/tmp/fixture/${label}` },
  };
}

interface Destination {
  binding: ProviderOverride;
  planLabel?: string;
  /** Null: the reading does not say, as Claude's usage reply often does not. */
  extraUsage?: string | null;
  /** The owner's strict choice ("only when the reading says extra usage is off"). */
  extraUsageMustBeOff?: boolean;
}

function options(destination: Destination): AccountOrderTurnOptions {
  const config = {
    accountOrderMoves: { enabled: true, afterLast: "wait" },
    usageRollover: {
      nextModel: true,
      gateways: "never",
      extraUsageMustBeOff: destination.extraUsageMustBeOff === true,
    },
    providers: {
      "claude-home": connected("Home", 0),
      "claude-next": destination.binding,
    },
  } as unknown as MutableDaemonConfig;
  const reading = (providerId: string, remainingPct: number, plan: Destination) => ({
    providerId,
    displayName: providerId,
    status: "available" as const,
    planLabel: plan.planLabel ?? "Max 20x",
    fetchedAt: at(-1),
    // Session and weekly both: a return needs every window a refusal could name in the reading.
    windows: [
      { id: "five_hour", label: "Session", remainingPct, resetsAt: at(20 * 60) },
      { id: "weekly", label: "Weekly", remainingPct, resetsAt: at(20 * 60) },
    ],
    details:
      plan.extraUsage === null
        ? []
        : [{ id: "extra_usage", label: "Extra usage", value: plan.extraUsage ?? "Disabled" }],
  });
  return {
    store: { read: async () => readSharedAccountOrder(config) },
    getSettings: () => config,
    readUsage: () => ({
      fetchedAt: at(-1),
      providers: [reading("claude-home", 0, destination), reading("claude-next", 90, destination)],
    }),
    readProviders: async () =>
      ["claude-home", "claude-next"].map((provider) => ({
        provider,
        enabled: true,
        status: "ready",
        models: [{ id: MODEL }],
      })),
    switchDependencies: {
      agentManager: { isAccountQuotaAllowed: async () => ({ allowed: true }) },
    },
    now: () => NOW,
  } as unknown as AccountOrderTurnOptions;
}

/** A thread on Home, which is out; its only possible destination is Next. */
const onHome = {
  id: "thread",
  provider: "claude-home",
  cwd: "/tmp/fixture/workspace",
  config: { model: MODEL },
} as unknown as StoredAgentRecord;
const plain = connected("Next", 0.01);

describe("where a thread may move when its account is out", () => {
  it("moves to the next connected Claude account with a measured plan and extra usage off", async () => {
    expect(await hasAccountOrderCandidate(options({ binding: plain }), onHome)).toBe(true);
  });

  // While checks fail, the usage reader hands out the last good reading with the time it was
  // taken. The order moves on one up to half an hour old, and on an unmarked one only to five.
  it.each([
    ["a reading kept through a failed check, 20 minutes old", true, 20, true],
    ["an ordinary reading that old", false, 20, false],
    ["a kept reading past half an hour", true, 31, false],
  ])("judges %s as room: %s", async (_name, kept, minutes, moves) => {
    const order = options({ binding: plain });
    const usage = order.readUsage()!;
    const next = usage.providers.find(({ providerId }) => providerId === "claude-next")!;
    next.fetchedAt = at(-minutes);
    if (kept)
      next.details = [
        ...(next.details ?? []),
        { id: KEPT_READING_DETAIL, label: "Updates", value: "kept" },
      ];
    order.readUsage = () => usage;
    expect(await hasAccountOrderCandidate(order, onHome)).toBe(moves);
  });

  it("moves to a Pro or Max account whose reading does not say whether extra usage is on", async () => {
    expect(
      await hasAccountOrderCandidate(options({ binding: plain, extraUsage: null }), onHome),
    ).toBe(true);
  });

  it.each<[string, Destination]>([
    [
      "a setup-token sign-in",
      { binding: { ...plain, env: { CLAUDE_CONFIG_DIR: "/tmp/fixture/Next" } } },
    ],
    ["a custom command", { binding: { ...plain, command: ["/opt/fixture/claude"] } }],
    [
      "an address other than Anthropic's",
      {
        binding: {
          ...plain,
          env: { ...plain.env, ANTHROPIC_BASE_URL: "https://proxy.example.test" },
        },
      },
    ],
    ["extra usage on", { binding: plain, extraUsage: "Enabled" }],
    [
      "a reading silent on extra usage while the owner requires it off",
      { binding: plain, extraUsage: null, extraUsageMustBeOff: true },
    ],
    ["a plan other than Pro or Max", { binding: plain, planLabel: "Team" }],
  ])("never moves to %s", async (_name, destination) => {
    expect(await hasAccountOrderCandidate(options(destination), onHome)).toBe(false);
  });
});

// The floor is met in the one check every turn's reservation makes: a turn Vorteo or another
// agent starts is held there, the owner's own is not, and losing the reading releases nothing.
describe("a turn on a connection at its owner's floor", () => {
  it("holds what Vorteo starts, with or without a reading, and never the owner's own words", async () => {
    const order = options({ binding: plain });
    const config = order.getSettings();
    // Home is the last connection in the order, so its floor is kept back.
    Object.assign(config.providers!["claude-home"] as ProviderOverride, {
      moveOnAtPct: 25,
      order: 5,
    });
    order.store.readNow = () => readSharedAccountOrder(config);
    const usage = order.readUsage()!;
    // Home has 20% left, under its floor of 25; Next is out, so nothing can take the thread.
    for (const [index, left] of [20, 0].entries())
      for (const window of usage.providers[index]!.windows ?? []) window.remainingPct = left;
    order.readUsage = () => usage;
    const view = storedView(onHome);
    expect(accountOrderReservationHold(order, view)).toMatchObject({ cause: "floor" });
    expect(accountOrderReservationHold(order, view, "owner")).toBeNull();
    expect(await accountOrderTurnAdmits(order, onHome)).toBe(false);
    // The usage list is emptied for a recheck: the connection is read as it last was.
    order.readUsage = () => null;
    expect(accountOrderReservationHold(order, view)).toMatchObject({ cause: "floor" });
    expect(await accountOrderTurnAdmits(order, onHome)).toBe(false);
    // On an earlier connection the floor is where threads move on, not a reserve: with nothing
    // else to move to, the order lets the thread use it up, and unjudged turns then pass too.
    (config.providers!["claude-home"] as ProviderOverride).order = 0;
    order.readUsage = () => usage;
    // A connection after it that is signed out can take no thread, so Home still counts as last.
    const manager = order.switchDependencies.agentManager;
    Object.assign(manager, { isAccountSignedOut: (id: string) => id === "claude-next" });
    expect(await accountOrderTurnAdmits(order, onHome)).toBe(false);
    Object.assign(manager, { isAccountSignedOut: () => false });
    expect(await accountOrderTurnAdmits(order, onHome)).toBe(true);
    expect(accountOrderReservationHold(order, view)).toBeNull();
    (config.providers!["claude-home"] as ProviderOverride).order = 5;
    // A reading with room ends it.
    for (const window of usage.providers[0]!.windows ?? []) window.remainingPct = 60;
    order.readUsage = () => usage;
    expect(accountOrderReservationHold(order, view)).toBeNull();
    expect(await accountOrderTurnAdmits(order, onHome)).toBe(true);
  });
});

// A thread that left an account at its limit goes back before the recorded reset only on a
// reading that proves the account recovered since (usage-limit/early-reset.ts): an owner's usage
// reset, or a limit lifted early.
describe("returning to an account the thread left earlier", () => {
  /** On Home, refused at its limit; it left Next at `switchedAt`, whose recorded reset is ahead. */
  const leftNext = (switchedAt: string) =>
    ({
      ...onHome,
      config: {
        model: MODEL,
        usageLimitHold: { stoppedAt: at(-2), resetsAt: at(20 * 60), attempts: 0 },
      },
      profileSwitches: [
        {
          switchedAt,
          accountOrderReturnAfter: at(120),
          marker: {
            reason: "auto",
            from: { provider: "claude-next" },
            to: { provider: "claude-home" },
          },
        },
      ],
    }) as unknown as StoredAgentRecord;

  it.each([
    ["goes back on a reading with room taken well after it left", at(-30), true, []],
    [
      "stays away while the reading is under ten minutes newer than its departure",
      at(-5),
      false,
      [[{ account: "Next", reason: "left-earlier" }]],
    ],
    [
      "stays away until the recorded reset when no reading is newer than its departure",
      at(-0.5),
      false,
      [[{ account: "Next", reason: "left-earlier" }]],
    ],
  ])("%s", async (_name, switchedAt, moves, waits) => {
    // A floor asks more of a return: the reading (90% left) must be ten points above it.
    const floored = (moveOnAtPct: number) =>
      hasAccountOrderCandidate(
        options({ binding: { ...plain, moveOnAtPct } as ProviderOverride }),
        leftNext(at(-30)),
      );
    expect(await floored(75)).toBe(true);
    expect(await floored(85)).toBe(false);
    const order = options({ binding: plain });
    const passedOver: unknown[] = [];
    Object.assign(order.switchDependencies, {
      logger: { info: (fields: { passedOver: unknown }) => passedOver.push(fields.passedOver) },
    });
    expect(await hasAccountOrderCandidate(order, leftNext(switchedAt))).toBe(moves);
    expect(passedOver).toEqual(waits);
  });
});

// Every provider family moves between its own accounts by the same rule, with nothing written
// for it: the destination is an account of the thread's family, not a gateway, whose fresh reading
// shows room for the thread's model. A move outside Claude starts a new session from a summary,
// so it waits until the provider has refused the thread at its usage limit.
const GEMINI = "gemini-test";
interface Window {
  id: string;
  remainingPct: number;
  antigravityModelGroup?: string;
}
const gemini = (remainingPct: number): Window => ({
  id: "gemini-5h",
  remainingPct,
  antigravityModelGroup: "gemini",
});
// The pool for other vendors' models through the same account, used up.
const thirdPartyOut: Window = {
  id: "3p-5h",
  remainingPct: 0,
  antigravityModelGroup: "third_party",
};

function familyOptions(input: {
  next: ProviderOverride;
  home?: Window[];
  /** null: the destination has no usage reading. */
  nextReading?: Window[] | null;
}): AccountOrderTurnOptions {
  const config = {
    accountOrderMoves: { enabled: true, afterLast: "wait" },
    providers: {
      "google-home": { extends: "antigravity", label: "Home", order: 0 },
      next: input.next,
    },
  } as unknown as MutableDaemonConfig;
  const reading = (providerId: string, windows: Window[]) => ({
    providerId,
    displayName: providerId,
    status: "available" as const,
    fetchedAt: at(-1),
    windows: windows.map((window) => ({ ...window, label: window.id, resetsAt: at(5 * 60) })),
  });
  const nextReading =
    input.nextReading === undefined ? [gemini(80), thirdPartyOut] : input.nextReading;
  return {
    store: { read: async () => readSharedAccountOrder(config) },
    getSettings: () => config,
    readUsage: () => ({
      fetchedAt: at(-1),
      providers: [
        reading("google-home", input.home ?? [gemini(0)]),
        ...(nextReading ? [reading("next", nextReading)] : []),
      ],
    }),
    readProviders: async () =>
      ["google-home", "next"].map((provider) => ({
        provider,
        enabled: true,
        status: "ready",
        models: [{ id: GEMINI }, { id: MODEL }],
      })),
    switchDependencies: {
      agentManager: { isAccountQuotaAllowed: async () => ({ allowed: true }) },
    },
    now: () => NOW,
  } as unknown as AccountOrderTurnOptions;
}

/** A thread on Home that its provider refused at a usage limit five minutes ago. */
const onGoogleHome = {
  id: "thread",
  provider: "google-home",
  cwd: "/tmp/fixture/workspace",
  config: { model: GEMINI, usageLimitHold: { stoppedAt: at(-5), attempts: 0 } },
} as unknown as StoredAgentRecord;
const sibling: ProviderOverride = { extends: "antigravity", label: "Next", order: 0.01 };

describe("where a thread of another provider family may move when its account is out", () => {
  it("moves to the next account of its own family whose reading shows room for its model", async () => {
    // The destination's pool for other vendors' models is used up; the thread's own is not.
    expect(await hasAccountOrderCandidate(familyOptions({ next: sibling }), onGoogleHome)).toBe(
      true,
    );
  });

  it.each<[string, Parameters<typeof familyOptions>[0]]>([
    ["onto a gateway", { next: { ...sibling, gateway: { id: "next" } } as ProviderOverride }],
    [
      "onto an account of another family",
      { next: plain, nextReading: [{ id: "weekly", remainingPct: 90 }] },
    ],
    ["onto an account with no usage reading", { next: sibling, nextReading: null }],
    [
      "onto an account whose own pool for the model is out",
      { next: sibling, nextReading: [gemini(0)] },
    ],
  ])("never moves %s", async (_name, input) => {
    expect(await hasAccountOrderCandidate(familyOptions(input), onGoogleHome)).toBe(false);
  });

  it("never moves on a reading alone, before the provider has refused the thread", async () => {
    const unrefused = {
      ...onGoogleHome,
      config: { model: GEMINI },
    } as unknown as StoredAgentRecord;
    expect(await hasAccountOrderCandidate(familyOptions({ next: sibling }), unrefused)).toBe(false);
  });
});
