import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createTestAgentClient } from "../../test-utils/fake-agent-client.js";
import { createProviderSnapshotManagerStub } from "../../test-utils/session-stubs.js";
import { AgentManager } from "../agent-manager.js";
import { AgentStorage } from "../agent-storage.js";
import { createAgentCommand, type CreateAgentCommandDependencies } from "./create.js";
import {
  withProfileModels,
  type AgentProfile,
  type ProfileLibrary,
} from "@getpaseo/protocol/agent-profile";
import type { AgentClient, AgentSession, AgentSessionConfig } from "../agent-sdk-types.js";
import type { ProviderUsageListResult } from "../../../services/quota-fetcher/service.js";
import { readProfileRouteFacts, type OtherPayerPolicy } from "../account-order/profile-facts.js";
import type { AccountOrderTurnOptions } from "../account-order/owner-send.js";
import type { AccountOrderReading } from "../account-order/shared-order.js";
import {
  ProfileRouteHoldError,
  describeHold,
  routeNewThreadProfile,
} from "./profile-route-launch.js";
import { ProfileLaunchError } from "./profile.js";
import { projectLibraryToProviders } from "../../execution-installation/profiles/library.js";
import { launchDelegationOff } from "../worker-limit.js";
import { WorkerSpreadLedger, spreadWorkerLaunch } from "./worker-spread.js";
import { pickWorkerAccount } from "../account-pool/worker-account.js";

vi.mock("../providers/claude/chrome-integration.js", () => ({
  isClaudeChromeBridgeInstalled: () => true,
}));

// Demo for step 5c: a NEW thread on a two-model profile, through the real facts reader and the
// real resolver, with synthetic accounts, catalogs and usage readings. No provider is started.
const OPUS = "claude-opus-4-6";
const SONNET = "claude-sonnet-4-6";
const LABELS: Record<string, string> = { [OPUS]: "Opus", [SONNET]: "Sonnet", astra: "Astra" };
const now = Date.parse("2026-12-10T22:00:00.000Z");
const iso = (minutes: number) => new Date(now + minutes * 60_000).toISOString();

function claudeReading(providerId: string, opusUsed: number, sonnetUsed: number) {
  return {
    providerId,
    displayName: providerId,
    status: "available" as const,
    planLabel: "Max 20x",
    fetchedAt: iso(-1),
    details: [{ id: "extra_usage", label: "Extra usage", value: "Disabled" }],
    windows: [
      {
        id: "weekly-opus",
        label: "Opus",
        claudeModelFamily: "opus" as const,
        usedPct: opusUsed,
        remainingPct: 100 - opusUsed,
        resetsAt: iso(300),
      },
      {
        id: "weekly-sonnet",
        label: "Sonnet",
        claudeModelFamily: "sonnet" as const,
        usedPct: sonnetUsed,
        remainingPct: 100 - sonnetUsed,
        resetsAt: iso(600),
      },
    ],
    balances: [],
    error: null,
  };
}

function codexReading(providerId: string, used: number) {
  return {
    providerId,
    displayName: providerId,
    status: "available" as const,
    planLabel: "pro",
    fetchedAt: iso(-1),
    details: [],
    windows: [
      { id: "primary", label: "5h", usedPct: used, remainingPct: 100 - used, resetsAt: iso(120) },
    ],
    balances: [],
    error: null,
  };
}

function entry(provider: string, models: string[], status = "ready") {
  return {
    provider,
    status,
    enabled: true,
    label: provider,
    models: models.map((id) => ({ provider, id, label: LABELS[id] ?? id })),
  };
}

function world(input: {
  /** The owner's order rows. The real store always has an order (readSharedAccountOrder). */
  order: string[];
  /** "Move in order"; it governs only automatic moves of running threads, never routing. */
  movesOn?: boolean;
  providers: ReturnType<typeof entry>[];
  /** null: the usage cache is empty, as in the first minute after a restart. */
  readings: unknown[] | null;
  overrides?: Record<string, unknown>;
  /** Accounts this Host does not have at all. */
  without?: string[];
}): AccountOrderTurnOptions {
  const configured: Record<string, unknown> = {
    "claude-work": { extends: "claude", label: "Work" },
    "claude-home": { extends: "claude", label: "Home" },
    "codex-work": { extends: "codex", label: "Codex" },
    "gateway-account-studio": { extends: "claude", label: "Studio", gateway: { id: "studio" } },
    ...input.overrides,
  };
  const settings = {
    providers: Object.fromEntries(
      Object.entries(configured).filter(([id]) => !input.without?.includes(id)),
    ),
  };
  return {
    store: {
      // Only the shape the real store returns (shared-order.ts AccountOrderReading).
      read: async (): Promise<AccountOrderReading> => ({
        kind: "stored",
        revision: 1,
        order: {
          version: 1,
          enabled: input.movesOn ?? true,
          afterLast: "wait",
          rows: input.order.map((account) => ({ account })),
        },
      }),
    },
    getSettings: () => settings,
    readUsage: () =>
      input.readings === null ? null : { fetchedAt: iso(-1), providers: input.readings },
    readProviders: async () => input.providers,
    switchDependencies: {
      agentManager: { isAccountQuotaAllowed: async () => ({ allowed: true }) },
    },
    now: () => now,
  } as unknown as AccountOrderTurnOptions;
}

const planner = withProfileModels(
  { id: "shared-profile/claude/planner", name: "Planner", provider: "claude" },
  [
    { provider: "claude", model: OPUS, thinkingOptionId: "high" },
    { provider: "claude", model: SONNET, thinkingOptionId: "medium", modeId: "acceptEdits" },
  ],
);
const library: ProfileLibrary = {
  version: 2,
  profiles: [planner],
  defaultProfileId: null,
  aliases: {},
};
const built: AgentSessionConfig = {
  provider: "claude",
  model: OPUS,
  thinkingOptionId: "high",
  cwd: "/tmp/demo",
} as AgentSessionConfig;

async function launch(
  options: AccountOrderTurnOptions,
  profile = planner,
  policy?: OtherPayerPolicy,
  extra: {
    provider?: string;
    accountChosenByOwner?: boolean;
    readFreshUsage?: () => Promise<ProviderUsageListResult | null>;
    deadlineMs?: number;
  } = {},
) {
  const { readFreshUsage, deadlineMs, ...config } = extra;
  return routeNewThreadProfile({
    config: { profileId: profile.id, ...config },
    built: { ...built, model: profileModelsModel(profile) },
    settings: {
      ...(options.getSettings() as object),
      profileLibrary: { ...library, profiles: [profile] },
    } as never,
    readFacts: async ({ choices, cwd, explicitAccount }) => ({
      ...(await readProfileRouteFacts({
        options,
        choices,
        cwd,
        policy,
        explicitAccount,
        readFreshUsage,
        deadlineMs,
      })),
      timeZone: "America/Los_Angeles",
    }),
  });
}
function profileModelsModel(profile: typeof planner) {
  return profile.model;
}

describe("step 5c demo: a new thread on a two-model profile", () => {
  it("runs the second model when no account in the order can run the first", async () => {
    const options = world({
      order: ["claude-work", "claude-home"],
      providers: [entry("claude-work", [OPUS, SONNET]), entry("claude-home", [OPUS, SONNET])],
      readings: [claudeReading("claude-work", 100, 30), claudeReading("claude-home", 100, 10)],
    });
    const config = await launch(options);
    expect(config).toMatchObject({
      provider: "claude-work",
      model: SONNET,
      thinkingOptionId: "medium",
      modeId: "acceptEdits",
    });
  });

  it("keeps the first model, on the next account in order, while any account can run it", async () => {
    const options = world({
      order: ["claude-work", "claude-home"],
      providers: [entry("claude-work", [OPUS, SONNET]), entry("claude-home", [OPUS, SONNET])],
      readings: [claudeReading("claude-work", 100, 30), claudeReading("claude-home", 40, 10)],
    });
    const config = await launch(options);
    expect(config).toMatchObject({
      provider: "claude-home",
      model: OPUS,
      thinkingOptionId: "high",
    });
  });

  it("holds with a reason the owner can read when no account can run any of its models", async () => {
    const options = world({
      order: ["claude-work"],
      providers: [entry("claude-work", [OPUS, SONNET])],
      readings: [claudeReading("claude-work", 100, 100)],
    });
    const error = await launch(options).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProfileLaunchError);
    expect((error as Error).message).toBe(
      "No account can run Planner right now. Opus: Work is out. Sonnet: Work is out. Earliest reset: 7:00 pm.",
    );
    // The machine facts stay on the error.
    expect((error as ProfileRouteHoldError).hold).toMatchObject({
      reason: "no-route",
      earliestResetAt: "2026-12-11T03:00:00.000Z",
      models: [
        { model: OPUS, accounts: [{ account: "claude-work", reason: "out" }] },
        { model: SONNET, accounts: [{ account: "claude-work", reason: "out" }] },
      ],
    });
  });
});

