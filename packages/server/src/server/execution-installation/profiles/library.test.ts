import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import {
  ProfileDeleteImpactSchema,
  InstallationProfilesSnapshotSchema,
  InstallationProfileLibraryPatchSchema,
} from "@getpaseo/protocol/execution-installation";
import { describe, expect, test } from "vitest";
import { launchDelegationOff } from "../../agent/worker-limit.js";
import {
  profileModelSelection,
  profileModels,
  withProfileModels,
  type ProfileLibrary,
} from "@getpaseo/protocol/agent-profile";
import type { ProviderPreferences, SharedProviderPreferences } from "@getpaseo/protocol/messages";
import { resolveProfileReference } from "@getpaseo/protocol/profile-library-migration";
import { resolveProfileLaunch } from "../../agent/create-agent/profile.js";
import { routeNewThreadProfile } from "../../agent/create-agent/profile-route-launch.js";
import { profileModelsForRoute } from "../../agent/account-order/profile-route.js";
import { PersistedConfigSchema } from "../../persisted-config.js";
import { ProfileLibraryInvalid, ProfileListNotSaved, ProfileSaveUnfinished } from "./library.js";
import { ProfileSaveRefused, ProfileSharingConflict } from "./merge.js";
import { planDeletion, profileDigest } from "./unlink.js";
import { readInstallationProfileConfig, type InstallationProfileReader } from "./admission.js";
import {
  InstallationProfiles,
  ProfileRecoverySchema,
  type ProfileRecovery,
  type PendingProfileLibrary,
  type ProfileEnvironment,
  type ProfileSharingJournal,
  type ProfileSharingState,
} from "./service.js";

const installation = {
  installationId: "00000000-0000-4000-8000-000000000001",
  environment: "host" as const,
  serverId: "host",
  revision: 1,
};

function providers(): Record<string, ProviderPreferences> {
  return {
    claude: {
      defaults: { modeId: "default" },
      preferredModels: [],
      preferredThinkingOptions: [],
      defaultWorkflowId: "planner",
      workflows: [
        {
          id: "planner",
          name: "Planner",
          provider: "claude",
          model: "claude-opus-5-5",
          thinkingOptionId: "high",
          instructions: "Plan before you build.",
        },
        { id: "fast-worker", name: "Fast worker", provider: "claude", model: "claude-sonnet-5-5" },
      ],
    },
    codex: {
      defaults: {},
      preferredModels: [],
      preferredThinkingOptions: [],
      defaultWorkflowId: "coder",
      workflows: [{ id: "coder", name: "Coder", provider: "codex", model: "gpt-6.2-sol" }],
    },
  };
}

function projection(groups: Record<string, ProviderPreferences>): SharedProviderPreferences {
  return {
    version: 1,
    revision: 1,
    installation,
    providers: groups,
    legacyProfiles: {
      "planner-on-work-account": {
        provider: "claude",
        providerType: "claude",
        workflowId: "planner",
      },
    },
  };
}

/** Two files, as on disk: the shared-profile state and the separate version 2 list. */
class Journal implements ProfileSharingJournal {
  state: ProfileSharingState;
  library: ProfileLibrary | null = null;
  libraryWrites = 0;
  constructor() {
    const groups = providers();
    this.state = {
      version: 1,
      revision: 1,
      providers: groups,
      provisionedProviders: [],
      sources: {
        host: {
          projection: projection(groups),
          base: groups,
          workflowIds: {},
          error: null,
          conflicts: [],
          conflictValues: [],
          conflictRevision: null,
          retainedWorkflows: {},
        },
      },
    };
  }
  read() {
    return structuredClone(this.state);
  }
  write(state: ProfileSharingState) {
    this.state = structuredClone(state);
  }
  backup() {}
  readLibrary() {
    return structuredClone(this.library);
  }
  writeLibrary(library: ProfileLibrary) {
    this.libraryWrites++;
    this.library = structuredClone(library);
  }
  pending: PendingProfileLibrary | null = null;
  readPendingLibrary() {
    return structuredClone(this.pending);
  }
  writePendingLibrary(pending: PendingProfileLibrary) {
    this.pending = structuredClone(pending);
  }
  clearPendingLibrary() {
    this.pending = null;
  }
}

const restart = (journal: Journal) =>
  new InstallationProfiles(journal, [], installation.installationId);

describe("installation profile library", () => {
  test("migrates once, in its own file, with ids kept and a default", () => {
    const journal = new Journal();
    restart(journal);
    expect(journal.library?.profiles.map((profile) => profile.id)).toEqual([
      "shared-profile/claude/planner",
      "shared-profile/claude/fast-worker",
      "shared-profile/codex/coder",
    ]);
    expect(journal.library?.defaultProfileId).toBe("shared-profile/claude/planner");
    restart(journal);
    expect(journal.libraryWrites).toBe(1);
    expect(JSON.stringify(journal.state)).not.toContain("profileVersion");
  });

  test("an older client's save merges back; what it cannot see survives restarts", async () => {
    const journal = new Journal();
    restart(journal);
    // A library-aware editor added a second acceptable model to Planner.
    const library = structuredClone(journal.library as ProfileLibrary);
    library.profiles[0] = withProfileModels(library.profiles[0], [
      ...profileModels(library.profiles[0]),
      { provider: "codex", model: "gpt-6.2-sol", modeId: "auto" },
    ]);
    library.aliases["old-planner-id"] = "shared-profile/claude/planner";
    journal.library = library;

    const service = restart(journal);
    const groups = structuredClone(journal.state.providers);
    groups.claude.workflows[0].name = "Planner 2";
    groups.claude.workflows.splice(1, 1);
    groups.codex.workflows.push({ id: "reviewer", name: "Reviewer", provider: "codex" });
    await service.patch({ expectedRevision: journal.state.revision, providers: groups });

    for (const current of [journal.library, restart(journal).ownerProfileLibrary()]) {
      const planner = current?.profiles[0];
      expect(planner?.name).toBe("Planner 2");
      expect(planner && profileModels(planner).map((entry) => entry.model)).toEqual([
        "claude-opus-5-5",
        "gpt-6.2-sol",
      ]);
      expect(current?.profiles.map((profile) => profile.id)).toEqual([
        "shared-profile/claude/planner",
        "shared-profile/codex/coder",
        "shared-profile/codex/reviewer",
      ]);
      expect(current?.defaultProfileId).toBe("shared-profile/claude/planner");
      expect(current?.aliases["old-planner-id"]).toBe("shared-profile/claude/planner");
    }
    // The per-provider groups that older coordinators and daemons read hold no version 2 keys.
    expect(JSON.stringify(journal.state)).not.toMatch(/profileVersion|"models"/);
  });

  test("a daemon launches an id only the library still knows", () => {
    const journal = new Journal();
    restart(journal);
    (journal.library as ProfileLibrary).aliases["old-planner-id"] = "shared-profile/claude/planner";
    const service = restart(journal);
    const preferences = service.admission("host");
    const config = {
      mcp: { injectIntoAgents: false },
      providers: {},
      sharedProviderPreferences: preferences,
    };
    const launch = { provider: "claude", profileId: "old-planner-id", cwd: "/work" };
    expect(() => resolveProfileLaunch(launch, [], 0, config as never, "host")).toThrow(
      "Selected profile not found.",
    );
    const admitted = { ...config, profileLibrary: service.profileLibrary("host") };
    const resolved = resolveProfileLaunch(launch, [], 0, admitted as never, "host");
    expect(resolved.profileLaunch?.profile.id).toBe("shared-profile/claude/planner");
    expect(resolved.model).toBe("claude-opus-5-5");
    // The environment's own earlier ids resolve as before.
    const legacy = resolveProfileLaunch(
      { ...launch, profileId: "planner-on-work-account" },
      [],
      0,
      admitted as never,
      "host",
    );
    expect(legacy.model).toBe("claude-opus-5-5");
  });

  test("the daemon keeps the list in memory; its config file stays loadable by older daemons", async () => {
    const journal = new Journal();
    const service = restart(journal);
    const local = {
      mcp: { injectIntoAgents: false },
      sharedProviderPreferences: service.admission("host"),
    };
    const before = structuredClone(local);
    const reader: InstallationProfileReader = {
      read: async () => ({
        ...service.admission("host"),
        profileLibrary: service.profileLibrary("host"),
      }),
    };
    const admitted = await readInstallationProfileConfig(local as never, reader);
    expect(admitted.profileLibrary?.defaultProfileId).toBe("shared-profile/claude/planner");
    expect(admitted.sharedProviderPreferences).not.toHaveProperty("profileLibrary");
    expect(local).toEqual(before);
    // The daemon section of config.json is strict, so an older daemon refuses unknown keys.
    // This parser is unchanged by this change: it is the one an older daemon runs.
    const written = { daemon: { sharedProviderPreferences: local.sharedProviderPreferences } };
    expect(PersistedConfigSchema.safeParse(written).success).toBe(true);
    expect(
      PersistedConfigSchema.safeParse({
        daemon: { ...written.daemon, profileLibrary: admitted.profileLibrary },
      }).success,
    ).toBe(false);
  });
});

