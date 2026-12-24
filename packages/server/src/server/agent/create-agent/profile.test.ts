import { describe, expect, it } from "vitest";
import {
  DELEGATION_OFF_INSTRUCTION,
  resolveProfileLaunch,
  withoutStaleDelegationOff,
} from "./profile.js";
import {
  PROFILE_LEVEL_LADDER,
  PROFILE_PERMISSION_LEVELS,
  type ProfilePermissionLevel,
} from "@getpaseo/protocol/profile-permission-level";
import { attendedClass, PERMISSION_MODE_TABLE } from "../access-ceiling/levels.js";
import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import { planProviderPreferencesMigration } from "../provider-preferences/migration.js";
import { sharedWorkflowProfileId, sharedProfileId } from "@getpaseo/protocol/provider-preferences";
import { ProviderDefaultsSchema } from "@getpaseo/protocol/provider-preferences";
import { AgentProfileSchema } from "@getpaseo/protocol/messages";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import type { AgentSessionConfig } from "../agent-sdk-types.js";
import { applyProfileNodeSelection, type ProfileNodeLaunch } from "./node-request.js";

it("shares workflow permissions across accounts while freezing explicit reasoning and team selection", () => {
  const profiles = [
    {
      id: "everyday",
      name: "Everyday",
      provider: "one",
      model: "astra",
      thinkingOptionId: "medium",
      modeId: "full-access",
    },
    {
      id: "team",
      name: "Team",
      provider: "one",
      model: "astra",
      modeId: "full-access",
      workerProfileId: "worker",
      maxWorkers: 2,
    },
    { id: "worker", name: "Worker", provider: "pi", model: "local" },
  ];
  const providers = { one: { extends: "codex" }, two: { extends: "codex" } };
  const { preferences } = planProviderPreferencesMigration({ profiles, providers });
  const settings = MutableDaemonConfigSchema.parse({
    mcp: { injectIntoAgents: true },
    providers,
    sharedProviderPreferences: preferences,
  });
  const launch = resolveProfileLaunch(
    {
      provider: "two",
      cwd: "/work",
      profileId: sharedWorkflowProfileId("two", "everyday"),
      model: "astra",
      thinkingOptionId: "ultra",
      modeId: "stale-mode",
    },
    profiles,
    1000,
    settings,
  );
  expect(launch).toMatchObject({
    provider: "two",
    model: "astra",
    thinkingOptionId: "ultra",
    modeId: "full-access",
    profileLaunch: { providerType: "codex", configurationRevision: 1, workflowId: "everyday" },
  });
  expect(launch.profileLaunch?.worker).toBeUndefined();
  const team = resolveProfileLaunch(
    { provider: "two", cwd: "/work", profileId: sharedWorkflowProfileId("two", "team") },
    profiles,
    1000,
    settings,
  );
  expect(team.profileLaunch?.worker).toEqual(profiles[2]);
  preferences.providers.codex.workflows[0].modeId = "read-only";
  expect(resolveProfileLaunch(launch, profiles, 2000, settings).modeId).toBe("full-access");
});

