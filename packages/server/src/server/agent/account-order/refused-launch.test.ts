import { describe, expect, it } from "vitest";
import { withProfileModels, type ProfileLibrary } from "@getpaseo/protocol/agent-profile";
import { ProfileSwitchError } from "../agent-manager.js";
import type { AgentStreamEvent } from "../agent-sdk-types.js";
import type { switchAgentProfileCommand } from "../profile-switch/command.js";
import type { AccountOrderTurnOptions } from "./owner-send.js";
import { readProfileRouteFacts } from "./profile-facts.js";
import {
  createRefusedLaunchRecovery,
  routedLaunchAfterEvent,
  type RoutedLaunch,
} from "./refused-launch.js";

// A new thread on a profile whose first model runs on two accounts of one provider, then falls
// to another provider's model.
// The real facts reader and the real resolver judge synthetic accounts; no provider is started.
const GEMINI = "gemini-4-neon";
const OPUS = "claude-opus-4-6";
const ONE = "antigravity";
const TWO = "antigravity-account-two";
const now = Date.parse("2026-12-10T22:00:00.000Z");
const iso = (minutes: number) => new Date(now + minutes * 60_000).toISOString();

const planner = withProfileModels(
  { id: "shared-profile/antigravity/planner", name: "Planner", provider: "antigravity" },
  [
    { provider: "antigravity", model: GEMINI },
    { provider: "claude", model: OPUS },
  ],
);
const library: ProfileLibrary = {
  version: 2,
  profiles: [planner],
  defaultProfileId: null,
  aliases: {},
};
const settings = {
  providers: {
    [ONE]: { label: "Home" },
    [TWO]: { extends: "antigravity", label: "Studio" },
    "claude-work": { extends: "claude", label: "Work" },
  },
  profileLibrary: library,
};
const catalog = (provider: string, model: string, alias?: string, levels: string[] = []) => ({
  provider,
  status: "ready",
  enabled: true,
  label: provider,
  models: [
    {
      provider,
      id: model,
      label: model,
      ...(alias ? { aliases: [alias] } : {}),
      thinkingOptions: levels.map((id) => ({ id, label: id })),
    },
  ],
});
const claudeWithRoom = {
  providerId: "claude-work",
  displayName: "Work",
  status: "available",
  planLabel: "Max 20x",
  fetchedAt: iso(-1),
  details: [{ id: "extra_usage", label: "Extra usage", value: "Disabled" }],
  windows: [{ id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: iso(600) }],
  balances: [],
  error: null,
};
const launch: RoutedLaunch = { profileId: planner.id, provider: ONE, refused: true };

/**
 * Home refused the thread's first turn, so the daemon holds its stop; neither account of that
 * provider has a usage reading, which is what let the launch start on Home in the first place.
 */