describe("saving the list from a client that reads it", () => {
  const plannerWithSol = (library: ProfileLibrary, first: "claude" | "codex" = "claude") => {
    const next = structuredClone(library);
    const claude = {
      provider: "claude",
      model: "claude-opus-5-5",
      thinkingOptionId: "high",
      modeId: "default",
    };
    const codex = {
      provider: "codex",
      model: "gpt-6.2-sol",
      modeId: "auto",
      featureValues: { serviceTier: "fast" },
    };
    next.profiles[0] = withProfileModels(
      next.profiles[0],
      first === "claude" ? [claude, codex] : [codex, claude],
    );
    return next;
  };

  test("an unchanged save changes nothing", async () => {
    const journal = new Journal();
    const service = restart(journal);
    const before = structuredClone(journal.state);
    const library = service.ownerProfileLibrary() as ProfileLibrary;
    await service.patchLibrary({ expectedRevision: before.revision, library });
    expect(journal.state).toEqual(before);
  });

  test("writes the list and keeps the per-provider groups in step in one revision", async () => {
    const journal = new Journal();
    const service = restart(journal);
    const revision = journal.state.revision;
    const library = plannerWithSol(service.ownerProfileLibrary() as ProfileLibrary);
    library.defaultProfileId = "shared-profile/codex/coder";
    library.profiles.push(
      withProfileModels({ id: "shared-profile/codex/scribe", name: "Scribe", provider: "codex" }, [
        { provider: "codex", model: "gpt-6.2-sol" },
      ]),
    );
    const saved = await service.patchLibrary({ expectedRevision: revision, library });
    expect(saved.revision).toBe(revision + 1);
    expect(journal.state.providers.claude.workflows[0]).toEqual(providers().claude.workflows[0]);
    expect(journal.state.providers.codex.defaultWorkflowId).toBe("coder");
    expect(journal.state.providers.codex.workflows.map((workflow) => workflow.id)).toEqual([
      "coder",
      "scribe",
    ]);
    expect(JSON.stringify(journal.state)).not.toMatch(/profileVersion|"models"|legacyIds/);
    const reloaded = restart(journal).ownerProfileLibrary();
    expect(reloaded && profileModels(reloaded.profiles[0]).map((entry) => entry.model)).toEqual([
      "claude-opus-5-5",
      "gpt-6.2-sol",
    ]);
    expect(reloaded?.defaultProfileId).toBe("shared-profile/codex/coder");
  });

  test("an older app saving in between makes the save conflict; a re-read save keeps both", async () => {
    const journal = new Journal();
    const service = restart(journal);
    const read = {
      revision: journal.state.revision,
      library: service.ownerProfileLibrary() as ProfileLibrary,
    };
    const groups = structuredClone(journal.state.providers);
    groups.claude.workflows[0].name = "Planner renamed by an older app";
    await service.patch({ expectedRevision: read.revision, providers: groups });
    await expect(
      service.patchLibrary({
        expectedRevision: read.revision,
        library: plannerWithSol(read.library),
      }),
    ).rejects.toBeInstanceOf(ProfileSharingConflict);

    const reread = service.ownerProfileLibrary() as ProfileLibrary;
    expect(reread.profiles[0].name).toBe("Planner renamed by an older app");
    await service.patchLibrary({
      expectedRevision: journal.state.revision,
      library: plannerWithSol(reread),
    });
    const final = restart(journal).ownerProfileLibrary();
    expect(final?.profiles[0].name).toBe("Planner renamed by an older app");
    expect(final && profileModels(final.profiles[0])).toHaveLength(2);
    expect(journal.state.providers.claude.workflows[0].name).toBe(
      "Planner renamed by an older app",
    );
  });

  test("older readers see the model from the profile's own provider, wherever it sits", async () => {
    const journal = new Journal();
    const service = restart(journal);
    const library = plannerWithSol(service.ownerProfileLibrary() as ProfileLibrary, "codex");
    await service.patchLibrary({ expectedRevision: journal.state.revision, library });
    expect(journal.state.providers.claude.workflows[0].model).toBe("claude-opus-5-5");
    const reloaded = restart(journal).ownerProfileLibrary();
    expect(reloaded && profileModels(reloaded.profiles[0]).map((entry) => entry.provider)).toEqual([
      "codex",
      "claude",
    ]);
  });

  test("moves a profile wholly off its original provider, preserves default & alias launches, and still blocks deletion", async () => {
    const journal = new Journal();
    const service = restart(journal);
    const library = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
    library.profiles[0] = withProfileModels(library.profiles[0], [
      { provider: "codex", model: "gpt-6.2-sol", modeId: "auto" },
    ]);
    const revision = journal.state.revision;
    const saved = await service.patchLibrary({ expectedRevision: revision, library });
    expect(saved.revision).toBe(revision + 1);
    // Legacy Claude group drops Planner because older readers cannot run a Codex model under Claude.
    expect(journal.state.providers.claude.workflows.map((w) => w.id)).toEqual(["fast-worker"]);
    expect(journal.state.providers.claude.defaultWorkflowId).toBe("fast-worker");

    // Library retains Planner with its moved Codex model and keeps it as overall default across restarts.
    const reloaded = restart(journal).ownerProfileLibrary();
    const moved = reloaded?.profiles.find((p) => p.id === "shared-profile/claude/planner");
    expect(moved && profileModels(moved)).toEqual([
      { provider: "codex", model: "gpt-6.2-sol", modeId: "auto" },
    ]);
    expect(reloaded?.defaultProfileId).toBe("shared-profile/claude/planner");

    // An older app editing another provider does not drop or clobber the moved library-only profile.
    const olderGroups = structuredClone(journal.state.providers);
    olderGroups.codex.workflows[0].name = "Coder 2";
    await service.patch({ expectedRevision: journal.state.revision, providers: olderGroups });
    expect(
      service.ownerProfileLibrary()?.profiles.find((p) => p.id === "shared-profile/claude/planner"),
    ).toBeDefined();
    expect(service.ownerProfileLibrary()?.defaultProfileId).toBe("shared-profile/claude/planner");

    // Daemon launches the moved profile by canonical ID and by its legacy alias on Codex, and refuses Claude.
    const admitted = {
      mcp: { injectIntoAgents: false },
      providers: {
        "codex-work": { extends: "codex" },
        "claude-work": { extends: "claude" },
      },
      sharedProviderPreferences: service.admission("host"),
      profileLibrary: service.profileLibrary("host"),
    };
    for (const profileId of ["shared-profile/claude/planner", "planner-on-work-account"]) {
      const resolved = resolveProfileLaunch(
        { provider: "codex-work", profileId, cwd: "/work" },
        [],
        0,
        admitted as never,
        "host",
      );
      expect(resolved.model).toBe("gpt-6.2-sol");
      expect(resolved.modeId).toBe("auto");
    }
    expect(() =>
      resolveProfileLaunch(
        { provider: "claude-work", profileId: "shared-profile/claude/planner", cwd: "/work" },
        [],
        0,
        admitted as never,
        "host",
      ),
    ).toThrow("The selected workflow belongs to another account.");

    // Deleting the moved profile is still refused while legacy profile id `planner-on-work-account` needs it.
    const withoutPlanner = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
    withoutPlanner.profiles = withoutPlanner.profiles.filter(
      (p) => p.id !== "shared-profile/claude/planner",
    );
    withoutPlanner.defaultProfileId = "shared-profile/claude/fast-worker";
    await expect(
      service.patchLibrary({ expectedRevision: journal.state.revision, library: withoutPlanner }),
    ).rejects.toMatchObject({ code: "profile_sharing_refused" });

    // Adding a Claude model back re-projects Planner into the legacy Claude group seamlessly.
    const restoredClaude = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
    restoredClaude.profiles[0] = withProfileModels(restoredClaude.profiles[0], [
      { provider: "codex", model: "gpt-6.2-sol", modeId: "auto" },
      { provider: "claude", model: "claude-opus-5-5" },
    ]);
    await service.patchLibrary({
      expectedRevision: journal.state.revision,
      library: restoredClaude,
    });
    expect(journal.state.providers.claude.workflows.map((w) => w.id)).toContain("planner");
  });

  test("creates, launches, preserves, and deletes a provider-neutral gateway-only profile", async () => {
    const journal = new Journal();
    const service = restart(journal);
    const gatewayProfile = withProfileModels(
      {
        id: "shared-profile/any/framing-estimator",
        name: "Framing Estimator",
        provider: "litellm-openrouter",
      },
      [{ provider: "litellm-openrouter", model: "deepseek-r1" }],
    );
    const library = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
    library.profiles.push(gatewayProfile);
    library.defaultProfileId = gatewayProfile.id;

    await service.patchLibrary({ expectedRevision: journal.state.revision, library });
    // Never creates a bogus "any" group in legacy per-provider preferences.
    expect(journal.state.providers).not.toHaveProperty("any");
    expect(restart(journal).ownerProfileLibrary()?.defaultProfileId).toBe(gatewayProfile.id);

    // Launches on the exact gateway account and refuses unrelated Claude subscriptions.
    const admitted = {
      mcp: { injectIntoAgents: false },
      providers: {
        "litellm-openrouter": { extends: "claude", billingMode: "pay-per-use" },
        "claude-work": { extends: "claude" },
      },
      sharedProviderPreferences: service.admission("host"),
      profileLibrary: service.profileLibrary("host"),
    };
    const launched = resolveProfileLaunch(
      { provider: "litellm-openrouter", profileId: gatewayProfile.id, cwd: "/work" },
      [],
      0,
      admitted as never,
      "host",
    );
    expect(launched.model).toBe("deepseek-r1");
    expect(() =>
      resolveProfileLaunch(
        { provider: "claude-work", profileId: gatewayProfile.id, cwd: "/work" },
        [],
        0,
        admitted as never,
        "host",
      ),
    ).toThrow("The selected workflow belongs to another account.");

    // Deleting the gateway-only profile succeeds cleanly via patchLibrary.
    const deleted = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
    deleted.profiles = deleted.profiles.filter((p) => p.id !== gatewayProfile.id);
    deleted.defaultProfileId = "shared-profile/claude/planner";
    await service.patchLibrary({ expectedRevision: journal.state.revision, library: deleted });
    expect(
      restart(journal)
        .ownerProfileLibrary()
        ?.profiles.some((p) => p.id === gatewayProfile.id),
    ).toBe(false);
  });

  test("reconcileEnvironment strips moved legacy bindings from daemon projection while keeping coordinator aliases", async () => {
    const journal = new Journal();
    const patched: SharedProviderPreferences[] = [];
    const env: ProfileEnvironment = {
      serverId: "host",
      kind: "host",
      read: async () =>
        ({
          mcp: { injectIntoAgents: false },
          providers: {},
          sharedProviderPreferences: journal.state.sources.host.projection,
        }) as never,
      patch: async (patch) => {
        if (patch.sharedProviderPreferences) {
          patched.push(structuredClone(patch.sharedProviderPreferences));
        }
        return {
          mcp: { injectIntoAgents: false },
          providers: {},
          sharedProviderPreferences: patch.sharedProviderPreferences,
        } as never;
      },
    };
    const service = new InstallationProfiles(journal, [env], installation.installationId);
    const library = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
    library.profiles[0] = withProfileModels(library.profiles[0], [
      { provider: "codex", model: "gpt-6.2-sol" },
    ]);
    await service.patchLibrary({ expectedRevision: journal.state.revision, library });
    await service.synchronize();

    expect(patched).toHaveLength(1);
    // Outgoing legacy daemon projection omits the legacy binding whose workflow moved off Claude.
    expect(patched[0].legacyProfiles).not.toHaveProperty("planner-on-work-account");
    // Coordinator still preserves the alias in the admitted profileLibrary for v2 daemons!
    expect(service.profileLibrary("host")?.aliases["planner-on-work-account"]).toBe(
      "shared-profile/claude/planner",
    );
  });
});