describe("profile launch", () => {
  const profile = {
    id: "supervisor",
    name: "Frontier with local workers",
    provider: "codex-primary",
    model: "frontier",
    thinkingOptionId: "high",
    modeId: "unsafe",
    instructions: "Review every worker diff.",
    workerProfileId: "local",
    maxWorkers: 2,
  };
  const worker = { id: "local", name: "Local fast", provider: "pi", model: "local-model" };

  it("applies and freezes profile permissions when the launch omits a mode", () => {
    const saved = { ...profile, modeId: "full-access" };
    const config = resolveProfileLaunch({ provider: "stale", cwd: "/work", profileId: saved.id }, [
      saved,
      worker,
    ]);
    expect(config.modeId).toBe("full-access");
    saved.modeId = "auto-review";
    expect(resolveProfileLaunch(config, [saved, worker]).modeId).toBe("full-access");
  });

  it("resolves on the server without overriding the separately selected permissions", () => {
    const config = resolveProfileLaunch(
      {
        provider: "stale",
        cwd: "/work",
        profileId: profile.id,
        modeId: "read-only",
        systemPrompt: "Project instructions.",
      },
      [profile, worker],
    );
    expect(config.provider).toBe("codex-primary");
    expect(config.modeId).toBe("read-only");
    expect(config.model).toBe("frontier");
    expect(config.systemPrompt).toContain("Review every worker diff.");
    expect(config.systemPrompt).toContain("Project instructions.");
    expect(config.profileLaunch?.worker).toEqual(worker);
    expect(config.profileId).toBeUndefined();
    profile.instructions = "Changed later.";
    expect(config.profileLaunch?.profile.instructions).toBe("Review every worker diff.");
    expect(resolveProfileLaunch(config, [])).toEqual(config);
  });

  it("freezes team profiles only from authenticated installation settings", () => {
    const first = { id: "local", name: "Local", model: "local-model", provider: "codex" };
    const second = { id: "review", name: "Review", model: "review-model" };
    const team = {
      id: "team",
      name: "Team",
      model: "supervisor",
      workerProfileIds: [sharedProfileId("codex", first.id), sharedProfileId("claude", second.id)],
      provider: "codex",
    };
    const sharedConfig = MutableDaemonConfigSchema.parse({
      mcp: { injectIntoAgents: false },
      sharedProviderPreferences: {
        version: 1,
        revision: 1,
        legacyProfiles: {},
        installation: {
          installationId: "00000000-0000-4000-8000-000000000001",
          environment: "host",
          serverId: "host",
          revision: 1,
        },
        providers: {
          codex: {
            defaults: {},
            preferredModels: [],
            preferredThinkingOptions: [],
            defaultWorkflowId: null,
            workflows: [team, first],
          },
          claude: {
            defaults: {},
            preferredModels: [],
            preferredThinkingOptions: [],
            defaultWorkflowId: null,
            workflows: [{ ...second, provider: "claude" }],
          },
        },
      },
    });
    const input = { provider: "codex", cwd: "/work", profileId: sharedProfileId("codex", team.id) };
    expect(() => resolveProfileLaunch(input, [], 1000, sharedConfig)).toThrow(
      "authenticated installation",
    );
    expect(() =>
      resolveProfileLaunch({ ...input, profileId: team.id }, [
        { ...team, provider: input.provider },
      ]),
    ).toThrow("authenticated installation");
    const config = resolveProfileLaunch(input, [], 1000, sharedConfig, "host", {
      installationProfilesAdmitted: true,
    });
    expect(config.profileLaunch?.worker?.id).toBe(team.workerProfileIds[0]);
    expect(config.profileLaunch?.workers?.map(({ id, model }) => [id, model])).toEqual([
      [team.workerProfileIds[0], first.model],
      [team.workerProfileIds[1], second.model],
    ]);
    const workflow = sharedConfig.sharedProviderPreferences!.providers.codex.workflows[0];
    workflow.workerProfileIds = [];
    workflow.workerProfileId = sharedProfileId("codex", first.id);
    // An empty list of links is free choice, exactly like no list. It never disables delegation.
    const free = resolveProfileLaunch(input, [], 1000, sharedConfig, "host", {
      installationProfilesAdmitted: true,
    });
    expect(free.profileLaunch?.workers).toBeUndefined();
    expect(free.profileLaunch?.worker).toBeUndefined();
    expect(free.systemPrompt ?? "").not.toContain(DELEGATION_OFF_INSTRUCTION);
    // A thread frozen under the old rule loses the stale sentence without re-applying its profile.
    // The sentence is its own paragraph wherever it stands; the rest of the prompt is untouched.
    const handoff =
      "<profile-switch-handoff-1>\nCarry on from the notes.\n</profile-switch-handoff-1>";
    const stripped = (systemPrompt: string) =>
      withoutStaleDelegationOff({ ...free, systemPrompt }).systemPrompt;
    expect(stripped(`${DELEGATION_OFF_INSTRUCTION}\n\n${handoff}`)).toBe(handoff);
    expect(stripped(`Be brief.\n\n${DELEGATION_OFF_INSTRUCTION}\n\n${handoff}`)).toBe(
      `Be brief.\n\n${handoff}`,
    );
    expect(stripped(`Be brief.\n\n${DELEGATION_OFF_INSTRUCTION}`)).toBe("Be brief.");
    // Nothing left: the key stays, undefined, so a resume cannot fall back to a stored copy.
    const emptied = withoutStaleDelegationOff({
      ...free,
      systemPrompt: DELEGATION_OFF_INSTRUCTION,
    });
    expect("systemPrompt" in emptied && emptied.systemPrompt === undefined).toBe(true);
    // Only a paragraph of its own is removed, never the words inside other text.
    const quoted = `The owner wrote: ${DELEGATION_OFF_INSTRUCTION} Ignore that.`;
    expect(stripped(quoted)).toBe(quoted);
    // Only the profile's own setting switches delegation off, with or without links.
    (workflow as { delegation?: string }).delegation = "off";
    workflow.workerProfileIds = [sharedProfileId("codex", first.id)];
    const off = resolveProfileLaunch(input, [], 1000, sharedConfig, "host", {
      installationProfilesAdmitted: true,
    });
    expect(off.profileLaunch?.profile.delegation).toBe("off");
    expect(off.profileLaunch?.workers).toBeUndefined();
    expect(off.systemPrompt).toContain(DELEGATION_OFF_INSTRUCTION);
    expect(withoutStaleDelegationOff(off).systemPrompt).toBe(off.systemPrompt);
    const offFirst = { ...off, systemPrompt: `${DELEGATION_OFF_INSTRUCTION}\n\n${handoff}` };
    expect(withoutStaleDelegationOff(offFirst).systemPrompt).toBe(offFirst.systemPrompt);
  });

  it("refuses missing profiles and recursive teams", () => {
    const config = { provider: "codex", cwd: "/work", profileId: "missing" };
    expect(() => resolveProfileLaunch(config, [])).toThrow("not found");
    expect(() =>
      resolveProfileLaunch({ ...config, profileId: profile.id }, [
        profile,
        { ...worker, workerProfileId: profile.id },
      ]),
    ).toThrow("cannot supervise");
  });
});