function world(input: {
  stopped: string[];
  low?: boolean;
  moves?: boolean;
  nextModel?: boolean;
  gateways?: "never" | "profile";
  gateway?: "named" | "unnamed";
  /** Both accounts are Claude web sign-ins. */
  claude?: boolean;
  /** A model no account lists any more, though the thread or the profile names it. */
  unlisted?: string;
  /** Every account lists the thread's model under a newer name, with this one as its alias. */
  renamed?: boolean;
  /** The thread runs at Max, and only these accounts offer that level for its model. */
  maxOn?: string[];
  /** Claude Code reports the thread's model by its dated name. */
  dated?: boolean;
  /** Profiles live with the installation coordinator, as on a Host + Dev installation. */
  installation?: boolean;
  /** When the stopped accounts reset, in minutes from now; null when the stop names no reset. */
  resetMinutes?: number | null;
}) {
  const stopped = new Set(input.stopped);
  const destination = input.gateway ? "gateway-account-studio" : "claude-work";
  const profile = withProfileModels(planner, [
    { provider: input.claude ? "claude" : "antigravity", model: GEMINI },
    { provider: input.gateway === "named" ? destination : "claude", model: OPUS },
  ]);
  const installation = { installationId: "installation-1", environment: "host", revision: 3 };
  const usageRollover = { nextModel: input.nextModel ?? true, gateways: input.gateways ?? "never" };

  const agent = {
    id: "thread-1",
    provider: ONE,
    cwd: "/tmp/refused-launch",
    lifecycle: "error",
    pendingPermissions: new Map(),
    profileSwitches: [],
    ...(input.dated ? { runtimeInfo: { model: `${GEMINI}-20261101` } } : {}),
    config: {
      model: GEMINI,
      ...(input.maxOn ? { thinkingOptionId: "max" } : {}),
      usageLimitHold: { stoppedAt: iso(0), resetsAt: iso(108), attempts: 0 },
      profileLaunch: { profile: planner },
    },
  };
  const order = { revision: 1 };
  const options = {
    store: {
      read: async () => ({
        kind: "stored",
        revision: order.revision,
        order: {
          version: 1,
          // "Move threads in this order" governs running threads, never where a launch starts.
          enabled: input.moves ?? false,
          afterLast: "wait",
          rows: [ONE, TWO, destination].map((account) => ({ account })),
        },
      }),
    },
    getSettings: () => {
      const { profileLibrary: _, ...local } = settings;
      const signIn = (name: string) => ({
        extends: "claude",
        env: { VORTEO_CLAUDE_SIGN_IN: "full", CLAUDE_CONFIG_DIR: `/tmp/fixture/${name}` },
      });
      const providers = {
        ...settings.providers,
        ...(input.claude ? { [ONE]: signIn("home"), [TWO]: signIn("studio") } : {}),
        [destination]: { extends: "claude" },
      };
      // An installation daemon's own settings never hold the list; its coordinator does.
      return input.installation
        ? { ...local, usageRollover, providers, sharedProviderPreferences: { installation } }
        : {
            ...local,
            usageRollover,
            providers,
            profileLibrary: { ...library, profiles: [profile] },
          };
    },
    readUsage: () => ({
      fetchedAt: iso(-1),
      providers: input.low
        ? [
            {
              ...claudeWithRoom,
              providerId: TWO,
              windows: [{ ...claudeWithRoom.windows[0], remainingPct: 1, usedPct: 99 }],
            },
          ]
        : [claudeWithRoom, ...(input.claude ? [{ ...claudeWithRoom, providerId: TWO }] : [])],
    }),
    readProviders: async () => {
      const listed = (model: string) => (model === input.unlisted ? "another-model" : model);
      if (input.renamed)
        return [ONE, TWO].map((provider) => catalog(provider, "newer-name", GEMINI));
      return [
        catalog(ONE, listed(GEMINI), undefined, input.maxOn?.includes(ONE) ? ["max"] : ["high"]),
        catalog(TWO, listed(GEMINI), undefined, input.maxOn?.includes(TWO) ? ["max"] : ["high"]),
        catalog(destination, listed(OPUS)),
      ];
    },
    now: () => now,
    switchDependencies: {
      logger: { info() {}, warn() {} },
      installationProfileReader: {
        read: async () => ({ installation, profileLibrary: { ...library, profiles: [profile] } }),
      },
      agentManager: {
        getAgent: () => agent,
        hasInFlightRun: () => false,
        isAccountQuotaAllowed: async (provider: string) =>
          stopped.has(provider)
            ? {
                allowed: false,
                source: "live_stop",
                ...(input.resetMinutes === null
                  ? {}
                  : { resetsAt: iso(input.resetMinutes ?? 108) }),
              }
            : { allowed: true },
      },
    },
  } as unknown as AccountOrderTurnOptions;
  const switches: Parameters<typeof switchAgentProfileCommand>[] = [];
  // The switch command's own contract: its last check is the scope check, and a refusal there
  // comes back as a refused result.
  const switchProfile = (async (...call: Parameters<typeof switchAgentProfileCommand>) => {
    switches.push(call);
    try {
      await call[2]?.validateScope?.({ provider: agent.provider, cwd: agent.cwd });
    } catch (error) {
      if (!(error instanceof ProfileSwitchError)) throw error;
      return { agentId: agent.id, outcome: "refused", refusalCode: error.code };
    }
    return { agentId: agent.id, outcome: "switched" };
  }) as typeof switchAgentProfileCommand;
  const recovery = createRefusedLaunchRecovery(
    options,
    ({ choices, cwd, explicitAccount, excludedAccounts, routableAccounts }) =>
      readProfileRouteFacts({
        options,
        choices,
        cwd,
        explicitAccount,
        excludedAccounts,
        routableAccounts,
      }),
    switchProfile,
  );
  return { recovery, switches, stopped, usageRollover, order };
}