describe("fix round 1: storage and migration", () => {
  const twoModels = (library: ProfileLibrary) => {
    const next = structuredClone(library);
    next.profiles[0] = withProfileModels(next.profiles[0], [
      ...profileModels(next.profiles[0]),
      { provider: "codex", model: "gpt-6.2-sol", modeId: "auto" },
    ]);
    return next;
  };

  test("S10: an older app's change of the default survives the next save by a newer app", async () => {
    const journal = new Journal();
    const service = restart(journal);
    // A newer app makes Fast worker the default.
    const first = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
    first.defaultProfileId = "shared-profile/claude/fast-worker";
    await service.patchLibrary({
      expectedRevision: journal.state.revision,
      library: first,
    });
    expect(journal.state.providers.claude.defaultWorkflowId).toBe("fast-worker");
    // An older app sets Planner back as the Claude default, and changes the Codex default.
    const groups = structuredClone(journal.state.providers);
    groups.claude.defaultWorkflowId = "planner";
    groups.codex.workflows.push({
      id: "reviewer",
      name: "Reviewer",
      provider: "codex",
    });
    groups.codex.defaultWorkflowId = "reviewer";
    await service.patch({
      expectedRevision: journal.state.revision,
      providers: groups,
    });
    expect(service.ownerProfileLibrary()?.defaultProfileId).toBe("shared-profile/claude/planner");
    // A newer app re-reads and saves something else: the older app's default stays.
    const reread = service.ownerProfileLibrary() as ProfileLibrary;
    await service.patchLibrary({
      expectedRevision: journal.state.revision,
      library: twoModels(reread),
    });
    expect(journal.state.providers.claude.defaultWorkflowId).toBe("planner");
    // A per-provider default of another provider is not the overall default.
    expect(journal.state.providers.codex.defaultWorkflowId).toBe("reviewer");
    expect(restart(journal).ownerProfileLibrary()?.defaultProfileId).toBe(
      "shared-profile/claude/planner",
    );
  });

  test("N8: a list save whose state write fails leaves the list as it was", async () => {
    const journal = new Journal();
    const service = restart(journal);
    const before = journal.readLibrary();
    const write = journal.write.bind(journal);
    journal.write = () => {
      throw new Error("The disk is full.");
    };
    await expect(
      service.patchLibrary({
        expectedRevision: journal.state.revision,
        library: twoModels(service.ownerProfileLibrary() as ProfileLibrary),
      }),
    ).rejects.toThrow("The disk is full.");
    journal.write = write;
    expect(journal.library).toEqual(before);
    expect(service.ownerProfileLibrary()).toEqual(before);
    expect(restart(journal).ownerProfileLibrary()).toEqual(before);
  });

  test("S6: a refusal that will never succeed is not a revision conflict", async () => {
    const journal = new Journal();
    // An environment whose daemon predates worker teams.
    const older: ProfileEnvironment = {
      serverId: "host",
      kind: "host",
      workerTeams: false,
      read: async () => {
        throw new Error("not read by a save");
      },
      patch: async () => {
        throw new Error("not patched by a save");
      },
    };
    const service = new InstallationProfiles(journal, [older], installation.installationId);
    const groups = structuredClone(journal.state.providers);
    groups.claude.workflows[0].workerProfileIds = ["shared-profile/claude/fast-worker"];
    const refusal = await service
      .patch({ expectedRevision: journal.state.revision, providers: groups })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(refusal).not.toBeInstanceOf(ProfileSharingConflict);
    expect(refusal).toMatchObject({
      code: "profile_sharing_refused",
      message: "Update the Host before changing a worker team.",
    });
    // Deleting a profile an environment's earlier id still names is refused the same way.
    const pruned = structuredClone(journal.state.providers);
    pruned.claude.workflows.splice(0, 1);
    pruned.claude.defaultWorkflowId = "fast-worker";
    const retained = await service
      .patch({ expectedRevision: journal.state.revision, providers: pruned })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(retained).not.toBeInstanceOf(ProfileSharingConflict);
    expect(retained).toMatchObject({ code: "profile_sharing_refused" });
    expect((retained as Error).message).toMatch(/Planner|planner/);
    // A stale revision is still the one conflict.
    await expect(
      service.patch({
        expectedRevision: journal.state.revision - 1,
        providers: groups,
      }),
    ).rejects.toBeInstanceOf(ProfileSharingConflict);
  });

  test("S7: migration issues are kept and announced once, when the list is first written", () => {
    const journal = new Journal();
    const binding = journal.state.sources.host.projection?.legacyProfiles[
      "planner-on-work-account"
    ] as { model?: string | null };
    // An old account-bound id that pinned its own model.
    binding.model = "claude-sonnet-5-5";
    const kept: unknown[] = [];
    Object.assign(journal, {
      writeMigrationIssues: (record: unknown) => kept.push(structuredClone(record)),
    });
    const service = restart(journal);
    expect(kept).toHaveLength(1);
    const issues = (kept[0] as { issues: Array<{ profileId: string; reason: string }> }).issues;
    expect(issues).toEqual(
      expect.arrayContaining([
        {
          profileId: "shared-profile/claude/planner",
          reason: "default-chosen-by-order",
        },
        {
          profileId: "planner-on-work-account",
          reason: "legacy-override-dropped",
        },
      ]),
    );
    const notices = service.takeNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/default-chosen-by-order/);
    expect(service.takeNotices()).toEqual([]);
    // Later starts neither record nor announce them again.
    expect(restart(journal).takeNotices()).toEqual([]);
    expect(kept).toHaveLength(1);
  });

  test("M1: a setting a profile inherits from its provider's defaults keeps following them", async () => {
    const journal = new Journal();
    // Claude's per-provider defaults set every launch field; Follower sets none of them.
    const claude = journal.state.providers.claude;
    claude.defaults = {
      model: "claude-haiku-5-5",
      modeId: "default",
      thinkingOptionId: "medium",
      featureValues: { fastMode: true },
    };
    claude.workflows.push({
      id: "follower",
      name: "Follower",
      provider: "claude",
    });
    const service = restart(journal);
    const id = "shared-profile/claude/follower";
    const entry = () =>
      profileModels(service.ownerProfileLibrary()!.profiles.find((p) => p.id === id)!)[0];
    // The list keeps the model out (inherit); the other launch fields show the group's values.
    expect(entry().model).toBeUndefined();
    expect(entry()).toMatchObject({ modeId: "default", thinkingOptionId: "medium" });
    // A newer app saves the list: the groups still store nothing for Follower, so it inherits.
    const library = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
    library.aliases["old-follower-id"] = id;
    await service.patchLibrary({
      expectedRevision: journal.state.revision,
      library,
    });
    const stored = () => journal.state.providers.claude.workflows.find((w) => w.id === "follower");
    for (const field of ["model", "modeId", "thinkingOptionId", "featureValues"])
      expect(stored()).not.toHaveProperty(field);
    // The owner changes the provider defaults.
    const groups = structuredClone(journal.state.providers);
    groups.claude.defaults = {
      model: "claude-sonnet-5-5",
      modeId: "plan",
      thinkingOptionId: "low",
      featureValues: { fastMode: false },
    };
    await service.patch({
      expectedRevision: journal.state.revision,
      providers: groups,
    });
    const followed = {
      model: "claude-sonnet-5-5",
      modeId: "plan",
      thinkingOptionId: "low",
      featureValues: { fastMode: false },
    };
    expect(entry().model).toBeUndefined();
    expect(entry()).toMatchObject({
      modeId: followed.modeId,
      thinkingOptionId: followed.thinkingOptionId,
      featureValues: followed.featureValues,
    });
    // Launches follow, by the groups and by the list.
    const admitted = {
      mcp: { injectIntoAgents: false },
      providers: {},
      sharedProviderPreferences: service.admission("host"),
      profileLibrary: service.profileLibrary("host"),
    };
    for (const profileId of [id, "old-follower-id"]) {
      const launch = resolveProfileLaunch(
        { provider: "claude", profileId, cwd: "/work" },
        [],
        0,
        admitted as never,
        "host",
      );
      expect(launch).toMatchObject(followed);
    }
    // A further list save still stores nothing for Follower.
    await service.patchLibrary({
      expectedRevision: journal.state.revision,
      library: service.ownerProfileLibrary() as ProfileLibrary,
    });
    for (const field of ["model", "modeId", "thinkingOptionId", "featureValues"])
      expect(stored()).not.toHaveProperty(field);
  });

  describe("N9: a list this build cannot read", () => {
    class Unreadable extends Journal {
      unreadable = true;
      readLibrary() {
        if (this.unreadable) throw new Error("library.json: version 3 is not supported");
        return super.readLibrary();
      }
    }

    test("the coordinator starts without the list, never writes it, and refuses a list save", async () => {
      const journal = new Unreadable();
      const service = restart(journal);
      expect(service.ownerProfileLibrary()).toBeNull();
      expect(service.profileLibrary("host")).toBeUndefined();
      const notices = service.takeNotices();
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("library.json: version 3 is not supported");
      // Per-provider saves still work and never touch the list.
      const groups = structuredClone(journal.state.providers);
      groups.claude.workflows[0].name = "Planner 2";
      groups.claude.defaultWorkflowId = "fast-worker";
      await service.patch({
        expectedRevision: journal.state.revision,
        providers: groups,
      });
      expect(journal.state.providers.claude.workflows[0].name).toBe("Planner 2");
      await expect(
        service.patchLibrary({
          expectedRevision: journal.state.revision,
          library: {
            version: 2,
            defaultProfileId: null,
            aliases: {},
            profiles: [],
          },
        }),
      ).rejects.toMatchObject({ code: "profile_list_unavailable" });
      expect(journal.libraryWrites).toBe(0);
    });

    test("a daemon given no list launches a multi-model id on its per-provider profile and refuses a list-only id", async () => {
      const journal = new Unreadable();
      journal.unreadable = false;
      const ready = restart(journal);
      // Before the list became unreadable it gave Planner a second model and an earlier id.
      const library = twoModels(ready.ownerProfileLibrary() as ProfileLibrary);
      library.aliases["old-planner-id"] = "shared-profile/claude/planner";
      await ready.patchLibrary({
        expectedRevision: journal.state.revision,
        library,
      });
      journal.unreadable = true;
      const service = restart(journal);
      const config = {
        mcp: { injectIntoAgents: false },
        providers: {},
        sharedProviderPreferences: service.admission("host"),
        ...(service.profileLibrary("host")
          ? { profileLibrary: service.profileLibrary("host") }
          : {}),
      };
      const launch = { provider: "claude", cwd: "/work" };
      const planner = resolveProfileLaunch(
        { ...launch, profileId: "shared-profile/claude/planner" },
        [],
        0,
        config as never,
        "host",
      );
      expect(planner.model).toBe("claude-opus-5-5");
      let refusal: unknown = null;
      try {
        resolveProfileLaunch(
          { ...launch, profileId: "old-planner-id" },
          [],
          0,
          config as never,
          "host",
        );
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toMatchObject({ message: "Selected profile not found." });
    });
  });
});