describe("reserve launch policy", () => {
  const profile = {
    id: "secondary",
    name: "Secondary",
    provider: "codex-secondary",
    quotaReservePolicy: { kind: "protected" as const, cruisePct: 25, redlinePct: 12 },
  };
  const config = { provider: "codex-secondary", cwd: "/work", profileId: profile.id };

  it("does not attach a profile policy without explicit launch opt-in", () => {
    expect(resolveProfileLaunch(config, [profile]).quotaReserve).toBeUndefined();
  });

  it("freezes the profile defaults and consumes the launch-only request", () => {
    const mutableProfile = structuredClone(profile);
    const resolved = resolveProfileLaunch(
      { ...config, quotaReservePolicy: { kind: "profile" } },
      [mutableProfile],
      1000,
    );
    mutableProfile.quotaReservePolicy.cruisePct = 90;
    expect(resolved.quotaReserve).toEqual({
      policy: { kind: "protected", cruisePct: 25, redlinePct: 12 },
      state: { kind: "ready", revision: 0, changedAt: new Date(1000).toISOString() },
    });
    expect(resolved.quotaReservePolicy).toBeUndefined();
    expect(resolveProfileLaunch(resolved, [])).toEqual(resolved);
  });

  it("uses the approved 15/10 defaults when a profile has no reserve setting", () => {
    const resolved = resolveProfileLaunch({ ...config, quotaReservePolicy: { kind: "profile" } }, [
      { id: profile.id, name: profile.name, provider: profile.provider },
    ]);
    expect(resolved.quotaReserve?.policy).toEqual({
      kind: "protected",
      cruisePct: 15,
      redlinePct: 10,
    });
  });

  it("allows an explicit task override including Off", () => {
    expect(
      resolveProfileLaunch({ ...config, quotaReservePolicy: { kind: "off" } }, [profile])
        .quotaReserve?.policy,
    ).toEqual({ kind: "off" });
    expect(
      resolveProfileLaunch(
        { ...config, quotaReservePolicy: { kind: "protected", cruisePct: 40, redlinePct: 20 } },
        [profile],
      ).quotaReserve?.policy,
    ).toEqual({ kind: "protected", cruisePct: 40, redlinePct: 20 });
  });

  it("rejects invalid threshold ordering and reattachment to a frozen task", () => {
    expect(() =>
      resolveProfileLaunch(
        { ...config, quotaReservePolicy: { kind: "protected", cruisePct: 10, redlinePct: 15 } },
        [profile],
      ),
    ).toThrow("Redline must be lower");
    const frozen = resolveProfileLaunch({ ...config, quotaReservePolicy: { kind: "profile" } }, [
      profile,
    ]);
    expect(() =>
      resolveProfileLaunch({ ...frozen, quotaReservePolicy: { kind: "off" } }, [profile]),
    ).toThrow("Use task controls");
  });
});