describe("a new thread refused at its usage limit before any work", () => {
  it("continues on the next account of the same provider, on the same model", async () => {
    const { recovery, switches } = world({ stopped: [ONE] });
    const target = await recovery.plan("thread-1", launch);
    expect(target).toEqual({ provider: TWO, model: GEMINI });
    await expect(recovery.move("thread-1", launch, target!)).resolves.toBe(true);
    expect(switches).toHaveLength(1);
    const [, request, switchOptions] = switches[0]!;
    expect(request).toMatchObject({ agentId: "thread-1", provider: TWO, model: GEMINI });
    // The note on the thread names the account it left.
    expect(request.explanation).toContain("Home");
    // An automatic move that keeps the thread's profile and model, and records when the account
    // it left returns.
    expect(switchOptions).toMatchObject({
      actor: { kind: "daemon" },
      accountOrderReturnAfter: iso(108),
      expectedQuotaModel: GEMINI,
    });
  });

  it("finds the model on accounts that list it under a newer name", async () => {
    const { recovery } = world({ stopped: [ONE], renamed: true });
    await expect(recovery.plan("thread-1", launch)).resolves.toEqual({
      provider: TWO,
      model: GEMINI,
    });
  });

  it("passes over an account that lacks the thread's thinking level", async () => {
    const { recovery } = world({ stopped: [ONE], maxOn: [ONE] });
    await expect(recovery.plan("thread-1", launch)).resolves.toBeNull();
  });

  it("does not send a refused launch to a last-resort account", async () => {
    const { recovery } = world({ stopped: [ONE, "claude-work"], low: true });
    await expect(recovery.plan("thread-1", launch)).resolves.toBeNull();
  });

  it("keeps waiting when only another model could run it: a thread never changes model here", async () => {
    const { recovery, switches } = world({ stopped: [ONE, TWO] });
    await expect(recovery.plan("thread-1", launch)).resolves.toBeNull();
    expect(switches).toHaveLength(0);
  });

  it("refuses the move when the route's answer changed before the old session closes", async () => {
    const { recovery, stopped } = world({ stopped: [ONE] });
    const target = await recovery.plan("thread-1", launch);
    stopped.add(TWO);
    await expect(recovery.move("thread-1", launch, target!)).resolves.toBe(false);
  });

  it("leaves a thread alone unless its first turn was the refusal", async () => {
    const { recovery } = world({ stopped: [ONE] });
    await expect(recovery.plan("thread-1", { ...launch, refused: false })).resolves.toBeNull();
    // The owner already moved it: the launch's account is no longer the thread's.
    await expect(recovery.plan("thread-1", { ...launch, provider: TWO })).resolves.toBeNull();
  });
});

describe("a held thread that has no account move", () => {
  it("plans the next model but refuses a changed route before closing the source", async () => {
    const { recovery, stopped } = world({ stopped: [ONE, TWO], moves: true });
    const target = await recovery.planNextModel("thread-1");
    expect(target).toMatchObject({ provider: "claude-work", model: OPUS });
    stopped.add("claude-work");
    await expect(recovery.moveNextModel("thread-1", target!)).resolves.toBe(false);
  });
  it("reads the profile's models from the installation, where an installation keeps them", async () => {
    const { recovery } = world({ stopped: [ONE, TWO], moves: true, installation: true });
    await expect(recovery.planNextModel("thread-1")).resolves.toMatchObject({
      provider: "claude-work",
      model: OPUS,
    });
  });
  it.each([
    { moves: false },
    { moves: true, nextModel: false },
    { moves: true, gateway: "named" },
    { moves: true, gateway: "unnamed", gateways: "profile" },
    { moves: true, unlisted: OPUS },
  ] as const)("waits under %o", async (input) => {
    const { recovery } = world({ stopped: [ONE, TWO], ...input });
    await expect(recovery.planNextModel("thread-1")).resolves.toBeNull();
  });
  it("permits only a listed gateway with explicit rollover permission", async () => {
    const { recovery, usageRollover } = world({
      stopped: [ONE, TWO],
      moves: true,
      gateway: "named",
      gateways: "profile",
    });
    const target = await recovery.planNextModel("thread-1");
    expect(target).toMatchObject({ provider: "gateway-account-studio", model: OPUS });
    usageRollover.gateways = "never";
    await expect(recovery.moveNextModel("thread-1", target!)).resolves.toBe(false);
  });
});