describe("fix round 1: N10: the server refuses lists the resolver or editor cannot handle", () => {
  async function save(edit: (library: ProfileLibrary) => void): Promise<unknown> {
    const journal = new Journal();
    const service = restart(journal);
    const library = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
    edit(library);
    const before = {
      state: structuredClone(journal.state),
      library: journal.readLibrary(),
    };
    const outcome = await service
      .patchLibrary({ expectedRevision: before.state.revision, library })
      .then(
        () => null,
        (error: unknown) => error,
      );
    if (outcome instanceof ProfileLibraryInvalid) {
      expect(journal.state).toEqual(before.state);
      expect(journal.library).toEqual(before.library);
    }
    return outcome;
  }
  const added = (id: string, provider: string) =>
    withProfileModels({ id, name: "Added", provider }, [{ provider, model: "some-model" }]);

  test("an empty or blank name", async () => {
    const error = await save((library) => {
      library.profiles[1].name = "  ";
    });
    expect(error).toBeInstanceOf(ProfileLibraryInvalid);
    expect(error).toMatchObject({
      profileId: "shared-profile/claude/fast-worker",
    });
  });

  test("a malformed % escape is a refusal, not a crash", async () => {
    for (const id of ["shared-profile/claude/half%E0%A4%A", "shared-profile/cla%zzude/x"]) {
      const error = await save((library) => {
        library.profiles.push(added(id, "claude"));
      });
      expect(error).toBeInstanceOf(ProfileLibraryInvalid);
      expect(error).toMatchObject({ profileId: id });
    }
  });

  test("an id whose provider type is unknown", async () => {
    const error = await save((library) => {
      library.profiles.push(added("shared-profile/no-such-provider/helper", "no-such-provider"));
    });
    expect(error).toBeInstanceOf(ProfileLibraryInvalid);
    expect(error).toMatchObject({
      profileId: "shared-profile/no-such-provider/helper",
    });
    // A built-in provider without a group yet is known.
    expect(
      await save((library) => {
        library.profiles.push(added("shared-profile/opencode/helper", "opencode"));
      }),
    ).toBeNull();
  });

  test("the same model twice in one profile", async () => {
    const error = await save((library) => {
      library.profiles[0] = withProfileModels(library.profiles[0], [
        {
          provider: "claude",
          model: "claude-opus-5-5",
          thinkingOptionId: "high",
        },
        {
          provider: "claude",
          model: "claude-opus-5-5",
          thinkingOptionId: "low",
        },
      ]);
    });
    expect(error).toBeInstanceOf(ProfileLibraryInvalid);
    expect(error).toMatchObject({ profileId: "shared-profile/claude/planner" });
  });

  test("a model that cannot run at the profile's permission level", async () => {
    const error = await save((library) => {
      library.profiles[0] = withProfileModels(
        { ...library.profiles[0], permissionLevel: "read-only" },
        [
          { provider: "claude", model: "claude-opus-5-5", modeId: "plan" },
          { provider: "omp", model: "local", modeId: "full" },
        ],
      );
    });
    expect(error).toBeInstanceOf(ProfileLibraryInvalid);
    expect(error).toMatchObject({ profileId: "shared-profile/claude/planner" });
  });
});

test("a profile with no model of its own stays inherit in the list while its group names a default model", async () => {
  const journal = new Journal();
  // The Claude group names a default model; two profiles set none of their own.
  journal.state.providers.claude.defaults = { modeId: "default", model: "claude-sonnet-5-5" };
  journal.state.providers.claude.workflows.push({
    id: "migrated-plain",
    name: "Migrated plain",
    provider: "claude",
  });
  const service = restart(journal);
  // One saved through the editor's list save (the PUT route calls patchLibrary).
  const library = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
  library.profiles.push(
    withProfileModels(
      { id: "shared-profile/claude/gate-plain", name: "Plain", provider: "claude" },
      [{ provider: "claude" }],
    ),
  );
  await service.patchLibrary({ expectedRevision: journal.state.revision, library });
  const lists = {
    stored: journal.library,
    owner: service.ownerProfileLibrary(),
    daemon: service.profileLibrary("host"),
    restarted: restart(journal).ownerProfileLibrary(),
  };
  for (const [where, list] of Object.entries(lists)) {
    for (const id of ["shared-profile/claude/gate-plain", "shared-profile/claude/migrated-plain"]) {
      const profile = list?.profiles.find((candidate) => candidate.id === id);
      expect({ where, id, model: profile && profileModels(profile)[0].model }).toEqual({
        where,
        id,
        model: undefined,
      });
      expect(profile && profileModelSelection(profile)).toBe("inherit");
    }
  }
  // The groups keep both inheriting, and a launch still runs the group's default model.
  for (const id of ["gate-plain", "migrated-plain"]) {
    const stored = journal.state.providers.claude.workflows.find((w) => w.id === id);
    expect(stored).not.toHaveProperty("model");
  }
  const admitted = {
    mcp: { injectIntoAgents: false },
    providers: {},
    sharedProviderPreferences: service.admission("host"),
    profileLibrary: service.profileLibrary("host"),
  };
  const launch = resolveProfileLaunch(
    { provider: "claude", profileId: "shared-profile/claude/gate-plain", cwd: "/work" },
    [],
    0,
    admitted as never,
    "host",
  );
  expect(launch.model).toBe("claude-sonnet-5-5");
});