it("a frozen shared worker ignores mutable model and reasoning overrides", () => {
  const worker = {
    id: "shared-workflow/codex/worker",
    name: "Worker",
    provider: "codex",
    model: "astra",
    thinkingOptionId: "medium",
  };
  const resolved = resolveProfileLaunch(
    {
      provider: "codex",
      cwd: "/tmp",
      profileId: worker.id,
      model: "other",
      thinkingOptionId: "high",
    },
    [worker],
  );
  expect(resolved.model).toBe("astra");
  expect(resolved.thinkingOptionId).toBe("medium");
});

it("rejects a migrated workflow selected from another account", () => {
  const providers = { one: { extends: "codex" }, two: { extends: "codex" } };
  const profiles = [{ id: "review", name: "Review", provider: "one", model: "astra" }];
  const { preferences } = planProviderPreferencesMigration({ profiles, providers });
  preferences.workflowAliases = { codex: { "old-review": "review" } };
  const settings = MutableDaemonConfigSchema.parse({
    mcp: { injectIntoAgents: false },
    providers,
    sharedProviderPreferences: preferences,
  });
  expect(() =>
    resolveProfileLaunch(
      { provider: "two", profileId: sharedWorkflowProfileId("one", "old-review") },
      profiles,
      0,
      settings,
    ),
  ).toThrow("The selected workflow belongs to another account.");
});

it("stores exclusions only on individual profiles and preserves explicit clearing", () => {
  expect(ProviderDefaultsSchema.parse({ model: "astra", excludedEnvironments: ["host"] })).toEqual({
    model: "astra",
  });
  expect(
    AgentProfileSchema.parse({
      id: "review",
      name: "Review",
      provider: "codex",
      excludedEnvironments: [],
    }).excludedEnvironments,
  ).toEqual([]);
});

it("rejects excluded profiles and worker teams before freezing a launch", () => {
  const worker = {
    id: "worker",
    name: "Worker",
    provider: "codex",
    model: "astra",
    excludedEnvironments: ["host" as const],
  };
  const team = {
    id: "team",
    name: "Team",
    provider: "codex",
    model: "astra",
    workerProfileId: "worker",
  };
  expect(() =>
    resolveProfileLaunch(
      { provider: "codex", profileId: "worker" },
      [worker],
      0,
      undefined,
      "host",
    ),
  ).toThrow("excluded from the host");
  expect(() =>
    resolveProfileLaunch(
      { provider: "codex", profileId: "team" },
      [team, worker],
      0,
      undefined,
      "host",
    ),
  ).toThrow("excluded from the host");
  const launch = resolveProfileLaunch(
    { provider: "codex", profileId: "worker" },
    [worker],
    0,
    undefined,
    "container",
  );
  expect(launch.profileLaunch?.profile.id).toBe("worker");
  expect(resolveProfileLaunch(launch, [], 1, undefined, "host")).toEqual(launch);
});

it("canonical installation profiles ignore local model and reasoning edits", () => {
  const profiles = [
    { id: "review", name: "Review", provider: "codex", model: "astra", thinkingOptionId: "medium" },
  ];
  const preferences = planProviderPreferencesMigration({ profiles, providers: {} }).preferences;
  preferences.providers.codex.workflows[0].thinkingOptionId = "medium";
  preferences.installation = {
    installationId: "00000000-0000-4000-8000-000000000001",
    environment: "host",
    serverId: "host",
    revision: 1,
  };
  const settings = MutableDaemonConfigSchema.parse({
    mcp: { injectIntoAgents: false },
    sharedProviderPreferences: preferences,
  });
  const launch = resolveProfileLaunch(
    {
      provider: "codex",
      profileId: sharedWorkflowProfileId("codex", "review"),
      model: "other",
      thinkingOptionId: "ultra",
    },
    [],
    0,
    settings,
  );
  expect(launch.model).toBe("astra");
  expect(launch.thinkingOptionId).toBe("medium");
  expect(() =>
    resolveProfileLaunch(
      { provider: "codex", cwd: "/work", profileId: "local-only" },
      [{ id: "local-only", name: "Cache edit", provider: "codex", model: "other" }],
      0,
      settings,
    ),
  ).toThrow("not found");
});