describe("the wall between profiles and the account-order mover", () => {
  it("places a new thread on a Codex account for a profile naming a Codex model", async () => {
    const codexFirst = withProfileModels(
      { id: "shared-profile/codex/reviewer", name: "Reviewer", provider: "codex" },
      [
        { provider: "codex", model: "astra" },
        { provider: "claude", model: SONNET },
      ],
    );
    const options = world({
      order: ["claude-work", "codex-work"],
      providers: [entry("claude-work", [OPUS, SONNET]), entry("codex-work", ["astra"])],
      readings: [claudeReading("claude-work", 10, 10), codexReading("codex-work", 20)],
    });
    const config = await launch(options, codexFirst, "quota-gate");
    expect(config).toMatchObject({ provider: "codex-work", model: "astra" });
    // Under "pinned-only" the unpinned Codex account is skipped and the Claude model runs.
    const pinnedOnly = await launch(options, codexFirst, "pinned-only");
    expect(pinnedOnly).toMatchObject({ provider: "claude-work", model: SONNET });
  });

  it("never picks a gateway the profile does not name, and runs one it names", async () => {
    const unnamed = world({
      order: ["gateway-account-studio", "claude-work"],
      // A subscription offers Opus too, so the gateway first in the order is not used for it.
      providers: [entry("gateway-account-studio", [OPUS]), entry("claude-work", [OPUS, SONNET])],
      readings: [claudeReading("claude-work", 0, 10)],
    });
    expect(await launch(unnamed)).toMatchObject({ provider: "claude-work", model: OPUS });

    const named = withProfileModels(
      { id: "shared-profile/claude/studio", name: "Studio", provider: "claude" },
      [
        { provider: "gateway-account-studio", model: OPUS },
        { provider: "claude", model: SONNET },
      ],
    );
    expect(await launch(unnamed, named)).toMatchObject({
      provider: "gateway-account-studio",
      model: OPUS,
    });
  });
});

describe("the hold message the owner reads", () => {
  it("groups accounts with the same reason and uses the catalog's labels", async () => {
    const options = world({
      order: ["claude-work", "claude-home"],
      providers: [entry("claude-work", [OPUS, SONNET]), entry("claude-home", [OPUS])],
      readings: [claudeReading("claude-work", 100, 100), claudeReading("claude-home", 100, 10)],
    });
    const message = await launch(options).catch((error: unknown) => (error as Error).message);
    expect(message).toBe(
      "No account can run Planner right now. Opus: Work and Home are out. Sonnet: Work is out. Earliest reset: 7:00 pm.",
    );
  });

  it("names a reset on another day by its weekday, in the owner's time zone", () => {
    const text = describeHold(
      planner,
      {
        kind: "hold",
        reason: "no-route",
        earliestResetAt: "2026-12-12T03:00:00.000Z",
        models: [{ model: OPUS, offered: false, accounts: [] }],
      },
      { model: (id) => LABELS[id] ?? id, timeZone: "America/Los_Angeles", nowMs: now },
    );
    expect(text).toBe(
      "No account can run Planner right now. Opus: no account offers it. Earliest reset: Fri 7:00 pm.",
    );
  });
});

describe("step 5d demo: a single-model profile follows the account order", () => {
  // A migrated profile stores its model's provider as the provider type (one profile for every
  // account of that type), so the owner's order names the account.
  const deepWork = withProfileModels(
    { id: "shared-profile/claude/deep-work", name: "Deep work", provider: "claude" },
    [{ provider: "claude", model: OPUS, thinkingOptionId: "high" }],
  );
  const both = (homeUsed: number, workUsed: number) =>
    world({
      order: ["claude-home", "claude-work"],
      providers: [entry("claude-home", [OPUS]), entry("claude-work", [OPUS])],
      readings: [
        claudeReading("claude-home", homeUsed, 0),
        claudeReading("claude-work", workUsed, 0),
      ],
    });
  const pickWork = { provider: "claude-work", accountChosenByOwner: true };

  it("starts on the first account in the order with room", async () => {
    const config = await launch(both(10, 10), deepWork);
    expect(config).toMatchObject({
      provider: "claude-home",
      model: OPUS,
      thinkingOptionId: "high",
    });
  });

  it("moves to the next account when the first is out", async () => {
    const config = await launch(both(100, 10), deepWork);
    expect(config).toMatchObject({ provider: "claude-work", model: OPUS });
  });

  it("holds with the readable message when every account is out, with no other model", async () => {
    const error = await launch(both(100, 100), deepWork).catch((caught: unknown) => caught);
    expect((error as Error).message).toBe(
      "No account can run Deep work right now. Opus: Home and Work are out. Earliest reset: 7:00 pm.",
    );
  });

  it("uses the account the owner picked, even when an earlier one in the order has room", async () => {
    const config = await launch(both(10, 10), deepWork, undefined, pickWork);
    expect(config).toMatchObject({ provider: "claude-work", model: OPUS });
  });

  it("holds, naming the picked account, rather than switching to another", async () => {
    const error = await launch(both(10, 100), deepWork, undefined, pickWork).catch(
      (caught: unknown) => caught,
    );
    expect((error as Error).message).toBe(
      "No account can run Deep work right now. Opus: Work is out. Earliest reset: 7:00 pm.",
    );
  });

  it("follows the order when the account was filled in automatically", async () => {
    const config = await launch(both(10, 10), deepWork, undefined, { provider: "claude-work" });
    expect(config.provider).toBe("claude-home");
  });

  it("with moves off, still follows the owner's order rows, not the provider list", async () => {
    // "Move in order" off governs only automatic moves of running threads; a new thread still
    // starts on the first account in the owner's order. The provider snapshot lists the
    // accounts the other way round, so following it would start on Home.
    const options = world({
      order: ["claude-work", "claude-home"],
      movesOn: false,
      providers: [entry("claude-home", [OPUS]), entry("claude-work", [OPUS])],
      readings: [claudeReading("claude-home", 10, 0), claudeReading("claude-work", 10, 0)],
    });
    expect((await launch(options, deepWork)).provider).toBe("claude-work");
  });

  it("never lets the per-launch flag reach the agent's config", async () => {
    const routed = await launch(both(10, 10), deepWork, undefined, pickWork);
    expect("accountChosenByOwner" in routed).toBe(false);
    const unrouted = await routeNewThreadProfile({
      config: pickWork,
      built: { ...built, accountChosenByOwner: true } as AgentSessionConfig,
      settings: undefined,
      readFacts: undefined,
    });
    expect("accountChosenByOwner" in unrouted).toBe(false);
  });
});