test("the daemon's list delivers a no-model profile as inherit, so the profile route does not route it", async () => {
  const journal = new Journal();
  journal.state.providers.claude.defaults = { modeId: "default", model: "claude-sonnet-5-5" };
  const service = restart(journal);
  const library = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
  library.profiles.push(
    withProfileModels(
      { id: "shared-profile/claude/gate-plain", name: "Plain", provider: "claude" },
      [{ provider: "claude" }],
    ),
  );
  await service.patchLibrary({ expectedRevision: journal.state.revision, library });
  // What the daemon holds after admission with ?profileLibrary=1.
  const reader: InstallationProfileReader = {
    read: async () => ({
      ...service.admission("host"),
      profileLibrary: service.profileLibrary("host"),
    }),
  };
  const local = { mcp: { injectIntoAgents: false }, providers: {} };
  const settings = await readInstallationProfileConfig(
    { ...local, sharedProviderPreferences: service.admission("host") } as never,
    reader,
  );
  const delivered = settings.profileLibrary?.profiles.find(
    (profile) => profile.id === "shared-profile/claude/gate-plain",
  );
  expect(delivered && profileModels(delivered)[0]).not.toHaveProperty("model");
  expect(delivered && profileModelSelection(delivered)).toBe("inherit");
  // The route reads no account facts for it and returns the launch unchanged.
  const reads: unknown[] = [];
  const built = { provider: "claude", model: "claude-sonnet-5-5", cwd: "/work" };
  const routed = await routeNewThreadProfile({
    config: { profileId: "shared-profile/claude/gate-plain", provider: "claude" },
    built: built as never,
    settings: settings as never,
    readFacts: async (input) => {
      reads.push(input);
      throw new Error("a no-model profile is not routed");
    },
  });
  expect(reads).toEqual([]);
  expect(routed).toMatchObject(built);
});

describe("G1: a model the owner pins that equals the group's default model stays pinned", () => {
  const OPUS = "claude-opus-5-5";
  const SONNET = "claude-sonnet-5-5";
  async function saved(edit: (library: ProfileLibrary) => void) {
    const journal = new Journal();
    journal.state.providers.claude.defaults = { modeId: "default", model: OPUS };
    journal.state.providers.claude.workflows.push({
      id: "was-plain",
      name: "Was plain",
      provider: "claude",
    });
    const service = restart(journal);
    const library = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
    edit(library);
    await service.patchLibrary({ expectedRevision: journal.state.revision, library });
    const lists = {
      stored: journal.library,
      owner: service.ownerProfileLibrary(),
      daemon: service.profileLibrary("host"),
      restarted: restart(journal).ownerProfileLibrary(),
    };
    return { journal, lists };
  }
  const models = (list: ProfileLibrary | null | undefined, id: string) => {
    const profile = list?.profiles.find((candidate) => candidate.id === id);
    return profile ? profileModelsForRoute(profile)?.models.map((entry) => entry.model) : null;
  };

  test("a new profile [default, other] keeps its first model, and the route tries it first", async () => {
    const id = "shared-profile/claude/ordered";
    const { journal, lists } = await saved((library) => {
      library.profiles.push(
        withProfileModels({ id, name: "Ordered", provider: "claude" }, [
          { provider: "claude", model: OPUS },
          { provider: "claude", model: SONNET },
        ]),
      );
    });
    for (const [where, list] of Object.entries(lists))
      expect({ where, models: models(list, id) }).toEqual({ where, models: [OPUS, SONNET] });
    const stored = journal.state.providers.claude.workflows.find((w) => w.id === "ordered");
    expect(stored?.model).toBe(OPUS);
  });

  test("a single-model pin equal to the default stays pinned, also on a profile that inherited before", async () => {
    const id = "shared-profile/claude/pinned";
    const { journal, lists } = await saved((library) => {
      library.profiles.push(
        withProfileModels({ id, name: "Pinned", provider: "claude" }, [
          { provider: "claude", model: OPUS },
        ]),
      );
      for (const [index, profile] of library.profiles.entries()) {
        if (profile.id !== "shared-profile/claude/was-plain") continue;
        library.profiles[index] = withProfileModels(profile, [{ provider: "claude", model: OPUS }]);
      }
    });
    for (const [where, list] of Object.entries(lists)) {
      for (const pinned of [id, "shared-profile/claude/was-plain"]) {
        const profile = list?.profiles.find((candidate) => candidate.id === pinned);
        expect({ where, pinned, selection: profile && profileModelSelection(profile) }).toEqual({
          where,
          pinned,
          selection: "exact",
        });
        expect(models(list, pinned)).toEqual([OPUS]);
      }
    }
    for (const workflowId of ["pinned", "was-plain"])
      expect(journal.state.providers.claude.workflows.find((w) => w.id === workflowId)?.model).toBe(
        OPUS,
      );
  });

  test("a profile saved with no model still stays inherit", async () => {
    const id = "shared-profile/claude/plain";
    const { journal, lists } = await saved((library) => {
      library.profiles.push(
        withProfileModels({ id, name: "Plain", provider: "claude" }, [{ provider: "claude" }]),
      );
    });
    for (const [where, list] of Object.entries(lists)) {
      const profile = list?.profiles.find((candidate) => candidate.id === id);
      expect({ where, selection: profile && profileModelSelection(profile) }).toEqual({
        where,
        selection: "inherit",
      });
    }
    expect(
      journal.state.providers.claude.workflows.find((w) => w.id === "plain"),
    ).not.toHaveProperty("model");
  });
});