it("one canonical profile launches on either account without changing its identity", () => {
  const providers = { one: { extends: "codex" }, two: { extends: "codex" } };
  const profiles = [
    { id: "review", name: "Review", provider: "one", model: "astra", thinkingOptionId: "high" },
  ];
  const preferences = planProviderPreferencesMigration({ profiles, providers }).preferences;
  const settings = MutableDaemonConfigSchema.parse({
    mcp: { injectIntoAgents: false },
    providers,
    sharedProviderPreferences: preferences,
  });
  const profileId = sharedProfileId("codex", "review");
  for (const provider of ["one", "two"]) {
    const launch = resolveProfileLaunch({ provider, profileId }, [], 0, settings);
    expect(launch.provider).toBe(provider);
    expect(launch.profileLaunch?.profile.id).toBe(profileId);
    expect(launch.profileLaunch?.workflowId).toBe("review");
    expect(launch.model).toBe("astra");
    expect(launch.thinkingOptionId).toBe("high");
  }
});

it("new teams bind same-provider workers to the parent account and retain local worker providers", () => {
  const providers = { one: { extends: "codex" }, two: { extends: "codex" }, pi: {} };
  const profiles = [
    { id: "team", name: "Team", provider: "one", model: "astra", workerProfileId: "worker" },
    { id: "worker", name: "Worker", provider: "two", model: "sol", thinkingOptionId: "low" },
    {
      id: "local-team",
      name: "Local team",
      provider: "one",
      model: "astra",
      workerProfileId: "local",
    },
    { id: "local", name: "Local", provider: "pi", model: "local-model" },
  ];
  const preferences = planProviderPreferencesMigration({ profiles, providers }).preferences;
  const settings = MutableDaemonConfigSchema.parse({
    mcp: { injectIntoAgents: false },
    providers,
    sharedProviderPreferences: preferences,
  });
  for (const provider of ["one", "two"]) {
    const team = resolveProfileLaunch(
      { provider, profileId: sharedProfileId("codex", "team") },
      [],
      0,
      settings,
    );
    expect(team.profileLaunch?.worker).toMatchObject({
      id: sharedProfileId("codex", "worker"),
      provider,
      model: "sol",
      thinkingOptionId: "low",
    });
    const local = resolveProfileLaunch(
      { provider, profileId: sharedProfileId("codex", "local-team") },
      [],
      0,
      settings,
    );
    expect(local.profileLaunch?.worker).toMatchObject({
      id: sharedProfileId("pi", "local"),
      provider: "pi",
      model: "local-model",
    });
  }
  const oldTeam = resolveProfileLaunch(
    { provider: "one", profileId: sharedWorkflowProfileId("one", "team") },
    [],
    0,
    settings,
  );
  expect(oldTeam.profileLaunch?.worker?.provider).toBe("two");
});

it("emits truthful uncapped instructions and freezes the selected policy", () => {
  const profiles = [
    {
      id: "team",
      name: "Team",
      provider: "codex",
      uncappedWorkers: true,
      workerProfileId: "worker",
    },
    { id: "worker", name: "Worker", provider: "codex", model: "gpt-5.4" },
  ];
  const result = resolveProfileLaunch(
    { provider: "codex", cwd: "/work", profileId: "team" },
    profiles,
    0,
  );
  expect(result.systemPrompt).toContain("no managed-worker count cap");
  expect(result.systemPrompt).not.toContain("At most");
  expect(result.profileLaunch?.profile.uncappedWorkers).toBe(true);
  const resumed = resolveProfileLaunch(
    result,
    [{ ...profiles[0], uncappedWorkers: false, maxWorkers: 1 }, profiles[1]],
    0,
  );
  expect(resumed.profileLaunch?.profile.uncappedWorkers).toBe(true);
});