// While any account that is not pay-per-use
// can run the thread's model now, the next-model move never happens, so a ready subscription
// always beats a gateway. The thread's own account is held; the second subscription is ready.
describe("a ready subscription with the same model beats the next model", () => {
  it.each([
    ["the reset has passed (stop cleared, hold still recorded)", [], 108],
    ["the reset is now", [ONE], 0],
    ["the reset is 1 minute away", [ONE], 1],
    ["the reset is 15 minutes away", [ONE], 15],
    ["the reset is 16 minutes away", [ONE], 16],
    ["the reset is unknown", [ONE], null],
  ] as const)("%s", async (_label, stopped, resetMinutes) => {
    const { recovery } = world({
      stopped: [...stopped],
      resetMinutes,
      moves: true,
      gateway: "named",
      gateways: "profile",
    });
    await expect(recovery.planNextModel("thread-1")).resolves.toBeNull();
  });

  it("holds for a model no account lists any more, which the thread keeps", async () => {
    const { recovery } = world({ stopped: [ONE], moves: true, claude: true, unlisted: GEMINI });
    await expect(recovery.planNextModel("thread-1")).resolves.toBeNull();
  });

  it.each([
    ["", {}],
    [", also under the model's dated name", { claude: true, dated: true }],
  ])(
    "moves on when the only account with room lacks the thread's thinking level%s",
    async (_label, input) => {
      const { recovery } = world({ stopped: [ONE], moves: true, maxOn: [ONE], ...input });
      await expect(recovery.planNextModel("thread-1")).resolves.toMatchObject({ model: OPUS });
    },
  );

  it("holds when the thread's own account has room, though no account lists its level", async () => {
    const { recovery } = world({ stopped: [], moves: true, maxOn: [] });
    await expect(recovery.planNextModel("thread-1")).resolves.toBeNull();
  });

  it("moves to the next model only once no subscription can run the current one", async () => {
    const { recovery, stopped } = world({
      stopped: [ONE, TWO],
      moves: true,
      gateway: "named",
      gateways: "profile",
    });
    const target = await recovery.planNextModel("thread-1");
    expect(target).toMatchObject({ provider: "gateway-account-studio", model: OPUS });
    // The second account comes back before the switch commits: the check at commit refuses.
    stopped.delete(TWO);
    await expect(recovery.moveNextModel("thread-1", target!)).resolves.toBe(false);
  });
});

// An order the owner changed while the move was
// planned refuses the move, even when the same destination would still win; the next pass plans
// again on the new order, as ordinary account moves do.
it("refuses a next-model move when the order changed before the commit point", async () => {
  const { recovery, order } = world({ stopped: [ONE, TWO], moves: true });
  const target = await recovery.planNextModel("thread-1");
  expect(target).toMatchObject({ provider: "claude-work", model: OPUS });
  order.revision = 2;
  await expect(recovery.moveNextModel("thread-1", target!)).resolves.toBe(false);
  await expect(recovery.planNextModel("thread-1")).resolves.toMatchObject({
    provider: "claude-work",
  });
});

describe("what a turn's end leaves of a routed launch", () => {
  const routed: RoutedLaunch = { ...launch, refused: false };
  const failed = (event: Record<string, unknown>) =>
    ({ type: "turn_failed", provider: ONE, error: "Individual quota reached.", ...event }) as never;
  it.each<[string, AgentStreamEvent, RoutedLaunch | null]>([
    [
      "a quota refusal before any work keeps it, refused",
      failed({ code: "quota_exhausted", usageLimit: { unproductive: true } }),
      launch,
    ],
    [
      "a quota stop after work makes it an ordinary thread",
      failed({ code: "quota_exhausted", usageLimit: {} }),
      null,
    ],
    ["another failure makes it an ordinary thread", failed({ code: "provider_unavailable" }), null],
    ["a completed turn makes it an ordinary thread", { type: "turn_completed" } as never, null],
    ["a stopped turn makes it an ordinary thread", { type: "turn_canceled" } as never, null],
    ["an event inside the turn changes nothing", { type: "turn_started" } as never, routed],
  ])("%s", (_label, event, expected) => {
    expect(routedLaunchAfterEvent(routed, event)).toEqual(expected);
  });
});