describe("review round 1: the list and the groups never disagree", () => {
  const OPUS = { provider: "claude", model: "claude-opus-5-5", thinkingOptionId: "high" };
  const SONNET = { provider: "claude", model: "claude-sonnet-5-5" };
  const planner = (library: ProfileLibrary | null | undefined) =>
    library?.profiles.find((profile) => profile.id === "shared-profile/claude/planner");
  const keys = (library: ProfileLibrary | null | undefined) => {
    const found = planner(library);
    return found ? profileModels(found).map((entry) => entry.model) : null;
  };
  const failingLibraryWrites = (journal: Journal) => {
    const write = journal.writeLibrary.bind(journal);
    journal.writeLibrary = () => {
      throw new Error("The disk is full.");
    };
    return () => {
      journal.writeLibrary = write;
    };
  };

  test("a failed list write after an older app's rename keeps the rename; a list save waits for the list file, then both apps save again", async () => {
    const journal = new Journal();
    const service = restart(journal);
    service.takeNotices();
    const restore = failingLibraryWrites(journal);
    const groups = structuredClone(journal.state.providers);
    groups.claude.workflows[0].name = "Planner 2";
    // The older app's save is applied and answers normally.
    const saved = await service.patch({
      expectedRevision: journal.state.revision,
      providers: groups,
    });
    expect(saved.revision).toBe(journal.state.revision);
    expect(planner(service.ownerProfileLibrary())?.name).toBe("Planner 2");
    expect(service.takeNotices().join(" ")).toContain("could not be written");
    // A newer app reads that revision and saves an unrelated edit while library.json still cannot
    // be written: the save is refused and both files are put back, so the groups are unchanged.
    const library = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
    library.profiles[1] = { ...library.profiles[1], name: "Quick worker" };
    const revision = journal.state.revision;
    await expect(service.patchLibrary({ expectedRevision: revision, library })).rejects.toThrow(
      ProfileListNotSaved,
    );
    expect(journal.state.revision).toBe(revision);
    expect(journal.state.providers.claude.workflows[0].name).toBe("Planner 2");
    expect(journal.state.providers.claude.workflows[1].name).toBe("Fast worker");
    expect(journal.pending).toBeNull();
    // Once the disk recovers, the same save goes through, with the rename kept.
    restore();
    await service.patchLibrary({ expectedRevision: revision, library });
    expect(journal.state.providers.claude.workflows[1].name).toBe("Quick worker");
    expect(planner(journal.library)?.name).toBe("Planner 2");
    expect(journal.pending).toBeNull();
    // The older app saves again on the current revision.
    const again = structuredClone(journal.state.providers);
    again.codex.workflows[0].name = "Coder 2";
    await service.patch({ expectedRevision: journal.state.revision, providers: again });
    expect(planner(service.ownerProfileLibrary())?.name).toBe("Planner 2");
    expect(restart(journal).ownerProfileLibrary()).toEqual(service.ownerProfileLibrary());
  });

  test("a failed list write never stops the coordinator from starting; the next pass writes it", async () => {
    const journal = new Journal();
    const restore = failingLibraryWrites(journal);
    const service = restart(journal);
    expect(service.ownerProfileLibrary()?.profiles).toHaveLength(3);
    expect(service.takeNotices().join(" ")).toContain("could not be written");
    expect(journal.library).toBeNull();
    restore();
    await service.synchronize();
    expect(journal.library).toEqual(service.ownerProfileLibrary());
  });

  test("an older app choosing a model the profile already lists swaps it into place, and an unrelated save still succeeds", async () => {
    const journal = new Journal();
    const service = restart(journal);
    const library = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
    library.profiles[0] = withProfileModels(library.profiles[0], [OPUS, SONNET]);
    await service.patchLibrary({ expectedRevision: journal.state.revision, library });
    // The older app sees Planner as Opus and changes its model to Sonnet, with its own effort.
    const groups = structuredClone(journal.state.providers);
    groups.claude.workflows[0].model = "claude-sonnet-5-5";
    groups.claude.workflows[0].thinkingOptionId = "low";
    await service.patch({ expectedRevision: journal.state.revision, providers: groups });
    expect(keys(service.ownerProfileLibrary())).toEqual(["claude-sonnet-5-5", "claude-opus-5-5"]);
    expect(profileModels(planner(service.ownerProfileLibrary()) as never)[0]).toMatchObject({
      model: "claude-sonnet-5-5",
      thinkingOptionId: "low",
    });
    // A newer app edits another profile and saves the whole list.
    const next = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
    next.profiles[2] = { ...next.profiles[2], name: "Coder 2" };
    await service.patchLibrary({ expectedRevision: journal.state.revision, library: next });
    expect(journal.state.providers.codex.workflows[0].name).toBe("Coder 2");
  });

  test("a failed list save that removed a fallback model keeps it after a restart, at the committed revision", async () => {
    const journal = new Journal();
    const service = restart(journal);
    // Planner: Alpha (Opus), then the fallback Extra (Sonnet).
    const library = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
    library.profiles[0] = withProfileModels(library.profiles[0], [OPUS, SONNET]);
    await service.patchLibrary({ expectedRevision: journal.state.revision, library });
    const committed = journal.state.revision;
    // The owner changes Alpha to Beta and removes Extra; the groups write fails, and so does any
    // further list write.
    const edited = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
    edited.profiles[0] = withProfileModels(edited.profiles[0], [
      { provider: "claude", model: "claude-haiku-5-5" },
    ]);
    const write = journal.write.bind(journal);
    const writeLibrary = journal.writeLibrary.bind(journal);
    let libraryWrites = 0;
    journal.write = () => {
      throw new Error("The disk is full.");
    };
    // Any list write made before the groups succeeds; every later one (a write-back) fails.
    journal.writeLibrary = (value) => {
      libraryWrites += 1;
      if (libraryWrites > 1) throw new Error("The disk is full.");
      writeLibrary(value);
    };
    await expect(
      service.patchLibrary({ expectedRevision: committed, library: edited }),
    ).rejects.toThrow("The disk is full.");
    journal.write = write;
    journal.writeLibrary = writeLibrary;
    expect(keys(service.ownerProfileLibrary())).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
    const restarted = restart(journal);
    expect(journal.state.revision).toBe(committed);
    expect(keys(restarted.ownerProfileLibrary())).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
    expect(journal.pending).toBeNull();
  });

  // An unfinished list save: its list write failed and so did putting its groups back, so its
  // list is only in the pending record.
  async function unfinishedSaveOnlyPending(journal: Journal) {
    const service = restart(journal);
    const restore = failingLibraryWrites(journal);
    const write = journal.write.bind(journal);
    let groupWrites = 0;
    journal.write = (next) => {
      groupWrites += 1;
      if (groupWrites > 1) throw new Error("The disk is full.");
      write(next);
    };
    const library = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
    library.profiles[0] = withProfileModels(library.profiles[0], [OPUS, SONNET]);
    await expect(
      service.patchLibrary({ expectedRevision: journal.state.revision, library }),
    ).rejects.toThrow(ProfileSaveUnfinished);
    journal.write = write;
    expect(journal.pending?.revision).toBe(journal.state.revision);
    expect(keys(journal.library)).toEqual(["claude-opus-5-5"]);
    return { service, restore };
  }

  test("a later older-app save waits until an unfinished save's list is on disk; the fallback survives a restart", async () => {
    const journal = new Journal();
    const { service, restore } = await unfinishedSaveOnlyPending(journal);
    const revision = journal.state.revision;
    const groups = structuredClone(journal.state.providers);
    groups.claude.workflows[0].name = "Planner 2";
    await expect(service.patch({ expectedRevision: revision, providers: groups })).rejects.toThrow(
      ProfileListNotSaved,
    );
    expect(journal.state.revision).toBe(revision);
    expect(keys(restart(journal).ownerProfileLibrary())).toEqual([
      "claude-opus-5-5",
      "claude-sonnet-5-5",
    ]);
    // Once the list can be written, the same save goes through and keeps the fallback.
    restore();
    await service.patch({ expectedRevision: revision, providers: groups });
    expect(journal.pending).toBeNull();
    const restarted = restart(journal).ownerProfileLibrary();
    expect(planner(restarted)?.name).toBe("Planner 2");
    expect(keys(restarted)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
  });

  test("a later list save that would fail never replaces an unfinished save's pending record", async () => {
    const journal = new Journal();
    const { service } = await unfinishedSaveOnlyPending(journal);
    const confirmed = structuredClone(journal.pending);
    const next = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
    next.profiles[1] = { ...next.profiles[1], name: "Quick worker" };
    journal.write = () => {
      throw new Error("The disk is full.");
    };
    await expect(
      service.patchLibrary({ expectedRevision: journal.state.revision, library: next }),
    ).rejects.toThrow(ProfileListNotSaved);
    expect(journal.pending).toEqual(confirmed);
    delete (journal as Partial<Journal>).write;
    expect(keys(restart(journal).ownerProfileLibrary())).toEqual([
      "claude-opus-5-5",
      "claude-sonnet-5-5",
    ]);
  });

  describe("a list save at every failure point, then a restart or a rollback", () => {
    const HAIKU = { provider: "claude", model: "claude-haiku-5-5" };
    const CONFIRMED = ["claude-opus-5-5", "claude-sonnet-5-5"];
    const SAVED = ["claude-haiku-5-5", "claude-opus-5-5"];
    type Fault =
      | "none"
      | "pending"
      | "groups"
      | "groups-landed"
      | "list"
      | "list-landed"
      | "list-and-undo"
      | "list-landed-restore-fails"
      | "list-fails-groups-restore-landed"
      | "clear";
    // A copy of the three files, read by a fresh coordinator with working writes.
    const disk = (from: Journal) =>
      Object.assign(new Journal(), {
        state: structuredClone(from.state),
        library: structuredClone(from.library),
        pending: structuredClone(from.pending),
      });
    const answeredSaved = () => "saved";
    const ignore = () => undefined;
    const answerOf = (error: unknown) =>
      error instanceof ProfileSaveUnfinished ? "unfinished" : "refused";
    function inject(journal: Journal, fault: Fault): void {
      const full = (): never => {
        throw new Error("The disk is full.");
      };
      const write = Journal.prototype.write.bind(journal);
      const writeLibrary = Journal.prototype.writeLibrary.bind(journal);
      let groupWrites = 0;
      if (fault === "pending") journal.writePendingLibrary = full;
      if (fault === "groups") journal.write = full;
      // Lands, then throws, once (as a failed chmod or fsync after the rename).
      if (fault === "groups-landed")
        journal.write = (next) => {
          write(next);
          groupWrites += 1;
          if (groupWrites === 1) full();
        };
      if (fault === "list" || fault === "list-and-undo") journal.writeLibrary = full;
      if (fault === "list-landed")
        journal.writeLibrary = (library) => {
          writeLibrary(library);
          full();
        };
      // The groups write works once; putting them back fails.
      if (fault === "list-and-undo")
        journal.write = (next) => {
          groupWrites += 1;
          if (groupWrites > 1) full();
          write(next);
        };
      // Review round 5 (a): the new list replaces the old one, then its flush fails; putting the
      // old list back fails before its rename; putting the groups back works.
      let listWrites = 0;
      if (fault === "list-landed-restore-fails")
        journal.writeLibrary = (library) => {
          listWrites += 1;
          if (listWrites > 1) full();
          writeLibrary(library);
          full();
        };
      // Review round 5 (b): the list write fails before its rename; putting the groups back lands,
      // then throws.
      if (fault === "list-fails-groups-restore-landed") {
        journal.writeLibrary = full;
        journal.write = (next) => {
          groupWrites += 1;
          write(next);
          if (groupWrites > 1) full();
        };
      }
      if (fault === "clear") journal.clearPendingLibrary = full;
    }

    test.each([
      { fault: "none", answer: "saved", after: SAVED },
      { fault: "pending", answer: "refused", after: CONFIRMED },
      { fault: "groups", answer: "refused", after: CONFIRMED },
      { fault: "groups-landed", answer: "refused", after: CONFIRMED },
      { fault: "list", answer: "refused", after: CONFIRMED },
      { fault: "list-landed", answer: "refused", after: CONFIRMED },
      { fault: "list-and-undo", answer: "unfinished", after: SAVED },
      { fault: "list-landed-restore-fails", answer: "unfinished", after: CONFIRMED },
      { fault: "list-fails-groups-restore-landed", answer: "refused", after: CONFIRMED },
      { fault: "clear", answer: "saved", after: SAVED },
    ] as const)(
      "$fault: answered $answer, then restart and rollback",
      async ({ fault, answer, after }) => {
        const journal = new Journal();
        const service = restart(journal);
        const confirmed = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
        confirmed.profiles[0] = withProfileModels(confirmed.profiles[0], [OPUS, SONNET]);
        await service.patchLibrary({
          expectedRevision: journal.state.revision,
          library: confirmed,
        });
        const edited = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
        edited.profiles[0] = withProfileModels(edited.profiles[0], [HAIKU, OPUS]);
        inject(journal, fault);
        const result = await service
          .patchLibrary({ expectedRevision: journal.state.revision, library: edited })
          .then(answeredSaved, answerOf);
        expect(result).toBe(answer);
        // What the coordinator serves now matches the disk, in revision and in models.
        const restarted = restart(disk(journal));
        expect(service.snapshot()?.revision).toBe(restarted.snapshot()?.revision);
        expect(keys(restarted.ownerProfileLibrary())).toEqual(after);
        expect(keys(service.ownerProfileLibrary())).toEqual(after);
        // A synchronization pass, then a restart, keeps it.
        await service.synchronize().catch(ignore);
        expect(keys(service.ownerProfileLibrary())).toEqual(after);
        expect(keys(restart(disk(journal)).ownerProfileLibrary())).toEqual(after);
        // A coordinator from before the list renames Planner in the groups alone.
        const rolledBack = disk(journal);
        const groups = structuredClone(rolledBack.state.providers);
        groups.claude.workflows[0].name = "Planner 2";
        rolledBack.state = {
          ...rolledBack.state,
          revision: rolledBack.state.revision + 1,
          providers: groups,
        };
        const reupgraded = restart(rolledBack).ownerProfileLibrary();
        expect(planner(reupgraded)?.name).toBe("Planner 2");
        // Nothing answered "saved" or "refused" may change; an unfinished save may be half applied.
        if (answer !== "unfinished") expect(keys(reupgraded)).toEqual(after);
      },
    );
  });

  test("a rename that would make two profiles of one provider identical is refused, naming it", async () => {
    const journal = new Journal();
    const service = restart(journal);
    const library = structuredClone(service.ownerProfileLibrary() as ProfileLibrary);
    // Fast worker becomes another "Planner" with the same settings and a further Codex model.
    library.profiles[1] = withProfileModels(
      {
        ...library.profiles[1],
        name: "Planner",
        instructions: "Plan before you build.",
        modeId: "default",
      },
      [
        { ...OPUS, modeId: "default" },
        { provider: "codex", model: "gpt-6.2-sol" },
      ],
    );
    const refusal = await service
      .patchLibrary({ expectedRevision: journal.state.revision, library })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(refusal).toBeInstanceOf(ProfileLibraryInvalid);
    expect(refusal).toMatchObject({ profileId: "shared-profile/claude/fast-worker" });
    expect(service.ownerProfileLibrary()?.profiles).toHaveLength(3);
  });
});

test("a list editor without worker controls preserves raw overrides on rename and reorder", async () => {
  const journal = new Journal();
  const group = journal.state.providers.claude;
  group.defaults.maxWorkers = 3;
  group.workflows[0].quotaReservePolicy = { kind: "protected", cruisePct: 20, redlinePct: 5 };
  Object.assign(group.workflows[0], {
    workerProfileIds: [],
    workerProfileId: "",
    workerAccount: "",
    uncappedWorkers: false,
  });
  const service = restart(journal);
  const library = service.ownerProfileLibrary()!;
  const planner = library.profiles[0];
  planner.name = "New name";
  delete planner.workerProfileIds;
  delete planner.workerAccount;
  delete planner.quotaReservePolicy;
  planner.maxWorkers = 2;
  planner.uncappedWorkers = true;
  library.profiles.reverse();
  const saved = await service.patchLibrary({
    expectedRevision: 1,
    library,
    preserveWorkerSettings: true,
  });
  expect(saved.providers.claude.workflows[1]).toEqual({
    ...group.workflows[0],
    name: planner.name,
  });
  expect(
    restart(journal)
      .ownerProfileLibrary()
      ?.profiles.map((p) => p.id),
  ).toEqual(library.profiles.map((p) => p.id));
});

class RecoveryJournal extends Journal {
  receipts = new Map<string, string>();
  writeRecovery(record: ProfileRecovery) {
    this.receipts.set(record.operationId, JSON.stringify(record));
  }
  readRecovery(id: string) {
    return ProfileRecoverySchema.parse(JSON.parse(this.receipts.get(id) ?? "null"));
  }
}

function deletionFixture() {
  const journal = new RecoveryJournal();
  const profileId = "shared-profile/claude/fast-worker";
  const other = "shared-profile/claude/other";
  const { claude, codex } = journal.state.providers;
  claude.workflows.push({ id: "other", provider: "claude", model: "fast", name: "Other" });
  Object.assign(claude.workflows[0], {
    workerProfileIds: [other, profileId],
    workerProfileId: other,
    maxWorkers: 1,
  });
  codex.defaults = {
    workerProfileId: profileId,
    workerAccount: "claude",
    quotaReservePolicy: { kind: "protected", cruisePct: 19, redlinePct: 12 },
  };
  const source = journal.state.sources.host.projection!;
  source.workflowWorkerBindings = { codex: { coder: "shared-workflow/local/fast-worker" } };
  source.legacyProfiles["old-coder"] = {
    provider: "codex",
    providerType: "codex",
    workflowId: "coder",
    workerProfileId: profileId,
  };
  const { host, open } = openRecoveryJournal(journal);
  return { journal, host, open, other, request: { expectedRevision: 1, profileId } };
}

function openRecoveryJournal(journal: RecoveryJournal) {
  const host: ProfileEnvironment = {
    serverId: "host",
    kind: "host",
    workerTeams: true,
    workerAccounts: true,
    uncappedManagedWorkers: true,
    async read() {
      throw new Error("No daemon");
    },
    async patch() {
      throw new Error("No daemon");
    },
  };
  const open = () => new InstallationProfiles(journal, [host], installation.installationId);
  return { host, open };
}

test("only confirmed deletion detaches inherited and later members, preserving denial and undo after restart", async () => {
  const { journal, open, host, request, other } = deletionFixture();
  const service = open();
  const before = journal.read();
  const library = journal.readLibrary()!;
  const legacy = InstallationProfileLibraryPatchSchema.parse({
    expectedRevision: 1,
    library: { ...library, profiles: library.profiles.filter((p) => p.id !== request.profileId) },
  });
  await expect(service.patchLibrary(legacy)).rejects.toThrow();
  const impact = ProfileDeleteImpactSchema.parse(await service.previewDeletion(request));
  expect(impact.providerDefaults).toEqual(["codex"]);
  expect(impact.requiresConfirmation).toBe(true);
  expect(impact.defaultChanged).toBe(true);
  expect(impact.defaultChanges).toEqual([
    { kind: "helpers", provider: "codex", previous: [impact.target], replacement: [] },
  ]);
  expect(impact.affected.map((p) => p.remaining.map((r) => r.id))).toEqual([[other], []]);
  const confirmed = { ...request, confirmation: impact.confirmation };
  await expect(
    service.deleteProfile({ ...confirmed, confirmation: "0".repeat(64) }),
  ).rejects.toBeInstanceOf(ProfileSharingConflict);
  await expect(
    service.deleteProfile({ ...confirmed, confirmation: "é".repeat(64) }),
  ).rejects.toBeInstanceOf(ProfileSharingConflict);
  host.workerTeams = false;
  expect(service.snapshot()?.profileUnlink).toBe(false);
  await expect(service.deleteProfile(confirmed)).rejects.toThrow();
  host.workerTeams = true;
  expect(journal.read()).toEqual(before);
  expect(journal.receipts.size).toBe(0);
  const saved = InstallationProfilesSnapshotSchema.parse(await service.deleteProfile(confirmed));
  expect(saved.providers.claude.workflows[0]).toMatchObject({
    workerProfileIds: [other],
    workerProfileId: other,
    maxWorkers: 1,
  });
  expect(saved.providers.codex.defaults).toEqual({
    quotaReservePolicy: before.providers.codex.defaults.quotaReservePolicy,
    workerProfileIds: [],
    workerProfileId: "",
  });
  expect(service.admission("host").workflowWorkerBindings?.codex).toEqual({});
  expect(service.admission("host").legacyProfiles["old-coder"].workerProfileId).toBeUndefined();
  const config = MutableDaemonConfigSchema.parse({
    mcp: { injectIntoAgents: false },
    providers: {},
    sharedProviderPreferences: service.admission("host"),
  });
  const launch = resolveProfileLaunch(
    { provider: "codex", cwd: "/work", profileId: "shared-profile/codex/coder" },
    [],
    0,
    config,
    "host",
    { installationProfilesAdmitted: true },
  );
  // No links left: the thread chooses its own workers; only delegation off stops it.
  expect(launch.profileLaunch?.workers).toBeUndefined();
  expect(launchDelegationOff(launch.profileLaunch)).toBe(false);
  await expect(service.deleteProfile(confirmed)).rejects.toBeInstanceOf(ProfileSharingConflict);
  const undo = { expectedRevision: saved.revision, operationId: saved.profileUndo!.operationId };
  const restored = await open().undoDeletion(undo);
  expect(restored.revision).toBe(3);
  expect(restored.providers).toEqual(before.providers);
  expect(restored.profileLibrary).toEqual(library);
  expect(open().admission("host").workflowWorkerBindings).toEqual(
    before.sources.host.projection?.workflowWorkerBindings,
  );
  await expect(open().undoDeletion(undo)).rejects.toBeInstanceOf(ProfileSharingConflict);
});

test("recovery receipt precedes all changes and a crash after state promotion keeps Undo until another edit", async () => {
  const { journal, request, open } = deletionFixture();
  const service = open();
  const { confirmation } = await service.previewDeletion(request);
  const save = journal.writeRecovery.bind(journal);
  journal.writeRecovery = () => {
    throw new Error("disk full");
  };
  await expect(service.deleteProfile({ ...request, confirmation })).rejects.toBeInstanceOf(
    ProfileListNotSaved,
  );
  expect(journal.state.revision).toBe(1);
  expect(journal.pending).toBeNull();
  journal.writeRecovery = save;
  const write = journal.write.bind(journal);
  const list = journal.writeLibrary.bind(journal);
  journal.writeLibrary = () => {
    throw new Error("offline");
  };
  journal.write = (state) => {
    if (state.revision === 1) throw new Error("offline");
    write(state);
  };
  await expect(service.deleteProfile({ ...request, confirmation })).rejects.toBeInstanceOf(
    ProfileSaveUnfinished,
  );
  journal.write = write;
  journal.writeLibrary = list;
  // A state with the same groups but different bindings must not consume the pending list.
  const mixed = new RecoveryJournal();
  mixed.state = journal.read();
  mixed.state.sources.host.projection!.legacyProfiles["old-coder"].workerProfileId =
    request.profileId;
  mixed.library = journal.readLibrary();
  mixed.pending = journal.readPendingLibrary();
  expect(restart(mixed).ownerProfileLibrary()).toBeNull();
  expect(mixed.pending).toEqual(journal.pending);
  const recovered = open();
  const undo = recovered.snapshot()!.profileUndo!;
  expect(journal.pending).toBeNull();
  expect(
    open()
      .ownerProfileLibrary()
      ?.profiles.some((p) => p.id === request.profileId),
  ).toBe(false);
  expect(journal.receipts.size).toBe(1);
  const library = recovered.ownerProfileLibrary()!;
  library.profiles[0].name = "Later edit";
  await recovered.patchLibrary({ expectedRevision: 2, library, preserveWorkerSettings: true });
  await expect(
    recovered.undoDeletion({ operationId: undo.operationId, expectedRevision: 3 }),
  ).rejects.toBeInstanceOf(ProfileSharingConflict);
  expect(open().ownerProfileLibrary()?.profiles[0].name).toBe("Later edit");
});

test("deleting another provider's default reports its replacement even when the installation default stays put", async () => {
  const journal = new RecoveryJournal();
  const { open } = openRecoveryJournal(journal);
  const service = open();
  const request = { profileId: "shared-profile/codex/coder", expectedRevision: 1 };
  const impact = ProfileDeleteImpactSchema.parse(await service.previewDeletion(request));
  const saved = await service.deleteProfile({ ...request, confirmation: impact.confirmation });
  expect(saved.providers.codex.defaultWorkflowId).toBeNull();
  expect(saved.profileLibrary?.defaultProfileId).toBe("shared-profile/claude/planner");
  expect(impact.defaultChanged).toBe(true);
  expect(impact.requiresConfirmation).toBe(true);
  expect(impact.defaultChanges).toEqual([
    { kind: "provider", provider: "codex", previous: impact.target, replacement: null },
  ]);
});

test("every deletion needs confirmation by name, even with no additional link or default impact", async () => {
  const journal = new RecoveryJournal();
  journal.state.sources.host.projection!.legacyProfiles = {};
  const { open } = openRecoveryJournal(journal);
  const service = open();
  const plain = { profileId: "shared-profile/claude/fast-worker", expectedRevision: 1 };
  const preview = await service.previewDeletion(plain);
  expect(preview).toMatchObject({
    requiresConfirmation: false,
    defaultChanges: [],
    defaultChanged: false,
    affected: [],
  });
  // No default moves in either direction of a direct link.
  const linked = new RecoveryJournal();
  linked.state.providers.claude.workflows[1].workerProfileId = "shared-profile/codex/coder";
  linked.state.providers.codex.defaultWorkflowId = null;
  const other = openRecoveryJournal(linked).open();
  expect(await other.previewDeletion(plain)).toMatchObject({
    requiresConfirmation: true,
    defaultChanged: false,
    outgoingHelpers: [{ id: "shared-profile/codex/coder" }],
  });
  expect(
    await other.previewDeletion({ ...plain, profileId: "shared-profile/codex/coder" }),
  ).toMatchObject({
    requiresConfirmation: true,
    defaultChanged: false,
    affected: [{ id: plain.profileId }],
  });
  const saved = await service.deleteProfile({ ...plain, confirmation: preview.confirmation });
  const restored = await open().undoDeletion({
    operationId: saved.profileUndo!.operationId,
    expectedRevision: saved.revision,
  });
  const library = restored.profileLibrary!;
  const [planner, fast, coder] = library.profiles;
  const replacement = withProfileModels(
    { id: "shared-profile/codex/other", name: "Other", provider: "codex" },
    [{ provider: "codex", model: "other" }],
  );
  library.profiles = [planner, replacement, fast, coder];
  const reopened = open();
  const revision = (await reopened.patchLibrary({ expectedRevision: restored.revision, library }))
    .revision;
  const request = { profileId: planner.id, expectedRevision: revision };
  const impact = await reopened.previewDeletion(request);
  expect(impact.requiresConfirmation).toBe(true);
  expect(impact.defaultChanges).toMatchObject([
    { kind: "installation", previous: { id: planner.id }, replacement: { id: replacement.id } },
    {
      kind: "provider",
      provider: "claude",
      previous: { id: planner.id },
      replacement: { id: fast.id },
    },
    {
      kind: "provider",
      provider: "codex",
      previous: { id: coder.id },
      replacement: { id: replacement.id },
    },
  ]);
  const deleted = await reopened.deleteProfile({ ...request, confirmation: impact.confirmation });
  expect(deleted.providers.claude.defaultWorkflowId).toBe("fast-worker");
  expect(deleted.providers.codex.defaultWorkflowId).toBe("other");
  expect(deleted.profileLibrary?.defaultProfileId).toBe(replacement.id);
});

test("recovery digest ignores source key order but detects changed bindings", () => {
  const journal = new Journal();
  const library = restart(journal).ownerProfileLibrary()!;
  const state = journal.read();
  const host = state.sources.host;
  const container = structuredClone(host);
  container.projection!.legacyProfiles = {};
  state.sources = { host, container };
  const digest = profileDigest(state, library);
  state.sources = { container, host };
  expect(profileDigest(state, library)).toBe(digest);
  container.projection!.workflowWorkerBindings = {
    claude: { planner: "shared-profile/claude/fast-worker" },
  };
  expect(profileDigest(state, library)).not.toBe(digest);
});

test("deleting with a replacement moves earlier ids, helper links and the default in one save, and undo restores them", async () => {
  const journal = new RecoveryJournal();
  const planner = "shared-profile/claude/planner";
  const fast = "shared-profile/claude/fast-worker";
  const coder = "shared-profile/codex/coder";
  const { claude, codex } = journal.state.providers;
  const lead = "shared-profile/claude/lead";
  // One of each kind of reference: a group's default helper (which Coder inherits), the
  // default, and the fixture's earlier id (planner-on-work-account).
  codex.defaults = { workerProfileId: planner };
  claude.workflows.push({
    id: "lead",
    name: "Lead",
    provider: "claude",
    model: "claude-opus-5-5",
    workerProfileIds: [fast],
  });
  const { open } = openRecoveryJournal(journal);
  const service = open();
  const request = { expectedRevision: 1, profileId: planner };
  await expect(service.previewDeletion(request)).rejects.toThrow();
  await expect(
    service.previewDeletion({ ...request, replacementProfileId: planner }),
  ).rejects.toThrow();
  expect(service.snapshot()?.profileReassign).toBe(true);
  // The last remaining profile stays, whatever the interface offers.
  const only = { ...service.ownerProfileLibrary()!, aliases: {} };
  only.profiles = only.profiles.filter((p) => p.id === planner);
  expect(() => planDeletion(journal.read(), only, planner)).toThrow(ProfileSaveRefused);
  // A profile with helpers of its own cannot be a helper: the links are removed, the rest moves.
  const toLead = await service.previewDeletion({ ...request, replacementProfileId: lead });
  expect(toLead.helperLinksRemoved).toBe(true);
  expect(toLead.movedEarlierIds).toEqual(["planner-on-work-account"]);
  const move = { ...request, replacementProfileId: fast };
  const impact = ProfileDeleteImpactSchema.parse(await service.previewDeletion(move));
  expect(impact.replacement?.id).toBe(fast);
  expect(impact.movedEarlierIds).toEqual(["planner-on-work-account"]);
  expect(journal.read().revision).toBe(1);
  const saved = InstallationProfilesSnapshotSchema.parse(
    await service.deleteProfile({ ...move, confirmation: impact.confirmation }),
  );
  const library = saved.profileLibrary!;
  expect(impact.helperLinksRemoved).toBeUndefined();
  expect(library.profiles.map((p) => p.id)).toEqual([fast, lead, coder]);
  expect(library.defaultProfileId).toBe(fast);
  expect(saved.providers.claude.defaultWorkflowId).toBe("fast-worker");
  expect(library.aliases).toMatchObject({ [planner]: fast, "planner-on-work-account": fast });
  expect(saved.providers.codex.defaults.workerProfileId).toBe(fast);
  // A thread, schedule or role saved with either id still launches, now as the heir.
  const daemon = service.profileLibrary("host")!;
  for (const id of [planner, "planner-on-work-account"])
    expect(resolveProfileReference(daemon, id)?.id).toBe(fast);
  expect(service.admission("host").legacyProfiles["planner-on-work-account"]).toMatchObject({
    providerType: "claude",
    workflowId: "fast-worker",
  });

  // A heir of another provider: the groups cannot name it, so the list's alias carries the ids.
  const again = { expectedRevision: saved.revision, profileId: fast, replacementProfileId: coder };
  const second = await service.previewDeletion(again);
  const moved = await service.deleteProfile({ ...again, confirmation: second.confirmation });
  expect(moved.profileLibrary?.profiles.map((p) => p.id)).toEqual([lead, coder]);
  expect(moved.profileLibrary?.defaultProfileId).toBe(coder);
  for (const id of [planner, fast, "planner-on-work-account"])
    expect(resolveProfileReference(service.profileLibrary("host")!, id)?.id).toBe(coder);
  // Lead's helper is now Coder, and Coder never becomes its own helper.
  expect(moved.providers.claude.workflows[0].workerProfileIds).toEqual([coder]);
  expect(moved.providers.codex.workflows[0].workerProfileIds).toEqual([]);
  expect(service.admission("host").legacyProfiles["planner-on-work-account"]).toBeUndefined();

  const restored = await open().undoDeletion({
    expectedRevision: moved.revision,
    operationId: moved.profileUndo!.operationId,
  });
  expect(restored.profileLibrary).toEqual(library);
  expect(restored.providers).toEqual(saved.providers);
  expect(service.admission("host").legacyProfiles).toBeDefined();
});