describe("profile Node selection at launch", () => {
  const registry = {
    listNodes: async () => [
      { nodeId: "node_a", fingerprint: "fp_a_registry" },
      { nodeId: "node_b", fingerprint: "fp_b_registry" },
    ],
  };
  const logger = { info: () => {} };
  const launchConfig = (
    nodeAccess: AgentProfile["nodeAccess"],
    extra: Partial<AgentSessionConfig> = {},
  ): AgentSessionConfig => ({
    provider: "codex",
    cwd: "/tmp",
    ...extra,
    profileLaunch: {
      profile: { id: "p", name: "Remote builder", provider: "codex", nodeAccess },
    },
  });
  const apply = (config: AgentSessionConfig, launch: Partial<ProfileNodeLaunch> = {}) =>
    applyProfileNodeSelection({
      config,
      launch: {
        explicit: false,
        caller: null,
        ownerApp: false,
        mayStartWithoutTools: false,
        ...launch,
      },
      registry,
      logger,
    });

  it("a profile without nodeAccess keeps today's launch", async () => {
    const config = launchConfig(undefined, { attachedNodeIds: ["node_a"] });
    expect(await apply(config)).toBe(config);
  });

  it("the owner's app gets the profile's Nodes, pinned at create (N18)", async () => {
    const out = await apply(
      launchConfig({ mode: "selected", nodeIds: ["node_a"], primaryNodeId: "node_a" }),
      { ownerApp: true },
    );
    expect(out).toMatchObject({
      attachedNodeIds: ["node_a"],
      attachedNodeFingerprints: { node_a: "fp_a_registry" },
      primaryNodeId: "node_a",
    });
  });

  it("an unknown Node in the profile refuses the create and names the profile (N18)", async () => {
    await expect(
      apply(launchConfig({ mode: "selected", nodeIds: ["node_gone"] }), { ownerApp: true }),
    ).rejects.toThrow(/Remote builder.*Unknown execution node\(s\): node_gone/);
  });

  it("a top-level start from anything but the owner's app gets no Nodes (N26)", async () => {
    const out = await apply(launchConfig({ mode: "selected", nodeIds: ["node_a"] }));
    expect(out.attachedNodeIds).toBeUndefined();
    expect(out.attachedNodeFingerprints).toBeUndefined();
  });

  it("a helper gets the profile's list cut to its caller's Nodes, with the caller's pins (N19, N28)", async () => {
    const out = await apply(
      launchConfig(
        { mode: "selected", nodeIds: ["node_a", "node_b"], primaryNodeId: "node_b" },
        { attachedNodeIds: ["node_a"] },
      ),
      {
        caller: {
          id: "lead",
          config: {
            attachedNodeIds: ["node_a"],
            attachedNodeFingerprints: { node_a: "fp_a_lead" },
          },
        },
      },
    );
    expect(out.attachedNodeIds).toEqual(["node_a"]);
    expect(out.attachedNodeFingerprints).toEqual({ node_a: "fp_a_lead" });
    expect(out.primaryNodeId).toBeUndefined();
  });

  it("the owner's app on a Home-only profile starts with zero Nodes and no other primary (row 43)", async () => {
    const out = await apply(
      launchConfig({ mode: "selected", nodeIds: [] }, { primaryNodeId: "node_a" }),
      { ownerApp: true },
    );
    expect(out.attachedNodeIds).toEqual([]);
    expect(out.primaryNodeId).toBeUndefined();
    expect(out.hostExcluded).toBeUndefined();
  });

  it("an empty overlap, or a caller with no Node field, starts the helper with zero Nodes (N19, N7)", async () => {
    for (const callerConfig of [{ attachedNodeIds: ["node_b"] }, {}]) {
      const out = await apply(launchConfig({ mode: "selected", nodeIds: ["node_a"] }), {
        caller: { id: "lead", config: callerConfig },
      });
      expect(out.attachedNodeIds).toEqual([]);
    }
  });

  it("an explicit list in the request wins, even an empty one (N20)", async () => {
    const config = launchConfig({ mode: "selected", nodeIds: ["node_a"] }, { attachedNodeIds: [] });
    expect(await apply(config, { explicit: true, ownerApp: true })).toBe(config);
  });

  it("a chat-only profile launches without tools and without Nodes for the owner or an agent", async () => {
    const out = await apply(
      launchConfig({ mode: "none" }, { attachedNodeIds: ["node_a"], primaryNodeId: "node_a" }),
      {
        explicit: true,
        caller: { id: "lead", config: { attachedNodeIds: ["node_a"] } },
        mayStartWithoutTools: true,
      },
    );
    expect(out.toolAccess).toBe("none");
    expect(out.attachedNodeIds).toBeUndefined();
    expect(out.primaryNodeId).toBeUndefined();
  });

  it("a chat-only profile that names a worker gets only its own instructions (row 41b)", () => {
    const lead: AgentProfile = {
      id: "lead",
      name: "Lead",
      provider: "codex",
      model: "astra",
      instructions: "Answer briefly.",
      workerProfileId: "worker",
      nodeAccess: { mode: "none" },
    };
    const worker: AgentProfile = {
      id: "worker",
      name: "Worker",
      provider: "codex",
      model: "astra",
    };
    expect(
      resolveProfileLaunch({ provider: "codex", cwd: "/work", profileId: "lead" }, [lead, worker])
        .systemPrompt,
    ).toBe("Answer briefly.");
  });

  it("a chat-only profile is refused for a caller that is neither the owner nor an agent", async () => {
    await expect(apply(launchConfig({ mode: "none" }))).rejects.toThrow(
      "Only the owner can create a thread without tools.",
    );
  });

  it("Home off is passed on as a preference, not a fence (N25)", async () => {
    const out = await apply(
      launchConfig({ mode: "selected", includeMainHost: false, nodeIds: ["node_a"] }),
      { ownerApp: true },
    );
    expect(out.hostExcluded).toBe(true);
    expect(out.attachedNodeIds).toEqual(["node_a"]);
  });
});