/** Creates a thread through createAgentCommand, wired as bootstrap.ts wires its facts reader. */
async function createThroughCommand(input: {
  options: AccountOrderTurnOptions;
  provider: string;
  routeProfile: boolean | undefined;
  workflow: Record<string, unknown>;
  profile: typeof planner;
  browserOff?: boolean;
  /** The owner's app, as session.ts createNodeLaunch describes it, with these Nodes on the Host. */
  ownerAppNodes?: string[];
  /** Who launches, beyond routeProfile (the owner's app). */
  launcher?: {
    /** A create_agent_request handled by session.ts (any client, or an agent through it). */
    sessionRequest?: boolean;
    accountChosenByOwner?: boolean;
    expectedQuotaModel?: string;
    /** Sent through the session by a supervisor whose profile names a worker. */
    frozenWorkerCaller?: boolean;
  };
}) {
  const { options } = input;
  const settings = {
    ...MutableDaemonConfigSchema.parse({
      mcp: { injectIntoAgents: false },
      providers: options.getSettings().providers,
      sharedProviderPreferences: {
        version: 1,
        revision: 1,
        legacyProfiles: {},
        providers: {
          claude: {
            defaults: {},
            preferredModels: [],
            preferredThinkingOptions: [],
            defaultWorkflowId: null,
            workflows: [{ provider: "claude", ...input.workflow }],
          },
        },
      },
    }),
    profileLibrary: { ...library, profiles: [input.profile] },
  };
  const workdir = mkdtempSync(join(tmpdir(), "profile-route-command-"));
  const logger = createTestLogger();
  const agentStorage = new AgentStorage(join(workdir, "agents"), logger);
  const agentManager = new AgentManager({
    clients: Object.fromEntries(
      ["claude-work", "claude-home", "codex-work"].map((id) => [id, createTestAgentClient(id)]),
    ),
    // Each account's provider type, as the daemon derives it from settings.
    providerDefinitions: {
      claude: { enabled: true },
      codex: { enabled: true },
      "claude-work": { enabled: true, derivedFromProviderId: "claude" },
      "claude-home": { enabled: true, derivedFromProviderId: "claude" },
      "codex-work": { enabled: true, derivedFromProviderId: "codex" },
    },
    registry: agentStorage,
    logger,
  });
  const snapshots = createProviderSnapshotManagerStub();
  // The provider's own resolution keeps the requested mode, as a real catalog with that mode does.
  snapshots.resolveCreateConfig.mockImplementation(async ({ requestedMode, featureValues }) => ({
    modeId: requestedMode,
    featureValues,
  }));
  const dependencies: CreateAgentCommandDependencies = {
    agentManager,
    agentStorage,
    logger,
    providerSnapshotManager: snapshots.manager,
    getSharedProviderConfig: () => settings as never,
    validateSharedConfiguration: async () => [],
    // As bootstrap.ts wires it for every caller of its create path.
    readProfileRouteFacts: async ({ choices, cwd, explicitAccount }) =>
      readProfileRouteFacts({ options, choices, cwd, explicitAccount }),
    ...(input.ownerAppNodes
      ? {
          executionNodes: {
            listNodes: async () =>
              input.ownerAppNodes!.map((nodeId) => ({ nodeId, fingerprint: `fp_${nodeId}` })),
          },
        }
      : {}),
  };
  try {
    const launcher = input.launcher ?? {};
    const supervisor = launcher.frozenWorkerCaller
      ? await agentManager.createAgent(
          {
            provider: "claude-work",
            cwd: workdir,
            profileLaunch: {
              profile: { id: "lead", name: "Lead", provider: "claude-work" },
              worker: { ...input.profile, provider: "claude-home" },
            },
          },
          undefined,
          { workspaceId: undefined },
        )
      : null;
    const { snapshot } = await createAgentCommand(dependencies, {
      ...(input.ownerAppNodes
        ? { nodeLaunch: { explicit: false, ownerApp: true, ownerPrincipal: true } }
        : {}),
      ...(supervisor
        ? { nodeLaunch: { explicit: false, ownerApp: false, callerAgentId: supervisor.id } }
        : {}),
      kind: "session",
      config: {
        provider: input.provider,
        cwd: workdir,
        profileId: input.profile.id,
        ...(input.browserOff ? { featureValues: { chrome: false } } : {}),
        ...(launcher.accountChosenByOwner ? { accountChosenByOwner: true } : {}),
      },
      ...(input.routeProfile === undefined ? {} : { routeProfile: input.routeProfile }),
      ...(launcher.sessionRequest ? { sessionRequest: true } : {}),
      ...(launcher.expectedQuotaModel ? { expectedQuotaModel: launcher.expectedQuotaModel } : {}),
      workspaceId: "ws-route-command",
      labels: {},
      provisionalTitle: null,
      firstAgentContext: {},
    });
    return {
      chrome: snapshot.config.featureValues?.chrome,
      provider: snapshot.provider,
      model: snapshot.config.model,
      modeId: snapshot.config.modeId,
      thinkingOptionId: snapshot.config.thinkingOptionId,
      systemPrompt: snapshot.config.systemPrompt,
      profileLaunch: snapshot.config.profileLaunch,
      toolAccess: snapshot.config.toolAccess,
      attachedNodeIds: snapshot.config.attachedNodeIds,
    };
  } finally {
    agentManager.prepareForShutdown();
    await Promise.all(agentManager.listAgents().map((agent) => agentManager.closeAgent(agent.id)));
    await agentManager.flushForShutdown();
    await agentStorage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
}

describe("which launches follow the saved profile's order (rows 2, 5)", () => {
  // Work and Home both have room; every launch names Home. A launch that follows the profile
  // starts on Work, the first in the owner's order; one that keeps its account stays on Home.
  async function launchThroughCommand(
    routeProfile: boolean | undefined,
    launcher: Parameters<typeof createThroughCommand>[0]["launcher"] = {},
    browserOff = false,
  ) {
    const options = world({
      order: ["claude-work", "claude-home"],
      providers: [entry("claude-work", [OPUS, SONNET]), entry("claude-home", [OPUS, SONNET])],
      readings: [claudeReading("claude-work", 10, 10), claudeReading("claude-home", 10, 10)],
    });
    const created = await createThroughCommand({
      options,
      provider: "claude-home",
      routeProfile,
      browserOff,
      launcher,
      workflow: { id: "planner", name: "Planner", model: OPUS },
      profile: planner,
    });
    return { provider: created.provider, model: created.model, chrome: created.chrome };
  }

  it.each([
    { kind: "the owner's app, account filled in", owner: true, launcher: {}, runs: "claude-work" },
    {
      kind: "the owner's app, account picked",
      owner: true,
      launcher: { accountChosenByOwner: true },
      runs: "claude-home",
    },
    {
      kind: "a command-line client or an agent through a session",
      owner: undefined,
      launcher: {},
      runs: "claude-work",
    },
    {
      kind: "a command-line client claiming the owner's pick",
      owner: undefined,
      launcher: { accountChosenByOwner: true },
      runs: "claude-work",
    },
    {
      kind: "a launch already admitted for quota",
      owner: undefined,
      launcher: { expectedQuotaModel: OPUS },
      runs: "claude-home",
    },
    {
      kind: "a supervisor's frozen worker",
      owner: undefined,
      launcher: { frozenWorkerCaller: true },
      runs: "claude-home",
    },
  ])("$kind runs on $runs", async ({ owner, launcher, runs }) => {
    expect(await launchThroughCommand(owner, { sessionRequest: true, ...launcher })).toMatchObject({
      provider: runs,
      model: OPUS,
    });
  });

  it("Factory and other daemon callers keep their account", async () => {
    expect(await launchThroughCommand(undefined)).toMatchObject({
      provider: "claude-home",
      model: OPUS,
    });
  });

  it("only the owner's app gets the browser by default", async () => {
    expect((await launchThroughCommand(true, { sessionRequest: true })).chrome).toBe(true);
    expect((await launchThroughCommand(true, { sessionRequest: true }, true)).chrome).toBe(false);
    expect(
      (await launchThroughCommand(undefined, { sessionRequest: true })).chrome,
    ).toBeUndefined();
  });
});

const opusOnly = withProfileModels(
  { id: "shared-profile/claude/opus-only", name: "Opus only", provider: "claude" },
  [{ provider: "claude", model: OPUS, thinkingOptionId: "high" }],
);
const extraOn = (reading: ReturnType<typeof claudeReading>) => ({
  ...reading,
  details: [{ id: "extra_usage", label: "Extra usage", value: "Enabled" }],
});
const failMessage = (promise: Promise<unknown>) =>
  promise.then(
    () => "launched",
    (error: unknown) => (error as Error).message,
  );

describe("S2: an unknown reading never holds a launch that works today", () => {
  it("a launch in the first minute after a restart, with an empty usage cache, starts", async () => {
    const options = world({
      order: ["claude-work", "claude-home"],
      providers: [entry("claude-work", [OPUS]), entry("claude-home", [OPUS])],
      readings: null,
    });
    expect(await launch(options, opusOnly)).toMatchObject({ provider: "claude-work", model: OPUS });
  });

  it("an empty cache takes one bounded fresh read and uses what it returns", async () => {
    const options = world({
      order: ["claude-work", "claude-home"],
      providers: [entry("claude-work", [OPUS]), entry("claude-home", [OPUS])],
      readings: null,
    });
    let reads = 0;
    const readFreshUsage = async () => {
      reads += 1;
      return {
        fetchedAt: iso(0),
        providers: [claudeReading("claude-work", 100, 0), claudeReading("claude-home", 10, 0)],
      } as unknown as ProviderUsageListResult;
    };
    const config = await launch(options, opusOnly, undefined, { readFreshUsage });
    expect(config).toMatchObject({ provider: "claude-home", model: OPUS });
    expect(reads).toBe(1);
  });

  it("an empty cache and a fresh read that does not answer in time: the account is eligible", async () => {
    const options = world({
      order: ["claude-work"],
      providers: [entry("claude-work", [OPUS])],
      readings: null,
    });
    // The launch's one deadline (shortened here) ends the wait.
    const readFreshUsage = () => new Promise<ProviderUsageListResult>(() => {});
    expect(
      await launch(options, opusOnly, undefined, { readFreshUsage, deadlineMs: 20 }),
    ).toMatchObject({
      provider: "claude-work",
      model: OPUS,
    });
  });

  it("an install whose only Claude account is an API key launches", async () => {
    const options = world({
      order: ["claude-api"],
      overrides: { "claude-api": { extends: "claude", label: "API key" } },
      providers: [entry("claude-api", [OPUS])],
      readings: [],
    });
    expect(await launch(options, opusOnly)).toMatchObject({ provider: "claude-api", model: OPUS });
  });

  it("Codex under quota-gate with no measured windows launches", async () => {
    const codexOnly = withProfileModels(
      { id: "shared-profile/codex/astra", name: "Astra", provider: "codex" },
      [{ provider: "codex", model: "astra" }],
    );
    const options = world({
      order: ["codex-work"],
      providers: [entry("codex-work", ["astra"])],
      readings: [{ ...codexReading("codex-work", 0), windows: [] }],
    });
    expect(await launch(options, codexOnly, "quota-gate")).toMatchObject({
      provider: "codex-work",
      model: "astra",
    });
  });
});

describe("S2: extra usage and pay-per-use are spent only by the owner's choice", () => {
  const orderWorkHome = (work: unknown, home: unknown) =>
    world({
      order: ["claude-work", "claude-home"],
      providers: [entry("claude-work", [OPUS]), entry("claude-home", [OPUS])],
      readings: [work, home],
    });

  it("extra usage on and the plan has room: eligible", async () => {
    const options = orderWorkHome(
      extraOn(claudeReading("claude-work", 10, 0)),
      claudeReading("claude-home", 10, 0),
    );
    expect(await launch(options, opusOnly)).toMatchObject({ provider: "claude-work" });
  });

  it("extra usage on and the plan is out: skipped for the next account", async () => {
    const options = orderWorkHome(
      extraOn(claudeReading("claude-work", 100, 0)),
      claudeReading("claude-home", 10, 0),
    );
    expect(await launch(options, opusOnly)).toMatchObject({ provider: "claude-home" });
  });

  it("the hold says extra usage was not spent and how to use it", async () => {
    const options = orderWorkHome(
      extraOn(claudeReading("claude-work", 100, 0)),
      claudeReading("claude-home", 100, 0),
    );
    expect(await failMessage(launch(options, opusOnly))).toBe(
      "No account can run Opus only right now. Opus: Work is out of its plan and would use extra usage; Home is out. Earliest reset: 7:00 pm. Pick Work yourself to use its extra usage.",
    );
  });

  it("extra usage on, the plan is out, and the owner picked it: it runs", async () => {
    const options = orderWorkHome(
      extraOn(claudeReading("claude-work", 100, 0)),
      claudeReading("claude-home", 10, 0),
    );
    const config = await launch(options, opusOnly, undefined, {
      provider: "claude-work",
      accountChosenByOwner: true,
    });
    expect(config).toMatchObject({ provider: "claude-work", model: OPUS });
  });

  it("a gateway the profile does not name is skipped while a subscription offers the model", async () => {
    const options = world({
      order: ["gateway-account-studio", "claude-work"],
      providers: [entry("gateway-account-studio", [OPUS]), entry("claude-work", [OPUS])],
      readings: [claudeReading("claude-work", 10, 0)],
    });
    expect(await launch(options, opusOnly)).toMatchObject({ provider: "claude-work" });
  });

  it("literal rule: a subscription of the type is configured but lacks the model: holds, naming both", async () => {
    const options = world({
      order: ["claude-work", "gateway-account-studio"],
      providers: [entry("claude-work", [SONNET]), entry("gateway-account-studio", [OPUS])],
      readings: [claudeReading("claude-work", 10, 0)],
    });
    expect(await failMessage(launch(options, opusOnly))).toBe(
      "No account can run Opus only right now. Opus: Work doesn't offer it; Studio is pay-per-use. Pick Studio yourself to pay for it per use.",
    );
  });
});

describe("R-B1: a subscription that is not ready never hands the launch to a gateway", () => {
  const signedOut = (reading: ReturnType<typeof claudeReading>) => ({
    ...reading,
    authRecovery: { reason: "expired" },
  });

  it("subscription signed out, a gateway offers the model: holds and names it; gateway not used", async () => {
    const options = world({
      order: ["claude-home", "gateway-account-studio"],
      providers: [entry("claude-home", [OPUS]), entry("gateway-account-studio", [OPUS])],
      readings: [signedOut(claudeReading("claude-home", 10, 10))],
    });
    expect(await failMessage(launch(options, opusOnly))).toBe(
      "No account can run Opus only right now. Opus: Home is signed out; Studio is pay-per-use. Pick Studio yourself to pay for it per use.",
    );
  });

  it("subscription catalog in error, a gateway offers the model: holds and names it", async () => {
    const options = world({
      order: ["claude-home", "gateway-account-studio"],
      providers: [entry("claude-home", [], "error"), entry("gateway-account-studio", [OPUS])],
      readings: [claudeReading("claude-home", 10, 10)],
    });
    expect(await failMessage(launch(options, opusOnly))).toBe(
      "No account can run Opus only right now. Opus: Home has an error; Studio is pay-per-use. Pick Studio yourself to pay for it per use.",
    );
  });

  it("subscription turned off (so not in the order), a gateway offers the model: holds and names it", async () => {
    const options = world({
      order: ["gateway-account-studio"],
      providers: [
        { ...entry("claude-home", [OPUS]), enabled: false },
        entry("gateway-account-studio", [OPUS]),
      ],
      readings: [],
    });
    expect(await failMessage(launch(options, opusOnly))).toBe(
      "No account can run Opus only right now. Opus: Studio is pay-per-use. Home is turned off. Pick Studio yourself to pay for it per use.",
    );
  });

  it("the owner picks the gateway: it runs there", async () => {
    const options = world({
      order: ["claude-home", "gateway-account-studio"],
      providers: [entry("claude-home", [OPUS]), entry("gateway-account-studio", [OPUS])],
      readings: [signedOut(claudeReading("claude-home", 10, 10))],
    });
    expect(
      await launch(options, opusOnly, undefined, {
        provider: "gateway-account-studio",
        accountChosenByOwner: true,
      }),
    ).toMatchObject({ provider: "gateway-account-studio", model: OPUS });
  });

  it("no subscription account of the type at all: the gateway runs (the kept exception)", async () => {
    const options = world({
      order: ["gateway-account-studio"],
      providers: [entry("gateway-account-studio", [OPUS])],
      readings: [],
    });
    expect(await launch(options, opusOnly)).toMatchObject({
      provider: "gateway-account-studio",
      model: OPUS,
    });
  });
});

describe("R-S1: a metered account with unknown usage never takes a launch from one with room", () => {
  it("Work (metered: no reading, so not a measured plan) then Home (plan, room): Home", async () => {
    const options = world({
      order: ["claude-work", "claude-home"],
      providers: [entry("claude-work", [OPUS]), entry("claude-home", [OPUS])],
      readings: [claudeReading("claude-home", 10, 0)],
    });
    expect(await launch(options, opusOnly)).toMatchObject({ provider: "claude-home" });
  });

  it("Work alone, metered and unknown: it still runs (nothing that works today holds)", async () => {
    const options = world({
      order: ["claude-work"],
      providers: [entry("claude-work", [OPUS])],
      readings: [],
    });
    expect(await launch(options, opusOnly)).toMatchObject({ provider: "claude-work" });
  });
});

describe("a catalog still loading is not a model the account does not offer", () => {
  it("ready catalogs without the model: the hold says no account offers it", async () => {
    const options = world({
      order: ["claude-work", "claude-home"],
      providers: [entry("claude-work", [SONNET]), entry("claude-home", [SONNET])],
      readings: [claudeReading("claude-work", 10, 10), claudeReading("claude-home", 10, 10)],
    });
    expect(await failMessage(launch(options, opusOnly))).toBe(
      // No ready catalog lists Opus, so the message has only its id for a label.
      "No account can run Opus only right now. claude-opus-4-6: no account offers it.",
    );
  });

  it("catalogs still loading at the deadline: the launch is not routed and runs as named", async () => {
    const options = world({
      order: ["claude-work", "claude-home"],
      providers: [entry("claude-work", [], "loading"), entry("claude-home", [], "loading")],
      readings: [claudeReading("claude-work", 10, 10), claudeReading("claude-home", 10, 10)],
    });
    // No waiting reader here: the catalog is as loading as it was. The app's own config stands.
    expect(await launch(options, opusOnly, undefined, { provider: "claude-work" })).toEqual({
      ...built,
      model: opusOnly.model,
    });
  });
});

describe("a gateway still loading is unknown, not missing", () => {
  it("a subscription of the type is configured, an unnamed gateway is loading: holds with the pick hint", async () => {
    // Under the literal rule this gateway could never run unchosen, so its loading changes nothing.
    const options = world({
      order: ["claude-work", "gateway-account-studio"],
      providers: [entry("claude-work", [SONNET]), entry("gateway-account-studio", [], "loading")],
      readings: [claudeReading("claude-work", 10, 10)],
    });
    expect(
      await failMessage(launch(options, opusOnly, undefined, { provider: "claude-work" })),
    ).toBe(
      "No account can run Opus only right now. claude-opus-4-6: Work doesn't offer it. Studio is still loading and is pay-per-use; pick it yourself to use it.",
    );
  });

  it("no subscription of the type configured, an unnamed gateway is loading: not a hold, not routed", async () => {
    // The gateway might run it once loaded (the kept exception), so the launch is not explained.
    const options = world({
      order: ["gateway-account-studio"],
      providers: [entry("gateway-account-studio", [], "loading")],
      readings: [],
    });
    expect(
      await launch(options, opusOnly, undefined, { provider: "gateway-account-studio" }),
    ).toEqual({ ...built, model: opusOnly.model });
  });
});

describe("N3: a hold for the account the owner picked names it", () => {
  it("names the picked account when it offers none of the profile's models", async () => {
    const options = world({
      order: ["claude-work", "claude-home"],
      providers: [entry("claude-work", [SONNET]), entry("claude-home", [OPUS])],
      readings: [claudeReading("claude-work", 10, 10), claudeReading("claude-home", 10, 10)],
    });
    const message = await failMessage(
      launch(options, opusOnly, undefined, { provider: "claude-work", accountChosenByOwner: true }),
    );
    expect(message).toBe("No account can run Opus only right now. Opus: Work doesn't offer it.");
  });
});

describe("N5: the hold's reset time names its zone", () => {
  const hold = {
    kind: "hold" as const,
    reason: "no-route" as const,
    earliestResetAt: "2026-12-10T23:30:00.000Z",
    models: [
      {
        model: OPUS,
        offered: true,
        accounts: [{ account: "claude-work", reason: "out" as const }],
      },
    ],
  };
  it("uses the owner's time zone when one is set", () => {
    expect(describeHold(opusOnly, hold, { timeZone: "America/Los_Angeles", nowMs: now })).toBe(
      `No account can run Opus only right now. ${OPUS}: claude-work is out. Earliest reset: 3:30 pm.`,
    );
  });
  it("says UTC when no owner time zone is set, never the server's clock zone silently", () => {
    expect(describeHold(opusOnly, hold, { nowMs: now })).toBe(
      `No account can run Opus only right now. ${OPUS}: claude-work is out. Earliest reset: 11:30 pm UTC.`,
    );
  });
});

describe("N4: a profile that crosses provider type runs the chosen entry", () => {
  const reviewer = withProfileModels(
    { id: "shared-profile/claude/reviewer", name: "Reviewer", provider: "claude" },
    [
      { provider: "claude", model: OPUS, thinkingOptionId: "high", modeId: "plan" },
      { provider: "codex", model: "astra", thinkingOptionId: "xhigh", modeId: "full-access" },
    ],
  );

  it("a Host with no Claude account at all starts the Codex entry (row 21)", async () => {
    const options = world({
      order: ["codex-work"],
      providers: [entry("codex-work", ["astra"])],
      readings: [codexReading("codex-work", 10)],
      without: ["claude-work", "claude-home", "gateway-account-studio"],
    });
    const created = await createThroughCommand({
      options,
      provider: "codex-work",
      routeProfile: true,
      workflow: { id: "reviewer", name: "Reviewer", model: OPUS },
      profile: reviewer,
    });
    expect(created).toMatchObject({ provider: "codex-work", model: "astra" });
    expect(created.profileLaunch?.profile.id).toBe(reviewer.id);
  });

  it.each([
    { nodeAccess: { mode: "none" as const }, thread: { toolAccess: "none" } },
    {
      nodeAccess: { mode: "selected" as const, nodeIds: ["node_a"] },
      thread: { attachedNodeIds: ["node_a"] },
    },
  ])(
    "the Codex entry keeps the profile's Node access $nodeAccess.mode (rows 34, 41a, 42)",
    async ({ nodeAccess, thread }) => {
      const options = world({
        order: ["claude-work", "codex-work"],
        providers: [entry("claude-work", [OPUS]), entry("codex-work", ["astra"])],
        readings: [claudeReading("claude-work", 100, 0), codexReading("codex-work", 10)],
      });
      const created = await createThroughCommand({
        options,
        provider: "claude-work",
        routeProfile: true,
        // As the list's projection writes it (projectLibraryToProviders keeps nodeAccess).
        workflow: { id: "reviewer", name: "Reviewer", model: OPUS, nodeAccess },
        profile: { ...reviewer, nodeAccess },
        ownerAppNodes: ["node_a"],
      });
      expect(created).toMatchObject({ provider: "codex-work", model: "astra", ...thread });
      expect(created.profileLaunch?.profile.nodeAccess).toEqual(nodeAccess);
    },
  );

  it("a saved profile with delegation off starts a thread that cannot start workers", async () => {
    const saved = { ...reviewer, delegation: "off", workerProfileIds: [] };
    // The Host's own conversion from the saved list to the per-provider data launches read.
    const [workflow] = projectLibraryToProviders({ ...library, profiles: [saved] }, {}).claude!
      .workflows;
    expect(workflow).toMatchObject({ delegation: "off" });
    const created = await createThroughCommand({
      options: world({
        order: ["claude-work"],
        providers: [entry("claude-work", [OPUS])],
        readings: [claudeReading("claude-work", 10, 0)],
      }),
      provider: "claude-work",
      routeProfile: true,
      workflow: workflow!,
      profile: saved,
    });
    expect(created.profileLaunch?.profile.delegation).toBe("off");
    expect(launchDelegationOff(created.profileLaunch)).toBe(true);
    expect(created.systemPrompt).toContain("Delegation is disabled for this thread.");
  });

  it("the Claude entry is out, so the Codex entry runs with its own settings and metadata", async () => {
    const options = world({
      order: ["claude-work", "codex-work"],
      providers: [entry("claude-work", [OPUS]), entry("codex-work", ["astra"])],
      readings: [claudeReading("claude-work", 100, 0), codexReading("codex-work", 10)],
    });
    const created = await createThroughCommand({
      options,
      provider: "claude-work",
      routeProfile: true,
      workflow: {
        id: "reviewer",
        name: "Reviewer",
        model: OPUS,
        thinkingOptionId: "high",
        modeId: "plan",
        instructions: "Review every diff twice.",
      },
      profile: reviewer,
    });
    expect(created).toMatchObject({
      provider: "codex-work",
      model: "astra",
      modeId: "full-access",
      thinkingOptionId: "xhigh",
    });
    // Profile-wide instructions stay.
    expect(created.systemPrompt).toContain("Review every diff twice.");
    // The launch record describes the entry that runs, not the first entry.
    expect(created.profileLaunch).toMatchObject({
      providerType: "codex",
      profile: {
        id: "shared-profile/claude/reviewer",
        provider: "codex-work",
        model: "astra",
        modeId: "full-access",
        thinkingOptionId: "xhigh",
      },
    });
  });
});

describe("Round 1 review regressions: turned-off installation accounts, loading gateways, and gateway entry modeId", () => {
  it("R9-2: pressed turned-off installation account is refused as turned off and hold messages use its label", async () => {
    const deepWork = withProfileModels(
      { id: "shared-profile/claude/deep-work", name: "Deep work", provider: "claude" },
      [{ provider: "claude", model: OPUS }],
    );
    const inheritProfile = {
      id: "shared-profile/claude/inherit",
      name: "Default",
      provider: "claude",
    };
    const options = world({
      order: ["claude-home"],
      providers: [
        entry("claude-home", [OPUS]),
        { ...entry("claude-work", [OPUS]), enabled: false },
      ],
      readings: [claudeReading("claude-home", 100, 0)],
    });
    options.readSettings = () => ({
      providers: {
        "claude-home": {
          extends: "claude",
          label: "Home",
          enabled: true,
          installationAccountId: "acct-home-uuid",
          order: 0,
        },
        "claude-work": {
          extends: "claude",
          label: "Work",
          enabled: false,
          installationAccountId: "acct-work-uuid",
          order: 0.01,
        },
      },
    });

    // Pressed turned-off installation account with models: "Work is turned off.", never "isn't available any more".
    const pickedModelsErr = await launch(options, deepWork, undefined, {
      provider: "claude-work",
      accountChosenByOwner: true,
    }).catch((caught: unknown) => caught);
    expect((pickedModelsErr as Error).message).toBe("Work is turned off.");

    // Pressed turned-off installation account on an inherit profile: same refusal.
    const pickedInheritErr = await routeNewThreadProfile({
      config: { profileId: inheritProfile.id, provider: "claude-work", accountChosenByOwner: true },
      built: { ...built, provider: "claude-work" },
      settings: {
        ...(options.getSettings() as object),
        profileLibrary: { ...library, profiles: [inheritProfile] },
      } as never,
      readFacts: async ({ choices, cwd, explicitAccount }) => ({
        ...(await readProfileRouteFacts({ options, choices, cwd, explicitAccount })),
        timeZone: "America/Los_Angeles",
      }),
    }).catch((caught: unknown) => caught);
    expect((pickedInheritErr as Error).message).toBe("Work is turned off.");

    // Hold message with subscriptionsTurnedOff names "Work", never raw "installation-account/acct-work-uuid".
    const holdErr = await launch(options, deepWork).catch((caught: unknown) => caught);
    expect((holdErr as Error).message).toContain("Work is turned off.");
    expect((holdErr as Error).message).not.toContain("installation-account/");
  });

  it("SEC-2: unchosen unnamed gateway is held instead of launching unrouted when a subscription catalog is still loading", async () => {
    const loadingPlanner = withProfileModels(
      { id: "shared-profile/claude/planner", name: "Planner", provider: "claude" },
      [{ provider: "claude", model: OPUS }],
    );
    const gatewayId = "gateway-account-studio";
    const options = world({
      order: ["claude-work", gatewayId],
      providers: [{ ...entry("claude-work", []), status: "loading" }, entry(gatewayId, [OPUS])],
      readings: [],
    });
    options.readSettings = () => ({
      providers: {
        "claude-work": { extends: "claude", label: "Work", enabled: true, order: 0 },
        [gatewayId]: {
          extends: "claude",
          label: "Studio",
          enabled: true,
          gateway: {
            id: "studio",
            address: "http://127.0.0.1:4000",
          },
          order: 0.99,
        },
      },
    });
    const error = await routeNewThreadProfile({
      config: {
        profileId: loadingPlanner.id,
        provider: gatewayId,
        accountChosenByOwner: false,
      },
      built: { ...built, provider: gatewayId, model: OPUS },
      settings: {
        ...(options.getSettings() as object),
        profileLibrary: { ...library, profiles: [loadingPlanner] },
      } as never,
      readFacts: async ({ choices, cwd, explicitAccount }) => ({
        ...(await readProfileRouteFacts({ options, choices, cwd, explicitAccount })),
        timeZone: "America/Los_Angeles",
      }),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProfileRouteHoldError);
    expect((error as Error).message).toContain("Studio is pay-per-use");
  });

  it("SEC-3: applyRoute preserves the gateway-pinned entry's stricter modeId when sharing a model with a subscription entry", async () => {
    const gatewayId = "gateway-account-studio";
    const dual = withProfileModels(
      { id: "shared-profile/claude/dual", name: "Dual", provider: "claude" },
      [
        { provider: "claude", model: OPUS, modeId: "bypassPermissions", thinkingOptionId: "xhigh" },
        { provider: gatewayId, model: OPUS, modeId: "default", thinkingOptionId: "low" },
      ],
    );
    const options = world({
      order: ["claude-work", gatewayId],
      providers: [entry("claude-work", [OPUS]), entry(gatewayId, [OPUS])],
      readings: [claudeReading("claude-work", 100, 0)],
    });
    options.readSettings = () => ({
      providers: {
        "claude-work": { extends: "claude", label: "Work", enabled: true, order: 0 },
        [gatewayId]: {
          extends: "claude",
          label: "Studio",
          enabled: true,
          gateway: {
            id: "studio",
            address: "http://127.0.0.1:4000",
          },
          order: 0.99,
        },
      },
    });
    const config = await launch(options, dual);
    expect(config).toMatchObject({
      provider: gatewayId,
      model: OPUS,
      modeId: "default",
      thinkingOptionId: "low",
    });
  });
});

describe("helpers: a saved profile with no provider, and the owner's default profile (rows D1 to D12)", () => {
  const helperWorld = (workOut = false, claudeOut = false, used?: Used) =>
    world({
      order: ["claude-work", "claude-home", "codex-work"],
      providers: [
        entry("claude-work", [OPUS, SONNET]),
        entry("claude-home", [OPUS, SONNET]),
        entry("codex-work", ["astra"]),
      ],
      readings: used
        ? [
            claudeReading("claude-work", ...used.work),
            claudeReading("claude-home", ...used.home),
            codexReading("codex-work", 10),
          ]
        : [
            claudeReading("claude-work", workOut || claudeOut ? 100 : 10, 10),
            claudeReading("claude-home", claudeOut ? 100 : 10, 10),
            codexReading("codex-work", 10),
          ],
    });
  /** Percent used of each account's Opus and Sonnet weekly windows. */
  interface Used {
    work: [opus: number, sonnet: number];
    home: [opus: number, sonnet: number];
  }
  const reviewer = withProfileModels(
    { id: "shared-profile/claude/reviewer", name: "Reviewer", provider: "claude" },
    [{ provider: "claude", model: OPUS, modeId: "plan" }],
  );
  /** Opus first, then Codex: with every Claude account out, a route changes provider type. */
  const crossReviewer = withProfileModels(
    { id: "shared-profile/claude/cross-reviewer", name: "Cross reviewer", provider: "claude" },
    [
      { provider: "claude", model: OPUS, modeId: "plan" },
      { provider: "codex", model: "astra" },
    ],
  );

  // The fake client reports a test-only feature the access table does not map, which makes any
  // caller unmapped; a real Claude caller reports only mapped features.
  function featureless(client: AgentClient): AgentClient {
    const strip = (session: AgentSession): AgentSession =>
      new Proxy(session, {
        get: (target, key) => {
          if (key === "features") return [];
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    return new Proxy(client, {
      get: (target, key) => {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        if (key === "createSession" || key === "resumeSession")
          return async (...args: unknown[]) => strip(await value.apply(target, args));
        return value.bind(target);
      },
    });
  }

  async function helper(input: {
    callerMode: string;
    readFacts?: CreateAgentCommandDependencies["readProfileRouteFacts"];
    profileId?: string;
    provider?: string;
    defaultProfileId?: string | null;
    profiles?: (typeof planner)[];
    revisions?: (typeof planner)[][];
    helperCwd?: (workdir: string) => string;
    callerWorker?: string;
    /** The daemon's own profiles (getAgentProfiles), outside the shared library. */
    localProfiles?: AgentProfile[];
    /** Work, first in the order, is out of Opus. */
    workOut?: boolean;
    /** A schedule's run (schedule/service.ts), not an agent's helper; "reserved": quota-protected. */
    scheduled?: boolean | "reserved";
    /** Every Claude account is out of Opus. */
    claudeOut?: boolean;
    /** The launch's own config: a schedule's stored settings, or an agent tool's. */
    config?: Partial<AgentSessionConfig>;
    /** Also report the launched instructions, MCP servers and provider options. */
    withConfig?: boolean;
    /** Usage per account, and the ledger of workers already placed: spreading is wired. */
    spread?: { used: Used; ledger: WorkerSpreadLedger; gate?: () => Promise<void> };
    /** The bare "claude" provider is switched off; its accounts are separate providers. */
    claudeOff?: boolean;
    /** The launch fails after its account is chosen, before a thread exists. */
    failsAfterRouting?: boolean;
  }) {
    const options = helperWorld(input.workOut, input.claudeOut, input.spread?.used);
    const workdir = mkdtempSync(join(tmpdir(), "profile-route-helper-"));
    mkdirSync(join(workdir, "caller"), { recursive: true });
    mkdirSync(join(workdir, "other"), { recursive: true });
    const base = MutableDaemonConfigSchema.parse({
      mcp: { injectIntoAgents: false },
      providers: {
        ...options.getSettings().providers,
        ...(input.claudeOff ? { claude: { enabled: false } } : {}),
      },
    });
    const revisions = input.revisions ?? [input.profiles ?? [reviewer]];
    let reads = 0;
    const settingsFor = (profiles: (typeof planner)[]) => ({
      ...base,
      profileLibrary: {
        ...library,
        profiles,
        defaultProfileId:
          input.defaultProfileId === undefined ? reviewer.id : input.defaultProfileId,
      },
    });
    const logger = createTestLogger();
    const agentStorage = new AgentStorage(join(workdir, "agents"), logger);
    const agentManager = new AgentManager({
      clients: Object.fromEntries(
        // Real Claude and Codex sessions take MCP servers.
        ["claude-work", "claude-home", "codex-work"].map((id) => [
          id,
          featureless(createTestAgentClient(id, { supportsMcpServers: true })),
        ]),
      ),
      registry: agentStorage,
      logger,
    });
    const snapshots = createProviderSnapshotManagerStub();
    snapshots.resolveCreateConfig.mockImplementation(async ({ requestedMode, featureValues }) => {
      if (input.failsAfterRouting) throw new Error("The account is not ready.");
      return { modeId: requestedMode, featureValues };
    });
    const dependencies: CreateAgentCommandDependencies = {
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: snapshots.manager,
      getSharedProviderConfig: () =>
        settingsFor(revisions[Math.min(reads++, revisions.length - 1)]!) as never,
      validateSharedConfiguration: async () => [],
      getAgentProfiles: () => input.localProfiles ?? [],
      readProfileRouteFacts:
        input.readFacts ??
        (async ({ choices, cwd, explicitAccount }) =>
          readProfileRouteFacts({ options, choices, cwd, explicitAccount })),
      // The access comparator refuses an environment with no id; the daemon always has one.
      serverId: "srv-helper-test",
      // As bootstrap.ts wires the linked-worker headroom picker.
      ...(input.spread
        ? {
            workerSpread: { ledger: input.spread.ledger, now: () => now },
            pickTeamWorkerAccount: async ({ worker, launchModel }) => {
              await input.spread?.gate?.();
              return pickWorkerAccount({
                settings: options.getSettings() as never,
                ready: (await options.readProviders("")) as never,
                usage: options.readUsage() as never,
                providerType: "claude",
                defaultProvider: worker.provider,
                launchModel,
                priority: "normal",
                nowMs: now,
              });
            },
          }
        : {}),
    };
    try {
      const caller = await agentManager.createAgent(
        {
          provider: "claude-work",
          cwd: join(workdir, "caller"),
          modeId: input.callerMode,
          ...(input.callerWorker
            ? {
                profileLaunch: {
                  profile: { id: "lead", name: "Lead", provider: "claude-work" },
                  worker: { id: input.callerWorker, name: "Worker", provider: "claude-work" },
                },
              }
            : {}),
        },
        undefined,
        { workspaceId: undefined },
      );
      const { snapshot } = await createAgentCommand(dependencies, {
        kind: "mcp",
        ...(input.scheduled === true ? { scheduledProfile: true } : {}),
        ...(input.scheduled ? { unattended: true } : { callerAgentId: caller.id }),
        title: "Helper",
        cwd: input.helperCwd ? input.helperCwd(workdir) : join(workdir, "caller"),
        workspaceId: "ws-helper",
        notifyOnFinish: false,
        ...(input.profileId ? { profileId: input.profileId } : {}),
        ...(input.provider ? { provider: input.provider } : {}),
        ...(input.config ? { config: input.config } : {}),
      });
      return {
        provider: snapshot.provider,
        model: snapshot.config.model,
        modeId: snapshot.config.modeId,
        profileId: snapshot.config.profileLaunch?.profile.id,
        ...(input.withConfig
          ? {
              systemPrompt: snapshot.config.systemPrompt,
              mcpServers: snapshot.config.mcpServers,
              providerOptions: snapshot.config.providerOptions,
            }
          : {}),
      };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    } finally {
      agentManager.prepareForShutdown();
      await Promise.all(
        agentManager.listAgents().map((agent) => agentManager.closeAgent(agent.id)),
      );
      await agentManager.flushForShutdown();
      await agentStorage.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  }

  it("a profile with no provider follows the owner's order like any thread", async () => {
    expect(await helper({ callerMode: "plan", profileId: reviewer.id })).toEqual({
      provider: "claude-work",
      model: OPUS,
      modeId: "plan",
      profileId: reviewer.id,
    });
  });

  it.each([
    { named: "nothing", provider: undefined, runs: "claude-home" },
    { named: "the profile's own provider", provider: "claude", runs: "claude-home" },
    { named: "the profile's provider and model", provider: `claude/${OPUS}`, runs: "claude-home" },
    {
      named: "an account of the profile's family",
      provider: `claude-work/${OPUS}`,
      runs: "claude-work",
    },
  ])(
    "a helper naming $named on a saved profile runs on $runs (rows 6, 7)",
    async ({ provider, runs }) => {
      expect(
        await helper({ callerMode: "plan", profileId: reviewer.id, provider, workOut: true }),
      ).toMatchObject({ provider: runs, model: OPUS, profileId: reviewer.id });
    },
  );

  describe("a thread's worker with no named account spreads by headroom", () => {
    // Work is first in the owner's order. Opus left: Work 40%, Home 80%.
    const used: Used = { work: [60, 10], home: [20, 10] };
    const spread = () => ({ used, ledger: new WorkerSpreadLedger() });
    const worker = (extra: Parameters<typeof helper>[0] extends infer I ? Partial<I> : never) =>
      helper({ callerMode: "plan", profileId: reviewer.id, spread: spread(), ...extra });

    it("goes to the account with the most headroom, not the first in the order", async () => {
      expect(await worker({})).toMatchObject({ provider: "claude-home", model: OPUS });
      expect(await worker({ provider: "claude" })).toMatchObject({ provider: "claude-home" });
    });

    it("judges headroom for the model being launched, not the account's other limits", async () => {
      // Home has more Opus left but is nearly out of Sonnet; the profile runs Opus.
      const perModel = {
        used: { work: [70, 0], home: [50, 95] } as Used,
        ledger: new WorkerSpreadLedger(),
      };
      expect(await worker({ spread: perModel })).toMatchObject({ provider: "claude-home" });
      // The other way round: Home's Opus is used up while its Sonnet is free.
      const capped = {
        used: { work: [70, 90], home: [100, 0] } as Used,
        ledger: new WorkerSpreadLedger(),
      };
      expect(await worker({ spread: capped })).toMatchObject({ provider: "claude-work" });
    });

    it("a named account still pins, and a schedule keeps the owner's order", async () => {
      expect(await worker({ provider: `claude-work/${OPUS}` })).toMatchObject({
        provider: "claude-work",
      });
      expect(await worker({ provider: `claude-work/${OPUS}`, scheduled: true })).toMatchObject({
        provider: "claude-work",
      });
    });

    it("a burst against one cached reading divides in proportion to headroom", async () => {
      // Opus left: Work 60%, Home 30%. Twelve launches see the same reading.
      const burst = {
        used: { work: [40, 10], home: [70, 10] } as Used,
        ledger: new WorkerSpreadLedger(),
      };
      const placed: Record<string, number> = {};
      for (let index = 0; index < 12; index += 1) {
        const { provider } = await worker({ spread: burst });
        placed[provider ?? "refused"] = (placed[provider ?? "refused"] ?? 0) + 1;
      }
      expect(placed).toEqual({ "claude-work": 8, "claude-home": 4 });
    });

    it("a provider type that is switched off goes to its account with the most room", async () => {
      // No profile: the thread names "claude" and a model, as the tool description allows.
      const named = { profileId: undefined, provider: `claude/${OPUS}`, claudeOff: true };
      expect(await worker(named)).toMatchObject({ provider: "claude-home", model: OPUS });
      // A launch that fails after its account was chosen leaves no count behind. Opus left:
      // Work 50%, Home 80%; a count left on Home would rank it below Work.
      const close = {
        used: { work: [50, 10], home: [20, 10] } as Used,
        ledger: new WorkerSpreadLedger(),
      };
      expect(await worker({ ...named, spread: close, failsAfterRouting: true })).toMatchObject({
        error: "The account is not ready.",
      });
      expect(await worker({ ...named, spread: close })).toMatchObject({ provider: "claude-home" });
      // A named account is still that account.
      expect(await worker({ ...named, provider: `claude-work/${OPUS}` })).toMatchObject({
        provider: "claude-work",
      });
    });

    it("launches that start at the same instant divide the same way", async () => {
      // Every launch waits at the account read until all twelve are there, then they go together.
      let waiting = 0;
      let open: () => void = () => undefined;
      const all = new Promise<void>((resolve) => {
        open = resolve;
      });
      const burst = {
        used: { work: [40, 10], home: [70, 10] } as Used,
        ledger: new WorkerSpreadLedger(),
        gate: () => {
          waiting += 1;
          if (waiting === 12) open();
          return all;
        },
      };
      const starting: ReturnType<typeof worker>[] = [];
      for (let index = 0; index < 12; index += 1) starting.push(worker({ spread: burst }));
      const launched = await Promise.all(starting);
      const placed: Record<string, number> = {};
      for (const { provider } of launched)
        placed[provider ?? "refused"] = (placed[provider ?? "refused"] ?? 0) + 1;
      expect(placed).toEqual({ "claude-work": 8, "claude-home": 4 });
    });

    it("a launch that fails gives its place back", async () => {
      const ledger = new WorkerSpreadLedger();
      const readingAt = 1_000;
      const failing = spreadWorkerLaunch({
        readFacts: async () => ({
          accounts: [{ ref: "work", providerId: "claude-work" }],
          order: null,
        }),
        readCandidates: async () => [
          {
            provider: "claude-work",
            eligibility: "eligible",
            remainingPct: 60,
            readingAgeMs: 500,
            exclusionReason: null,
          },
        ],
        ledger,
        now: () => readingAt + 500,
      } as unknown as Parameters<typeof spreadWorkerLaunch>[0]);
      await failing.readFacts({ choices: [{ model: OPUS }] } as never);
      expect(ledger.placed("claude-work", readingAt, readingAt + 500)).toBe(1);
      failing.release();
      expect(ledger.placed("claude-work", readingAt, readingAt + 500)).toBe(0);
    });
  });

  it("a scheduled run follows its saved profile, not the account the schedule names", async () => {
    expect(
      await helper({
        callerMode: "plan",
        profileId: reviewer.id,
        provider: `claude-work/${OPUS}`,
        workOut: true,
        scheduled: true,
      }),
    ).toMatchObject({ provider: "claude-home", model: OPUS, profileId: reviewer.id });
  });

  it("a scheduled run follows its saved profile after the profile changes provider family", async () => {
    const updatedProfile = withProfileModels(reviewer, [{ provider: "codex", model: "astra" }]);
    expect(
      await helper({
        callerMode: "plan",
        profileId: reviewer.id,
        provider: `claude-work/${OPUS}`,
        scheduled: true,
        profiles: [updatedProfile],
      }),
    ).toMatchObject({ provider: "codex-work", model: "astra", profileId: reviewer.id });
  });

  // A schedule's stored instructions and MCP servers are provider-neutral; its provider options
  // are parsed strictly by their own provider type (providers/*/options.ts).
  const scheduleConfig = {
    systemPrompt: "Post the summary to the weekly note.",
    mcpServers: { notes: { type: "stdio" as const, command: "notes-mcp" } },
    providerOptions: { allowedTools: ["Read"] },
  };

  it.each([
    {
      route: "another account of its type",
      claudeOut: false,
      profileId: reviewer.id,
      runs: "claude-home",
      options: scheduleConfig.providerOptions,
    },
    {
      route: "another provider type",
      claudeOut: true,
      profileId: crossReviewer.id,
      runs: "codex-work",
      options: undefined,
    },
  ])(
    "a scheduled run routed to $route keeps the schedule's instructions and MCP servers",
    async ({ claudeOut, profileId, runs, options }) => {
      expect(
        await helper({
          callerMode: "plan",
          profileId,
          provider: `claude-work/${OPUS}`,
          workOut: true,
          claudeOut,
          scheduled: true,
          profiles: [reviewer, crossReviewer],
          config: scheduleConfig,
          withConfig: true,
        }),
      ).toMatchObject({
        provider: runs,
        systemPrompt: expect.stringContaining(scheduleConfig.systemPrompt),
        mcpServers: scheduleConfig.mcpServers,
        providerOptions: options,
      });
    },
  );

  it("an agent's routed helper takes none of its tool config (control)", async () => {
    const run = await helper({
      callerMode: "plan",
      profileId: reviewer.id,
      workOut: true,
      config: scheduleConfig,
      withConfig: true,
    });
    expect(run).toMatchObject({
      provider: "claude-home",
      mcpServers: undefined,
      providerOptions: undefined,
    });
    expect(run).not.toMatchObject({
      systemPrompt: expect.stringContaining(scheduleConfig.systemPrompt),
    });
  });

  it("a quota-reserved schedule's run keeps its account", async () => {
    expect(
      await helper({
        callerMode: "plan",
        profileId: reviewer.id,
        provider: `claude-work/${OPUS}`,
        workOut: true,
        scheduled: "reserved",
      }),
    ).toMatchObject({ provider: "claude-work", profileId: reviewer.id });
  });

  it("a scheduled run whose profile was deleted is refused, never run on the named account", async () => {
    expect(
      await helper({
        callerMode: "plan",
        profileId: "shared-profile/claude/gone",
        provider: `claude-work/${OPUS}`,
        scheduled: true,
      }),
    ).toEqual({
      error: "This schedule's profile no longer exists. Edit the schedule to choose another.",
    });
  });

  it.each([
    {
      profile: "a library profile",
      localProfiles: undefined,
      error: "The requested provider must match the preset provider.",
    },
    {
      profile: "a daemon-local profile",
      localProfiles: [
        { id: "local-reviewer", name: "Reviewer", provider: "claude-work", model: OPUS },
      ],
      error: "The requested provider must match the preset provider.",
    },
  ])(
    "a provider of another family than $profile is refused (row 3)",
    async ({ localProfiles, error }) => {
      const readFacts = vi.fn(async () => {
        throw new Error("Account order should not be read for a provider mismatch");
      });
      expect(
        await helper({
          callerMode: "bypassPermissions",
          profileId: localProfiles?.[0]?.id ?? reviewer.id,
          provider: "codex-work/astra",
          localProfiles,
          readFacts,
        }),
      ).toEqual({ error });
      expect(readFacts).not.toHaveBeenCalled();
    },
  );

  it("D5: an unattended agent that names neither gets the default profile", async () => {
    expect(await helper({ callerMode: "bypassPermissions" })).toMatchObject({
      provider: "claude-work",
      profileId: reviewer.id,
    });
  });

  it("D6: an agent in an asking mode that names neither is refused", async () => {
    expect(await helper({ callerMode: "default" })).toEqual({
      error: "This helper would get more access than you have. Name a profile or a provider/model.",
    });
  });

  it("D7, D8: no default, or a default that is gone, is refused with the reason", async () => {
    expect(await helper({ callerMode: "bypassPermissions", defaultProfileId: null })).toEqual({
      error: "Set a default profile in Settings → Profiles, or pass profileId.",
    });
    expect(
      await helper({
        callerMode: "bypassPermissions",
        defaultProfileId: "shared-profile/claude/gone",
      }),
    ).toEqual({
      error:
        "The default profile no longer exists. Set another in Settings → Profiles, or pass profileId.",
    });
  });

  it("D10: a supervisor with one configured worker that names neither is told its worker", async () => {
    expect(
      await helper({
        callerMode: "bypassPermissions",
        callerWorker: "shared-profile/claude/fixer",
      }),
    ).toEqual({
      error:
        "This supervisor must launch its configured worker preset: shared-profile/claude/fixer.",
    });
  });

  it("D6a: the launch uses the default profile as this launch read it", async () => {
    const wider = withProfileModels({ id: reviewer.id, name: "Reviewer", provider: "claude" }, [
      { provider: "claude", model: SONNET, modeId: "bypassPermissions" },
    ]);
    expect(
      await helper({ callerMode: "bypassPermissions", revisions: [[reviewer], [wider]] }),
    ).toMatchObject({ model: OPUS, modeId: "plan" });
  });

  it("D6b: the default is judged on the helper's final folder", async () => {
    expect(
      await helper({
        callerMode: "bypassPermissions",
        helperCwd: (workdir) => join(workdir, "other"),
      }),
    ).toEqual({
      error: "This helper would get more access than you have. Name a profile or a provider/model.",
    });
  });
});