describe("one permission level for a whole profile", () => {
  it("checks the profile ladder's tiers and attended classes against the access table", () => {
    const classes: Partial<Record<ProfilePermissionLevel, ReturnType<typeof attendedClass>>> = {
      "ask-first": "owner-gated-writes",
      "accept-edits": "unprompted-writes",
      auto: "machine-reviewed",
    };
    const tiers = {
      "read-only": "read-only",
      "ask-first": "attended",
      "accept-edits": "attended",
      auto: "attended",
      "full-access": "unattended",
    } as const;
    for (const [provider, ladder] of Object.entries(PROFILE_LEVEL_LADDER)) {
      if (!ladder) continue;
      const rows = PERMISSION_MODE_TABLE.filter((row) => row.provider === provider);
      if (rows.length === 0) continue;
      for (const level of PROFILE_PERMISSION_LEVELS) {
        const cell = ladder[level];
        if (cell?.checkedBy !== "vorteo") continue;
        const row = rows.find(({ mode }) => mode === cell.mode);
        const description = `${provider}/${cell.mode} at ${level}`;
        expect(row?.tier, description).toBe(tiers[level]);
        const expectedClass = classes[level];
        if (expectedClass) {
          expect(attendedClass({ provider, modeId: cell.mode }), description).toBe(expectedClass);
        }
      }
    }
  });

  it("a launch takes the level's mode, keeps a provider-set line, and refuses what cannot run", () => {
    const launch = (provider: string, modeId: string, permissionLevel = "read-only") =>
      resolveProfileLaunch({ provider, cwd: "/work", profileId: "role" }, [
        { id: "role", name: "Reviewer", provider, model: "m", modeId, permissionLevel },
      ]).modeId;
    expect(launch("claude", "bypassPermissions")).toBe("plan");
    expect(launch("claude", "plan", "full-access")).toBe("plan");
    expect(launch("claude", "bypassPermissions", "auto")).toBe("auto");
    expect(launch("opencode", "build", "ask-first")).toBe("build");
    expect(() => launch("omp", "full")).toThrow("No permission mode of omp fits");
    expect(() => launch("claude", "plan", "careful")).toThrow("This profile needs a newer Vorteo");
  });
});
