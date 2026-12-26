import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readSharedAccountOrder } from "../../agent/account-order/shared-order.js";
import { resolveStructuredGenerationProvidersFromEntries } from "../../agent/structured-generation-providers.js";
import { stampAccountOrderPlaces } from "./account-order-places.js";
import { expect, test, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { InstallationProvider } from "@getpaseo/protocol/installation-provider";
import {
  InstallationSettingsSnapshotSchema,
  effectiveTimeZone,
} from "@getpaseo/protocol/installation-settings";
import { DEFAULT_TERMINAL_PROFILES } from "@getpaseo/protocol/terminal-profiles";
import type { InstallationConfig } from "../config.js";
import { SettingsEnvironmentFake, SettingsJournalFake } from "./fakes.js";
import { createInstallationSettings } from "./runtime.js";
import {
  InstallationSettingsConflict,
  InstallationSettingsInvalidUpdate,
  InstallationSettingsNotInitialized,
  InstallationSettingsService,
} from "./service.js";

function fixture(warn?: (message: string) => void) {
  const host = new SettingsEnvironmentFake("host");
  const container = new SettingsEnvironmentFake("container");
  const journal = new SettingsJournalFake();
  const service = new InstallationSettingsService(
    journal,
    [host, container],
    Date.now,
    undefined,
    warn,
  );
  return { host, container, journal, service };
}

test("an account on the Host alone never leaves a legacy container unfinished or reaches it", async () => {
  const { service, host, container, journal } = fixture();
  const initial = await service.reconcile();
  const account = (creationId: string, environments: string[]) => ({
    id: `managed/${creationId}`,
    providerType: "codex",
    accountSetup: { provider: "codex" as const, creationId },
    bindings: Object.fromEntries(environments.map((id) => [id, `codex-account-${creationId}`])),
    policy: { label: "Shared account", enabled: true },
  });
  const hostOnly = account("4b0c7d1e-2a3f-4c5d-8e6f-7a8b9c0d1e2f", ["host"]);
  const both = account("5c1d8e2f-3b4a-4d6e-9f7a-8b9c0d1e2f3a", ["host", "container"]);
  await service.update({
    expectedRevision: initial.revision,
    settings: { appendSystemPrompt: "Shared instruction", providerDefinitions: [hostOnly] },
  });
  const settled = { pendingRevision: null, error: null };
  const added = await service.reconcile();
  expect(added.sources).toMatchObject({ host: settled, container: settled });
  expect(host.accountCreations).toEqual([hostOnly.bindings.host]);
  // The container gets the other settings and nothing of the account: no entry, home or key.
  expect(container.config.appendSystemPrompt).toBe("Shared instruction");
  expect(container.accountCreations).toEqual([]);
  expect(container.config.providers).toEqual({});

  // An account set up in both still has to be ready in both.
  container.rejectAccountSetupFor = [both.id];
  const restored = new InstallationSettingsService(journal, [host, container]);
  expect((await restored.reconcile()).sources.container).toMatchObject(settled);
  await restored.update({
    expectedRevision: restored.snapshot().revision,
    settings: { providerDefinitions: [hostOnly, both] },
  });
  const waiting = await restored.reconcile();
  expect(waiting.sources).toMatchObject({
    host: settled,
    container: { pendingRevision: waiting.revision, error: "account_binding_unavailable" },
  });
  container.rejectAccountSetupFor = [];
  expect((await restored.reconcile()).sources.container).toMatchObject(settled);
  expect(container.accountCreations).toEqual([both.bindings.container]);

  // An account the owner excluded there is switched off there and stays on for the Host.
  await restored.update({
    expectedRevision: restored.snapshot().revision,
    settings: {
      resourceExclusions: {
        container: { providerIds: [both.id], terminalProfileIds: [], metadataProviderIds: [] },
      },
    },
  });
  expect((await restored.reconcile()).sources.container).toMatchObject(settled);
  expect(container.config.providers[both.bindings.container!]?.enabled).toBe(false);
  expect(host.config.providers[both.bindings.host!]?.enabled).toBe(true);
});

test("shared skill choices are durable before projection and removal approvals are consumed once", async () => {
  const { service, host, container, journal } = fixture();
  await service.reconcile();
  host.skillOps = [{ kind: "delete", name: "beta" }];
  container.skillOps = [{ kind: "delete", name: "beta" }];
  const selection = { mode: "custom" as const, skills: ["alpha"] };
  const preview = await service.previewSkills(selection);
  expect(preview.host?.confirmationRequired).toEqual({ removals: ["beta"] });
  expect(host.patches).toEqual([]);
  await service.update({ expectedRevision: 1, settings: { skills: { selection } } });
  expect(journal.state?.settings?.skills).toEqual({ selection });
  const waiting = await service.reconcile();
  expect(waiting.sources.host.error).toBe("skill_removal_review_required");
  expect(host.patches).toEqual([]);
  await service.update({
    expectedRevision: 2,
    settings: { skills: { selection } },
    confirmedSkillRemovals: { host: ["beta"], container: ["beta"] },
  });
  container.offline = true;
  await service.reconcile();
  expect(host.config.skills).toEqual({ selection });
  expect(host.skillConfirmations).toEqual([["beta"]]);
  container.offline = false;
  const reconnected = await service.reconcile();
  expect(reconnected.sources.container.error).toBe("skill_removal_review_required");
  expect(container.patches).toEqual([]);
  await service.update({
    expectedRevision: 2,
    settings: { skills: { selection } },
    confirmedSkillRemovals: { container: ["beta"] },
  });
  const applied = await service.reconcile();
  expect(applied.sources.container.pendingRevision).toBeNull();
  expect(container.config.skills).toEqual({ selection });
  expect(JSON.stringify(journal.state)).not.toContain("confirmedSkillRemovals");
});

test("metadata policy follows the verified account binding across different local IDs", async () => {
  const warnings: string[] = [];
  const { service, host, container } = fixture((message) => warnings.push(message));
  const accountId = "71fca551-79a4-4af9-b9e6-9ec7222f9e1d";
  host.config.providers = {
    "host-second": { extends: "codex", label: "Same label", installationAccountId: accountId },
    "host-first": { extends: "codex", label: "Same label" },
  };
  container.config.providers = {
    "dev-second": { extends: "codex", label: "Different label", installationAccountId: accountId },
  };
  container.config.metadataGeneration.providers = [
    { provider: "dev-second", model: "chosen-model" },
  ];
  const initial = await service.reconcile();
  expect(initial.conflicts?.fields).toEqual(["providerDefinitions", "metadataGeneration"]);
  const desired = initial.conflicts!.candidates.container.metadataGeneration;
  expect(desired.providers).toEqual([
    { provider: `installation-account/${accountId}`, model: "chosen-model" },
  ]);
  await service.update({
    expectedRevision: initial.revision,
    settings: {
      metadataGeneration: desired,
      providerDefinitions: initial.conflicts!.candidates.container.providerDefinitions,
    },
  });
  const applied = await service.reconcile();
  expect(applied.sources.host.pendingRevision).toBeNull();
  expect(host.config.metadataGeneration.providers).toEqual([
    { provider: "host-second", model: "chosen-model" },
  ]);
  expect(container.config.metadataGeneration.providers).toEqual([
    { provider: "dev-second", model: "chosen-model" },
  ]);
  delete host.config.providers["host-second"];
  // The account has no local entry on Host now. Host leaves it unapplied and names it, keeps
  // its private metadata options for recovery, and still applies every other shared setting.
  await service.update({
    expectedRevision: applied.revision,
    settings: { appendSystemPrompt: "Still applied" },
  });
  const unavailable = await service.reconcile();
  expect(unavailable.sources.host.pendingRevision).toBe(unavailable.revision);
  expect(unavailable.sources.host.error).toBe("account_binding_unavailable");
  expect(container.config.appendSystemPrompt).toBe("Still applied");
  expect(unavailable.settings?.metadataGeneration).toEqual(desired);
  expect(host.config.appendSystemPrompt).toBe("Still applied");
  // The withheld account keeps its place under its shared reference. An empty list would mean
  // Automatic to the daemon, so the owner's Manual choice must not empty: no other account on
  // Host becomes eligible for metadata.
  const withheld = `installation-account/${accountId}`;
  expect(host.config.metadataGeneration.providers).toEqual([
    { provider: withheld, model: "chosen-model" },
  ]);
  const eligible = resolveStructuredGenerationProvidersFromEntries({
    daemonConfig: host.config,
    providerEntries: [
      {
        provider: "host-first",
        status: "ready",
        enabled: true,
        models: [{ provider: "host-first", id: "claude-haiku-2026", label: "Haiku" }],
      },
    ],
  });
  expect(eligible.map((entry) => entry.provider)).toEqual([withheld]);
  expect(host.config.installationResourceBindings?.metadataProviders).toEqual([
    { provider: "host-second", model: "chosen-model" },
  ]);
  // Named in the log once for the revision, however many passes follow.
  await service.reconcile();
  const named = warnings.filter(
    (message) => message.includes(`account/${accountId}`) && message.includes("host"),
  );
  expect(named).toHaveLength(1);
});

test("a metadata account chosen while it was unusable is picked up when it returns", async () => {
  const { service, host, container } = fixture();
  const accountId = "71fca551-79a4-4af9-b9e6-9ec7222f9e1d";
  host.config.providers = {
    "host-account": { extends: "codex", label: "Account", installationAccountId: accountId },
  };
  container.config.providers = {
    "dev-account": { extends: "codex", label: "Account", installationAccountId: accountId },
  };
  const initial = await service.reconcile();
  expect(initial.conflicts).toBeUndefined();
  // Host loses the account, and only then is it chosen for metadata: Host has no saved
  // metadata options for it, so nothing but the provider id differs when it returns.
  const account = host.config.providers["host-account"];
  delete host.config.providers["host-account"];
  await service.update({
    expectedRevision: initial.revision,
    settings: {
      metadataGeneration: {
        providers: [{ provider: `installation-account/${accountId}`, model: "chosen-model" }],
      },
    },
  });
  await service.reconcile();
  expect(host.config.metadataGeneration.providers).toEqual([
    { provider: `installation-account/${accountId}`, model: "chosen-model" },
  ]);
  host.config.providers["host-account"] = account;
  const returned = await service.reconcile();
  expect(host.config.metadataGeneration.providers).toEqual([
    { provider: "host-account", model: "chosen-model" },
  ]);
  expect(returned.sources.host).toMatchObject({ pendingRevision: null, error: null });
});

test("provider exclusions suspend metadata locally and restore private bindings when enabled", async () => {
  const { service, host, container, journal } = fixture();
  const accountId = "71fca551-79a4-4af9-b9e6-9ec7222f9e1d";
  host.config.providers = {
    "host-account": { extends: "codex", label: "Account", installationAccountId: accountId },
  };
  container.config.providers = {
    "dev-account": { extends: "codex", label: "Account", installationAccountId: accountId },
  };
  const hostMetadata = { provider: "host-account", model: "m", token: "host-private" };
  const devMetadata = { provider: "dev-account", model: "m", token: "dev-private" };
  host.config.metadataGeneration.providers = [hostMetadata];
  container.config.metadataGeneration.providers = [devMetadata];
  const initial = await service.reconcile();
  const definitions = initial.settings!.providerDefinitions!;
  const definition = definitions.find((entry) => entry.accountId === accountId)!;
  await service.update({
    expectedRevision: initial.revision,
    settings: {
      resourceExclusions: {
        host: { terminalProfileIds: [], metadataProviderIds: [], providerIds: [definition.id] },
      },
    },
  });
  const excluded = await service.reconcile();
  expect(excluded.sources.host).toEqual({
    appliedRevision: excluded.revision,
    pendingRevision: null,
    error: null,
  });
  expect(host.config.metadataGeneration.providers).toEqual([]);
  expect(host.config.installationResourceBindings?.metadataProviders).toEqual([hostMetadata]);
  expect(container.config.metadataGeneration.providers).toEqual([devMetadata]);
  expect(excluded.settings?.metadataGeneration).toEqual(initial.settings?.metadataGeneration);
  const hostBinding = host.config.providers["host-account"];
  delete host.config.providers["host-account"];
  const recovered = new InstallationSettingsService(journal, [host, container]);
  const absent = await recovered.reconcile();
  expect(absent.sources.host.pendingRevision).toBeNull();
  expect(host.config.installationResourceBindings?.metadataProviders).toEqual([hostMetadata]);
  expect(host.config.providers["host-account"]).toBeUndefined();
  host.config.providers["host-account"] = hostBinding;
  await recovered.update({
    expectedRevision: excluded.revision,
    settings: { resourceExclusions: {} },
  });
  const restored = await recovered.reconcile();
  expect(restored.sources.host.pendingRevision).toBeNull();
  expect(host.config.metadataGeneration.providers).toEqual([hostMetadata]);
  await recovered.update({
    expectedRevision: restored.revision,
    settings: {
      providerDefinitions: definitions.map((entry) => ({
        ...entry,
        policy: { ...entry.policy, enabled: false },
      })),
    },
  });
  const disabled = await recovered.reconcile();
  expect(disabled.sources.host.pendingRevision).toBeNull();
  expect(disabled.sources.container.pendingRevision).toBeNull();
  expect(host.config.metadataGeneration.providers).toEqual([]);
  expect(container.config.metadataGeneration.providers).toEqual([]);
  await recovered.update({
    expectedRevision: disabled.revision,
    settings: { providerDefinitions: definitions },
  });
  const enabled = await recovered.reconcile();
  expect(enabled.sources.host.pendingRevision).toBeNull();
  expect(enabled.sources.container.pendingRevision).toBeNull();
  expect(host.config.metadataGeneration.providers).toEqual([hostMetadata]);
  expect(container.config.metadataGeneration.providers).toEqual([devMetadata]);
  expect(JSON.stringify(journal.state)).not.toContain("private");
});

test("equal initial policy is backed up and applied without config writes or polling churn", async () => {
  const { service, host, container, journal } = fixture();
  const snapshot = await service.reconcile();
  expect(snapshot.revision).toBe(1);
  expect(snapshot.settings?.pluginsEnabled).toBe(false);
  expect(snapshot.settings?.terminalProfiles).toEqual(DEFAULT_TERMINAL_PROFILES);
  expect(snapshot.sources.host).toEqual({ appliedRevision: 1, pendingRevision: null, error: null });
  expect(snapshot.sources.container).toEqual(snapshot.sources.host);
  expect(host.patches).toEqual([]);
  expect(container.patches).toEqual([]);
  expect(journal.backups.map((backup) => backup.reason)).toEqual(["initial-migration"]);
  expect(await service.reconcile()).toEqual(snapshot);
  expect(InstallationSettingsSnapshotSchema.parse(snapshot)).toEqual(snapshot);
});

test("unset terminal profiles retain built-ins and differ from an explicitly empty list", async () => {
  const { service, host, container } = fixture();
  container.config.terminalProfiles = [];
  const migration = await service.reconcile();
  expect(migration.settings).toBeNull();
  expect(migration.conflicts?.fields).toEqual(["terminalProfiles"]);
  expect(migration.conflicts?.candidates.host.terminalProfiles).toEqual(DEFAULT_TERMINAL_PROFILES);
  expect(migration.conflicts?.candidates.container.terminalProfiles).toEqual([]);
  expect(host.patches).toEqual([]);
  await service.update({
    expectedRevision: 1,
    settings: { terminalProfiles: Array.from(DEFAULT_TERMINAL_PROFILES) },
  });
  await service.reconcile();
  expect(host.config.terminalProfiles).toBeUndefined();
  expect(container.config.terminalProfiles).toEqual(DEFAULT_TERMINAL_PROFILES);
});

test("owner edits are durable before projection and stale concurrent edits are rejected", async () => {
  const { service, host, container, journal } = fixture();
  await service.reconcile();
  const [first, stale] = await Promise.allSettled([
    service.update({ expectedRevision: 1, settings: { appendSystemPrompt: "Shared policy" } }),
    service.update({ expectedRevision: 1, settings: { autoArchiveAfterMerge: true } }),
  ]);
  expect(first.status).toBe("fulfilled");
  expect(stale.status).toBe("rejected");
  if (stale.status === "rejected")
    expect(stale.reason).toBeInstanceOf(InstallationSettingsConflict);
  expect(journal.state?.settings?.appendSystemPrompt).toBe("Shared policy");
  expect(service.snapshot().sources.host.pendingRevision).toBe(2);
  expect(host.patches).toEqual([]);
  const applied = await service.reconcile();
  expect(host.config.appendSystemPrompt).toBe("Shared policy");
  expect(container.config.appendSystemPrompt).toBe("Shared policy");
  expect(applied.sources.container.appliedRevision).toBe(2);
});

test("initial differences require explicit revisioned resolution and never pick host values", async () => {
  const { service, host, container, journal } = fixture();
  host.config.appendSystemPrompt = "Host instructions";
  container.config.appendSystemPrompt = "Container instructions";
  host.config.autoArchiveAfterMerge = true;
  const migration = await service.reconcile();
  expect(migration.settings).toBeNull();
  expect(migration.conflicts?.fields).toEqual(["appendSystemPrompt", "autoArchiveAfterMerge"]);
  expect(migration.conflicts?.candidates.container.appendSystemPrompt).toBe(
    "Container instructions",
  );
  expect(host.patches).toEqual([]);
  expect(container.patches).toEqual([]);
  await expect(
    service.update({ expectedRevision: 1, settings: { appendSystemPrompt: "Chosen" } }),
  ).rejects.toMatchObject({ fields: ["autoArchiveAfterMerge"] });
  expect(service.snapshot()).toEqual(migration);
  const restored = new InstallationSettingsService(journal, [host, container]);
  await restored.update({
    expectedRevision: 1,
    settings: { appendSystemPrompt: "Chosen", autoArchiveAfterMerge: false },
  });
  await restored.reconcile();
  expect(host.config.appendSystemPrompt).toBe("Chosen");
  expect(container.config.appendSystemPrompt).toBe("Chosen");
  expect(host.config.autoArchiveAfterMerge).toBe(false);
});

test("initial offline environments block migration and owner writes without partial import", async () => {
  const { service, host, container, journal } = fixture();
  container.offline = true;
  const snapshot = await service.reconcile();
  expect(snapshot.revision).toBe(0);
  expect(snapshot.settings).toBeNull();
  expect(snapshot.sources.container.error).toBe("read_failed");
  expect(JSON.stringify(snapshot)).not.toContain("private diagnostic");
  await expect(
    service.update({ expectedRevision: 0, settings: { pluginsEnabled: true } }),
  ).rejects.toBeInstanceOf(InstallationSettingsNotInitialized);
  expect(journal.backups).toEqual([]);
  expect(host.patches).toEqual([]);
  container.offline = false;
  expect((await service.reconcile()).settings).not.toBeNull();
});

test("subsequent environment drift is repaired from canonical policy rather than imported", async () => {
  const { service, host, container } = fixture();
  await service.reconcile();
  host.config.appendSystemPrompt = "Unmanaged edit";
  container.config.autoArchiveAfterMerge = true;
  const snapshot = await service.reconcile();
  expect(snapshot.revision).toBe(1);
  expect(snapshot.settings?.appendSystemPrompt).toBe("");
  expect(host.config.appendSystemPrompt).toBe("");
  expect(container.config.autoArchiveAfterMerge).toBe(false);
});

test("partial projection persists pending errors and restart retries only outstanding writes", async () => {
  const { service, host, container, journal } = fixture();
  await service.reconcile();
  await service.update({ expectedRevision: 1, settings: { enableTerminalAgentHooks: true } });
  container.rejectPatch = true;
  const partial = await service.reconcile();
  expect(partial.sources.host).toEqual({ appliedRevision: 2, pendingRevision: null, error: null });
  expect(partial.sources.container).toEqual({
    appliedRevision: 1,
    pendingRevision: 2,
    error: "patch_failed",
  });
  expect(JSON.stringify(partial)).not.toContain("private patch diagnostic");
  // An environment that keeps refusing is retried every pass, but the same revision and
  // observation are backed up once, not once per pass.
  const projectionBackups = () =>
    journal.backups.filter((backup) => backup.reason === "environment-projection").length;
  const backedUp = projectionBackups();
  expect(backedUp).toBeGreaterThan(0);
  await service.reconcile();
  expect(projectionBackups()).toBe(backedUp);
  container.rejectPatch = false;
  const restored = new InstallationSettingsService(journal, [host, container]);
  expect((await restored.reconcile()).sources.container.appliedRevision).toBe(2);
  expect(host.patches).toHaveLength(1);
  expect(container.patches).toHaveLength(1);
});

test("lost replies reconcile without a duplicate patch and acknowledgments are independently verified", async () => {
  const { service, host, container } = fixture();
  await service.reconcile();
  await service.update({ expectedRevision: 1, settings: { pluginsEnabled: true } });
  host.loseReply = true;
  container.ignorePatch = true;
  const uncertain = await service.reconcile();
  expect(uncertain.sources.host.error).toBe("patch_failed");
  expect(uncertain.sources.container.error).toBe("verification_failed");
  container.ignorePatch = false;
  expect((await service.reconcile()).sources.host.error).toBeNull();
  expect(host.patches).toHaveLength(1);
  expect(container.patches).toHaveLength(2);
});

test("exclusions filter terminal and metadata resources without divergent canonical definitions", async () => {
  const { service, host, container } = fixture();
  await service.reconcile();
  const terminalProfiles = [
    { id: "native", name: "Native tools", command: "/host/tool", args: ["run"] },
  ];
  await service.update({
    expectedRevision: 1,
    settings: {
      terminalProfiles,
      metadataGeneration: { providers: [{ provider: "native-account", model: "model-a" }] },
      resourceExclusions: {
        container: { terminalProfileIds: ["native"], metadataProviderIds: ["native-account"] },
      },
    },
  });
  const snapshot = await service.reconcile();
  expect(snapshot.settings?.terminalProfiles).toEqual(terminalProfiles);
  expect(host.config.terminalProfiles).toEqual(terminalProfiles);
  expect(container.config.terminalProfiles ?? []).toEqual([]);
  expect(container.config.metadataGeneration.providers).toEqual([]);
  expect(snapshot.sources.container.appliedRevision).toBe(2);
  await expect(
    service.update({
      expectedRevision: 2,
      settings: {
        resourceExclusions: {
          unknown: { terminalProfileIds: [], metadataProviderIds: [] },
        },
      },
    }),
  ).rejects.toBeInstanceOf(InstallationSettingsInvalidUpdate);
  const deleted = await service.update({ expectedRevision: 2, settings: { terminalProfiles: [] } });
  expect(deleted.settings?.resourceExclusions.container).toEqual({
    terminalProfileIds: [],
    metadataProviderIds: ["native-account"],
  });
});

test("browser policy is shared with preserved migration exceptions and private values stay local", async () => {
  const { service, host, container, journal } = fixture();
  host.config.providers = { privateAccount: { env: { API_KEY: "fixture-provider-secret" } } };
  host.config.browserTools = { enabled: false, privateToken: "fixture-browser-secret" };
  container.config.browserTools = { enabled: true };
  host.config.mcp = { injectIntoAgents: false, enabled: false, privateToken: "fixture-mcp-secret" };
  host.config.metadataGeneration = {
    providers: [{ provider: "account", env: { API_KEY: "fixture-metadata-secret" } }],
  };
  container.config.metadataGeneration = { providers: [{ provider: "account" }] };
  const migration = await service.reconcile();
  expect(migration.conflicts).toBeUndefined();
  expect(migration.settings?.browserTools).toEqual({ enabled: true });
  expect(migration.settings?.resourceExclusions.host?.browserTools).toBe(true);
  expect(migration.settings?.resourceExclusions.container?.browserTools).not.toBe(true);
  await service.update({
    expectedRevision: 1,
    settings: {
      metadataGeneration: { providers: [{ provider: "account" }] },
      mcp: { injectIntoAgents: true },
    },
  });
  await service.reconcile();
  const persisted = JSON.stringify({ state: journal.state, backups: journal.backups });
  for (const secret of [
    "fixture-provider-secret",
    "fixture-browser-secret",
    "fixture-mcp-secret",
    "fixture-metadata-secret",
  ])
    expect(persisted).not.toContain(secret);
  expect(host.config.browserTools.enabled).toBe(false);
  expect(host.config.browserTools.privateToken).toBe("fixture-browser-secret");
  expect(container.config.browserTools.enabled).toBe(true);
  expect(host.config.providers.privateAccount.env).toEqual({ API_KEY: "fixture-provider-secret" });
  expect(host.config.mcp.enabled).toBe(false);
  expect(host.config.metadataGeneration.providers[0].env).toEqual({
    API_KEY: "fixture-metadata-secret",
  });
  for (const patch of [...host.patches, ...container.patches]) {
    expect(patch.browserTools).toEqual({ enabled: expect.any(Boolean) });
    expect(patch).not.toHaveProperty("providers");
    expect(patch).not.toHaveProperty("resourceExclusions");
  }
});

test("stable terminal IDs retain each environment's private bindings across canonical edits", async () => {
  const { service, host, container, journal } = fixture();
  const profile = {
    id: "shell",
    name: "Shell",
    command: "old-shell",
    args: ["old-argument"],
    icon: "old-icon",
  };
  host.config.terminalProfiles = [
    {
      ...profile,
      cwd: "/host/private-directory",
      env: { TOKEN: "fixture-host-token" },
      localOption: "host-only",
    },
  ];
  container.config.terminalProfiles = [
    {
      ...profile,
      cwd: "/container/private-directory",
      env: { TOKEN: "fixture-container-token" },
      localOption: "container-only",
    },
  ];
  const migration = await service.reconcile();
  expect(migration.conflicts).toBeUndefined();
  expect(migration.settings?.terminalProfiles).toEqual([profile]);
  expect(host.patches).toEqual([]);
  expect(container.patches).toEqual([]);
  const edited = { id: "shell", name: "Shared shell", command: "new-shell" };
  await service.update({ expectedRevision: 1, settings: { terminalProfiles: [edited] } });
  await service.reconcile();
  expect(host.config.terminalProfiles).toEqual([
    {
      ...edited,
      cwd: "/host/private-directory",
      env: { TOKEN: "fixture-host-token" },
      localOption: "host-only",
    },
  ]);
  expect(container.config.terminalProfiles).toEqual([
    {
      ...edited,
      cwd: "/container/private-directory",
      env: { TOKEN: "fixture-container-token" },
      localOption: "container-only",
    },
  ]);
  const persisted = JSON.stringify({ state: journal.state, backups: journal.backups });
  for (const binding of [
    "fixture-host-token",
    "fixture-container-token",
    "/host/private-directory",
    "/container/private-directory",
    "localOption",
  ])
    expect(persisted).not.toContain(binding);
  expect(service.snapshot().settings?.terminalProfiles).toEqual([edited]);
});

test("backup and state failures prevent ownership changes or unjournaled projection", async () => {
  const { service, host, journal } = fixture();
  journal.failBackup = true;
  await expect(service.reconcile()).rejects.toThrow("backup unavailable");
  expect(service.snapshot().revision).toBe(0);
  expect(host.patches).toEqual([]);
  journal.failBackup = false;
  await service.reconcile();
  journal.failWrite = true;
  await expect(
    service.update({ expectedRevision: 1, settings: { pluginsEnabled: true } }),
  ).rejects.toThrow("journal unavailable");
  expect(service.snapshot().revision).toBe(1);
  journal.failWrite = false;
  await service.update({ expectedRevision: 1, settings: { pluginsEnabled: true } });
  journal.failBackup = true;
  await expect(service.reconcile()).rejects.toThrow("backup unavailable");
  expect(host.patches).toEqual([]);
  expect(service.snapshot().sources.host.pendingRevision).toBe(2);
});

test("snapshots are detached and an environment identity change requires operator migration", async () => {
  const { service, host, journal } = fixture();
  await service.reconcile();
  const copy = service.snapshot();
  if (copy.settings) copy.settings.appendSystemPrompt = "external mutation";
  expect(service.snapshot().settings?.appendSystemPrompt).toBe("");
  expect(
    () =>
      new InstallationSettingsService(journal, [host, new SettingsEnvironmentFake("replacement")]),
  ).toThrow(InstallationSettingsInvalidUpdate);
});

test("excluded resources retain private bindings through reconnect and re-enabling", async () => {
  const { service, host, container, journal } = fixture();
  const profile = { id: "shell", name: "Shell", command: "sh" };
  host.config.terminalProfiles = [{ ...profile, cwd: "/host", env: { TOKEN: "host-secret" } }];
  container.config.terminalProfiles = [{ ...profile, cwd: "/dev", env: { TOKEN: "dev-secret" } }];
  host.config.metadataGeneration.providers = [
    { provider: "codex", model: "m", token: "host-private" },
  ];
  container.config.metadataGeneration.providers = [
    { provider: "codex", model: "m", token: "dev-private" },
  ];
  await service.reconcile();
  await service.update({
    expectedRevision: 1,
    settings: {
      resourceExclusions: {
        container: { terminalProfileIds: ["shell"], metadataProviderIds: ["codex"] },
      },
    },
  });
  await service.reconcile();
  expect(container.config.terminalProfiles).toEqual([]);
  expect(container.config.metadataGeneration.providers).toEqual([]);
  const restarted = new InstallationSettingsService(journal, [host, container]);
  await restarted.reconcile();
  await restarted.update({ expectedRevision: 2, settings: { resourceExclusions: {} } });
  await restarted.reconcile();
  expect(container.config.terminalProfiles).toEqual([
    { ...profile, cwd: "/dev", env: { TOKEN: "dev-secret" } },
  ]);
  expect(container.config.metadataGeneration.providers).toEqual([
    { provider: "codex", model: "m", token: "dev-private" },
  ]);
  expect(container.config.installationResourceBindings).toEqual({
    terminalProfiles: [],
    metadataProviders: [],
  });
  expect(JSON.stringify(journal)).not.toContain("secret");
  expect(JSON.stringify(journal)).not.toContain("private");
});

test("plugin catalog migration preserves both inventories and needs explicit cross-environment review", async () => {
  const { host, container, service, journal } = fixture();
  const plugin = (id: string) => ({
    id,
    path: `/private/${id}`,
    enabled: true,
    status: "running" as const,
    installation: { identity: { kind: "directory" as const, path: `/private/${id}` } },
  });
  host.plugins = [plugin("host-only")];
  container.plugins = [plugin("dev-only")];
  const initial = await service.reconcile();
  expect(initial.conflicts?.fields).toContain("plugins");
  for (const candidate of Object.values(initial.conflicts!.candidates)) {
    expect(candidate.plugins?.map((entry) => entry.id)).toEqual(["dev-only", "host-only"]);
  }
  expect(JSON.stringify(journal.state)).not.toContain("/private/");
  expect(host.plugins).toHaveLength(1);
  expect(container.plugins).toHaveLength(1);
});

test("plugin exclusions persist before projection and retain disabled local copies", async () => {
  const { host, container, service, journal } = fixture();
  await service.reconcile();
  const plugins = [
    {
      id: "shared",
      enabled: true,
      source: {
        kind: "git" as const,
        id: "shared",
        identity: {
          kind: "git" as const,
          remote: "https://example.test/plugin.git",
          pluginPath: ".",
        },
        target: { kind: "git" as const, commit: "a".repeat(40) },
      },
    },
  ];
  await service.update({ expectedRevision: 1, settings: { plugins } });
  expect(journal.state?.settings?.plugins).toEqual(plugins);
  expect(host.plugins).toEqual([]);
  await service.reconcile();
  expect(host.plugins[0].enabled).toBe(true);
  expect(container.plugins[0].enabled).toBe(true);
  const savedPath = container.plugins[0].path;
  await service.update({
    expectedRevision: 2,
    settings: {
      resourceExclusions: {
        container: { terminalProfileIds: [], metadataProviderIds: [], pluginIds: ["shared"] },
      },
    },
  });
  container.offline = true;
  expect((await service.reconcile()).sources.container.pendingRevision).toBe(3);
  container.offline = false;
  const settled = await service.reconcile();
  expect(settled.sources.container.pendingRevision).toBeNull();
  expect(container.plugins[0]).toMatchObject({ enabled: false, path: savedPath });
  expect(host.plugins[0].enabled).toBe(true);
});

test("older journals import a plugin catalog without importing subsequent scalar drift", async () => {
  const { host, container, journal, service } = fixture();
  await service.reconcile();
  if (!journal.state?.settings) throw new Error("Fixture did not initialize");
  delete journal.state.settings.plugins;
  journal.state.settings.appendSystemPrompt = "Saved canonical instructions";
  host.config.appendSystemPrompt = "Later host drift";
  container.config.appendSystemPrompt = "Later dev drift";
  host.patches = [];
  container.patches = [];
  const restored = new InstallationSettingsService(journal, [host, container]);
  container.offline = true;
  const waiting = await restored.reconcile();
  expect(waiting.revision).toBe(1);
  expect(waiting.settings?.plugins).toBeUndefined();
  expect(waiting.sources.container.error).toBe("read_failed");
  expect(host.patches).toEqual([]);
  await expect(restored.update({ expectedRevision: 1, settings: { plugins: [] } })).rejects.toThrow(
    InstallationSettingsNotInitialized,
  );
  container.offline = false;
  const upgraded = await restored.reconcile();
  expect(upgraded.revision).toBe(2);
  expect(upgraded.settings).toMatchObject({
    plugins: [],
    appendSystemPrompt: "Saved canonical instructions",
  });
  expect(host.config.appendSystemPrompt).toBe("Saved canonical instructions");
  expect(container.config.appendSystemPrompt).toBe("Saved canonical instructions");
  const backup = journal.backups.find((entry) => entry.reason === "plugin-catalog-migration");
  expect(backup?.previous.settings?.plugins).toBeUndefined();
  expect(backup?.previous.settings?.appendSystemPrompt).toBe("Saved canonical instructions");
  expect(
    (await new InstallationSettingsService(journal, [host, container]).reconcile()).revision,
  ).toBe(2);
});

test("older unresolved journals preserve their policy choices while adding plugin review", async () => {
  const { host, container, journal, service } = fixture();
  host.config.autoArchiveAfterMerge = true;
  container.config.autoArchiveAfterMerge = false;
  await service.reconcile();
  if (!journal.state?.conflicts) throw new Error("Fixture did not create a conflict");
  for (const candidate of Object.values(journal.state.conflicts.candidates))
    delete candidate.plugins;
  host.plugins = [
    {
      id: "existing",
      path: "/private/existing",
      enabled: true,
      status: "running",
      installation: { identity: { kind: "directory", path: "/private/existing" } },
    },
  ];
  host.config.autoArchiveAfterMerge = false;
  const restored = new InstallationSettingsService(journal, [host, container]);
  const upgraded = await restored.reconcile();
  expect(upgraded.conflicts?.fields).toEqual(["autoArchiveAfterMerge", "plugins"]);
  expect(upgraded.conflicts?.candidates.host.autoArchiveAfterMerge).toBe(true);
  expect(upgraded.conflicts?.candidates.container.autoArchiveAfterMerge).toBe(false);
  expect(upgraded.conflicts?.candidates.container.plugins?.map((plugin) => plugin.id)).toEqual([
    "existing",
  ]);
  expect(host.patches).toEqual([]);
  expect(container.patches).toEqual([]);
  expect(JSON.stringify(upgraded)).not.toContain("/private/");
});

test("a failed upgrade backup cannot apply or acknowledge a migrated catalog", async () => {
  const { host, container, journal, service } = fixture();
  await service.reconcile();
  if (!journal.state?.settings) throw new Error("Fixture did not initialize");
  delete journal.state.settings.plugins;
  host.patches = [];
  container.patches = [];
  journal.failBackup = true;
  const restored = new InstallationSettingsService(journal, [host, container]);
  await expect(restored.reconcile()).rejects.toThrow("backup unavailable");
  expect(restored.snapshot().revision).toBe(1);
  expect(restored.snapshot().settings?.plugins).toBeUndefined();
  expect(host.patches).toEqual([]);
  expect(container.patches).toEqual([]);
});

test("personal skill migration shares the union and never imports later local catalog edits", async () => {
  const { service, host, container, journal } = fixture();
  const hostSkill = {
    name: "host-skill",
    source: null,
    sha256: "a".repeat(64),
    identity: `content:${"a".repeat(64)}`,
  };
  const devSkill = {
    name: "dev-skill",
    source: null,
    sha256: "b".repeat(64),
    identity: `content:${"b".repeat(64)}`,
  };
  host.skillCatalog = [hostSkill];
  container.skillCatalog = [devSkill];
  const migrated = await service.reconcile();
  expect(migrated.settings?.skillLibrary).toEqual([hostSkill, devSkill]);
  expect(host.skillCatalog).toEqual([hostSkill, devSkill]);
  expect(container.skillCatalog).toEqual([hostSkill, devSkill]);
  expect(migrated.sources.host.pendingRevision).toBeNull();
  host.skillCatalog = [];
  await service.reconcile();
  expect(service.snapshot().settings?.skillLibrary).toEqual([hostSkill, devSkill]);
  expect(host.skillCatalog).toEqual([hostSkill, devSkill]);
  const recovered = new InstallationSettingsService(journal, [host, container]);
  expect((await recovered.reconcile()).settings?.skillLibrary).toEqual([hostSkill, devSkill]);
});

test("older settings journals wait for both personal catalogs and preserve existing shared policy", async () => {
  const { service, host, container, journal } = fixture();
  await service.reconcile();
  await service.update({
    expectedRevision: 1,
    settings: { appendSystemPrompt: "Keep shared policy" },
  });
  const previous = service.snapshot();
  if (!previous.settings) throw new Error("Expected shared settings");
  delete previous.settings.skillLibrary;
  journal.state = previous;
  host.config.appendSystemPrompt = "Local drift";
  container.offline = true;
  const recovered = new InstallationSettingsService(journal, [host, container]);
  const waiting = await recovered.reconcile();
  expect(waiting.revision).toBe(2);
  expect(waiting.settings?.skillLibrary).toBeUndefined();
  expect(waiting.settings?.appendSystemPrompt).toBe("Keep shared policy");
  container.offline = false;
  const migrated = await recovered.reconcile();
  expect(migrated.revision).toBe(3);
  expect(migrated.settings?.skillLibrary).toEqual([]);
  expect(host.config.appendSystemPrompt).toBe("Keep shared policy");
  expect(journal.backups.at(-1)?.previous.revision).toBe(3);
});

test("skill migration retains differing versions and directory collisions for explicit review", async () => {
  const { service, host, container } = fixture();
  const source = { repository: "example/skills", directory: "shared", revision: "a".repeat(40) };
  const first = {
    name: "shared",
    source,
    sha256: "a".repeat(64),
    identity: "github:example/skills/shared",
  };
  const second = {
    ...first,
    sha256: "b".repeat(64),
    source: { ...source, revision: "b".repeat(40) },
  };
  host.skillCatalog = [first, second];
  container.skillCatalog = [
    { name: "shared", source: null, sha256: "c".repeat(64), identity: `content:${"c".repeat(64)}` },
  ];
  const waiting = await service.reconcile();
  expect(waiting.settings).toBeNull();
  expect(waiting.conflicts?.fields).toContain("skillLibrary");
  expect(waiting.conflicts?.candidates.host.skillLibrary).toContainEqual(first);
  expect(waiting.conflicts?.candidates.host.skillLibrary).toContainEqual(second);
  expect(waiting.conflicts?.candidates.host.skillLibrary).toContainEqual(container.skillCatalog[0]);
  expect(host.skillCatalog).toEqual([first, second]);
  await expect(
    service.update({
      expectedRevision: waiting.revision,
      settings: { skillLibrary: waiting.conflicts!.candidates.host.skillLibrary },
    }),
  ).rejects.toBeInstanceOf(InstallationSettingsInvalidUpdate);
  expect(service.snapshot()).toEqual(waiting);
});

test("skill exclusions retain installed packages and reject unknown identities", async () => {
  const { service, host, container } = fixture();
  const definition = {
    name: "shared",
    identity: `content:${"a".repeat(64)}`,
    sha256: "a".repeat(64),
    source: null,
  };
  host.skillCatalog = [definition];
  await service.reconcile();
  await service.update({
    expectedRevision: 1,
    settings: {
      resourceExclusions: {
        host: {
          terminalProfileIds: [],
          metadataProviderIds: [],
          skillIdentities: [definition.identity],
        },
      },
    },
  });
  const settled = await service.reconcile();
  expect(settled.sources.host.pendingRevision).toBeNull();
  expect(host.skillCatalog).toEqual([definition]);
  expect(container.skillCatalog).toEqual([definition]);
  await expect(
    service.update({
      expectedRevision: 2,
      settings: {
        resourceExclusions: {
          host: { terminalProfileIds: [], metadataProviderIds: [], skillIdentities: ["unknown"] },
        },
      },
    }),
  ).rejects.toBeInstanceOf(InstallationSettingsInvalidUpdate);
});

test("removing the exact Dev environment preserves Host bindings and never enrolls Dev-only accounts", async () => {
  const { service, host, container, journal } = fixture();
  host.config.providers = { "host-account": { extends: "codex", label: "Host" } };
  container.config.providers = { "legacy-account": { extends: "claude", label: "Legacy" } };
  const previous = await service.reconcile();
  const defs = previous.settings!.providerDefinitions!;
  const legacy = defs.find((d) => d.bindings.container === "legacy-account")!;
  expect(legacy).toBeDefined();
  expect(() => new InstallationSettingsService(journal, [host], Date.now, "foreign")).toThrow(
    InstallationSettingsInvalidUpdate,
  );
  journal.failBackup = true;
  expect(() => new InstallationSettingsService(journal, [host], Date.now, "container")).toThrow(
    "backup unavailable",
  );
  expect(journal.read()).toEqual(previous);
  journal.failBackup = false;
  const projected = new InstallationSettingsService(
    journal,
    [host],
    Date.now,
    "container",
  ).snapshot();
  expect(Object.keys(projected.sources)).toEqual(["host"]);
  expect(projected.settings!.providerDefinitions!.map((d) => d.bindings)).toContainEqual({
    host: "host-account",
  });
  expect(projected.settings!.resourceExclusions.host.providerIds).toContain(legacy.id);
  expect(journal.backups.at(-1)?.previous).toEqual(previous);
  expect(
    new InstallationSettingsService(journal, [host], Date.now, "container").snapshot(),
  ).toEqual(projected);
});

test("provider catalog saves once, projects portable changes and exclusions, and retains credentials on removal", async () => {
  const { service, host, container, journal } = fixture();
  const accountId = "f7c183ce-d44e-42f5-a2e5-ed2c8d4ab119";
  host.config.providers = {
    "host-account": {
      extends: "codex",
      installationAccountId: accountId,
      label: "Account",
      models: [{ id: "old", label: "Old" }],
      env: { TOKEN: "host-private" },
    },
  };
  container.config.providers = {
    "dev-account": {
      extends: "codex",
      installationAccountId: accountId,
      label: "Account",
      models: [{ id: "old", label: "Old" }],
      env: { TOKEN: "dev-private" },
    },
  };
  const initial = await service.reconcile();
  const definitions = initial.settings?.providerDefinitions;
  if (!definitions) throw new Error("Expected provider migration");
  expect(definitions).toHaveLength(1);
  expect(definitions[0].bindings).toEqual({ host: "host-account", container: "dev-account" });
  const changed = [{ ...definitions[0], policy: { label: "Shared account", enabled: true } }];
  const saved = await service.update({
    expectedRevision: initial.revision,
    settings: {
      providerDefinitions: changed,
      resourceExclusions: {
        container: {
          providerIds: [changed[0].id],
          terminalProfileIds: [],
          metadataProviderIds: [],
        },
      },
    },
  });
  expect(host.config.providers["host-account"].label).toBe("Account");
  expect(journal.state?.settings?.providerDefinitions).toEqual(changed);
  container.offline = true;
  const pending = await service.reconcile();
  expect(pending.sources.host.pendingRevision).toBeNull();
  expect(pending.sources.container.pendingRevision).toBe(saved.revision);
  expect(host.config.providers["host-account"]).toMatchObject({
    label: "Shared account",
    enabled: true,
    env: { TOKEN: "host-private" },
  });
  expect(host.config.providers["host-account"].models).toBeUndefined();
  container.offline = false;
  const applied = await service.reconcile();
  expect(applied.sources.container.pendingRevision).toBeNull();
  expect(container.config.providers["dev-account"]).toMatchObject({
    enabled: false,
    env: { TOKEN: "dev-private" },
  });
  host.config.providers["host-account"].label = "Local drift";
  await service.reconcile();
  expect(host.config.providers["host-account"].label).toBe("Shared account");
  await service.update({
    expectedRevision: applied.revision,
    settings: { providerDefinitions: [] },
  });
  await service.reconcile();
  expect(host.config.providers["host-account"]).toMatchObject({
    enabled: false,
    env: { TOKEN: "host-private" },
  });
  expect(container.config.providers["dev-account"].env).toEqual({ TOKEN: "dev-private" });
  expect(service.snapshot().settings?.resourceExclusions.container.providerIds).toEqual([]);
  for (const secret of ["host-private", "dev-private"])
    expect(JSON.stringify(journal)).not.toContain(secret);
});

test("older journals wait for both provider catalogs without importing unrelated policy drift", async () => {
  const { service, host, container, journal } = fixture();
  await service.reconcile();
  if (!journal.state?.settings) throw new Error("Expected migration");
  delete journal.state.settings.providerDefinitions;
  journal.state.settings.appendSystemPrompt = "Canonical instructions";
  host.config.appendSystemPrompt = "Local drift";
  host.config.providers = { codex: { label: "Host account" } };
  container.config.providers = { pi: { label: "Dev account" } };
  container.offline = true;
  const restored = new InstallationSettingsService(journal, [host, container]);
  expect((await restored.reconcile()).settings?.providerDefinitions).toBeUndefined();
  await expect(
    restored.update({ expectedRevision: 1, settings: { providerDefinitions: [] } }),
  ).rejects.toThrow(InstallationSettingsNotInitialized);
  container.offline = false;
  const migrated = await restored.reconcile();
  expect(migrated.revision).toBe(2);
  expect(migrated.settings?.providerDefinitions?.map((entry) => entry.policy.label).sort()).toEqual(
    ["Dev account", "Host account"],
  );
  expect(host.config.appendSystemPrompt).toBe("Canonical instructions");
  expect(journal.backups.some((backup) => backup.reason === "provider-catalog-migration")).toBe(
    true,
  );
});

test("provider catalog rejects duplicate bindings and unknown exclusions before canonical writes", async () => {
  const { service, host, journal } = fixture();
  host.config.providers = { codex: { label: "Account" } };
  const initial = await service.reconcile();
  const definition = initial.settings?.providerDefinitions?.[0];
  if (!definition) throw new Error("Expected definition");
  const previous = JSON.stringify(journal);
  await expect(
    service.update({
      expectedRevision: initial.revision,
      settings: { providerDefinitions: [definition, { ...definition, id: "duplicate-binding" }] },
    }),
  ).rejects.toThrow(InstallationSettingsInvalidUpdate);
  await expect(
    service.update({
      expectedRevision: initial.revision,
      settings: {
        resourceExclusions: {
          host: { providerIds: ["missing"], terminalProfileIds: [], metadataProviderIds: [] },
        },
      },
    }),
  ).rejects.toThrow(InstallationSettingsInvalidUpdate);
  expect(JSON.stringify(journal)).toBe(previous);
});

test.each([undefined, ""])(
  "custom provider label %s is rejected before canonical writes",
  async (label) => {
    const { service, host, journal } = fixture();
    host.config.providers = {
      "host-account": {
        extends: "codex",
        label: "Preserved account",
        env: { CODEX_HOME: "/private/account" },
      },
    };
    const initial = await service.reconcile();
    const definition = initial.settings?.providerDefinitions?.[0];
    if (!definition) throw new Error("Expected definition");
    const previous = JSON.stringify(journal);
    await expect(
      service.update({
        expectedRevision: initial.revision,
        settings: {
          providerDefinitions: [{ ...definition, policy: { ...definition.policy, label } }],
        },
      }),
    ).rejects.toThrow(InstallationSettingsInvalidUpdate);
    expect(JSON.stringify(journal)).toBe(previous);
    expect(host.config.providers["host-account"].label).toBe("Preserved account");
  },
);

test("durable account setup resumes after coordinator recovery and lost replies without duplicating local accounts", async () => {
  const { service, host, container, journal } = fixture();
  await service.reconcile();
  const creationId = "7a036ed7-5db5-4b4d-85f2-54c1d43ee333";
  const providerId = `codex-account-${creationId}`;
  const definition = {
    id: `managed/${creationId}`,
    providerType: "codex",
    accountSetup: { provider: "codex" as const, creationId },
    bindings: { host: providerId, container: providerId },
    policy: { label: "New shared account", enabled: true },
  };
  container.offline = true;
  host.loseAccountReply = true;
  const saved = await service.update({
    expectedRevision: service.snapshot().revision,
    settings: { providerDefinitions: [definition] },
  });
  expect(host.accountCreations).toEqual([]);
  expect(journal.state?.settings?.providerDefinitions).toEqual([definition]);
  await service.reconcile();
  expect(host.accountCreations).toEqual([providerId]);
  expect(service.snapshot().sources.host.error).toBe("account_binding_unavailable");
  expect(container.accountCreations).toEqual([]);
  const restored = new InstallationSettingsService(journal, [host, container]);
  container.offline = false;
  await restored.reconcile();
  expect(host.accountCreations).toEqual([providerId]);
  expect(container.accountCreations).toEqual([providerId]);
  expect(host.config.providers[providerId].env).not.toEqual(
    container.config.providers[providerId].env,
  );
  for (const status of Object.values(restored.snapshot().sources)) {
    expect(status.appliedRevision).toBe(saved.revision);
    expect(status.pendingRevision).toBeNull();
  }
  expect(JSON.stringify(journal.state)).not.toContain("LOCAL_ACCOUNT_HOME");
  await expect(
    restored.update({
      expectedRevision: saved.revision,
      settings: {
        providerDefinitions: [{ ...definition, bindings: { host: "another-account" } }],
      },
    }),
  ).rejects.toThrow("deterministic binding IDs");
  expect(restored.snapshot().revision).toBe(saved.revision);
});

test("background skill settlement reuses only recent success and invalidates on owner or projection work", async () => {
  const host = new SettingsEnvironmentFake("host");
  const container = new SettingsEnvironmentFake("container");
  const first = {
    name: "alpha",
    source: null,
    sha256: "a".repeat(64),
    identity: `content:${"a".repeat(64)}`,
  };
  host.skillCatalog = [first];
  container.skillCatalog = [first];
  let now = 0;
  const service = new InstallationSettingsService(
    new SettingsJournalFake(),
    [host, container],
    () => now,
  );
  await service.reconcile();
  const hostRead = vi.spyOn(host, "skillCatalogSettled");
  const containerRead = vi.spyOn(container, "skillCatalogSettled");
  for (now = 0; now < 60_000; now += 5000) await service.reconcile({ background: true });
  expect(hostRead).toHaveBeenCalledTimes(1);
  expect(containerRead).toHaveBeenCalledTimes(1);
  await service.reconcile({ background: true });
  expect(hostRead).toHaveBeenCalledTimes(2);
  await service.reconcile();
  expect(hostRead).toHaveBeenCalledTimes(3);
  await service.reconcile({ background: true });
  expect(hostRead).toHaveBeenCalledTimes(4);

  // Drift in another resource still projects and verifies the skill catalog freshly.
  hostRead.mockClear();
  host.config.pluginsEnabled = !host.config.pluginsEnabled;
  await service.reconcile({ background: true });
  expect(hostRead).toHaveBeenCalledTimes(1);
  await service.reconcile({ background: true });
  expect(hostRead).toHaveBeenCalledTimes(2);

  await service.update({
    expectedRevision: service.snapshot().revision,
    settings: { appendSystemPrompt: "Changed while the catalog cache is warm" },
  });
  hostRead.mockClear();
  await service.reconcile({ background: true });
  expect(hostRead).toHaveBeenCalled();
  await service.reconcile({ background: true });

  const second = { ...first, sha256: "b".repeat(64), identity: `content:${"b".repeat(64)}` };
  await service.update({
    expectedRevision: service.snapshot().revision,
    settings: { skillLibrary: [second] },
  });
  hostRead.mockClear();
  await service.reconcile({ background: true });
  expect(hostRead).toHaveBeenCalledWith([second]);
  await service.reconcile({ background: true });
  await service.update({
    expectedRevision: service.snapshot().revision,
    settings: {
      resourceExclusions: {
        host: {
          terminalProfileIds: [],
          metadataProviderIds: [],
          skillIdentities: [second.identity],
        },
      },
    },
  });
  hostRead.mockClear();
  containerRead.mockClear();
  await service.reconcile({ background: true });
  expect(hostRead).toHaveBeenCalledWith([]);
  expect(containerRead).toHaveBeenCalledWith([second]);

  hostRead.mockResolvedValue(false);
  await service.reconcile();
  const unsettledReads = hostRead.mock.calls.length;
  await service.reconcile({ background: true });
  expect(hostRead.mock.calls.length).toBeGreaterThan(unsettledReads);
  hostRead.mockRejectedValue(new Error("Catalog unavailable"));
  hostRead.mockClear();
  await service.reconcile({ background: true });
  await service.reconcile({ background: true });
  expect(hostRead).toHaveBeenCalledTimes(2);
  expect(service.snapshot().sources.host.error).toBe("read_failed");
});

test("background polls back off failed account setup per environment and resume after recovery", async () => {
  const host = new SettingsEnvironmentFake("host");
  const container = new SettingsEnvironmentFake("container");
  let now = 0;
  const service = new InstallationSettingsService(
    new SettingsJournalFake(),
    [host, container],
    () => now,
  );
  await service.reconcile();
  const creationId = "0c3e1b52-6f0f-4a55-9f53-3c1fb7f2f9d4";
  const providerId = `codex-account-${creationId}`;
  await service.update({
    expectedRevision: service.snapshot().revision,
    settings: {
      providerDefinitions: [
        {
          id: `managed/${creationId}`,
          providerType: "codex",
          accountSetup: { provider: "codex", creationId },
          bindings: { host: providerId, container: providerId },
          policy: { label: "Shared account", enabled: true },
        },
      ],
    },
  });
  // Mirrors the 5 second poll in startSettingsReconciliation.
  async function poll(seconds: number) {
    const before = { host: host.accountSetupAttempts, container: container.accountSetupAttempts };
    for (let tick = 0; tick < seconds / 5; tick += 1) {
      now += 5000;
      await service.reconcile({ background: true });
    }
    return {
      host: host.accountSetupAttempts - before.host,
      container: container.accountSetupAttempts - before.container,
    };
  }
  container.rejectAccountSetup = true;
  // Failures retry after 10, 20 and 40 seconds instead of on all twelve ticks.
  expect(await poll(60)).toEqual({ host: 12, container: 3 });
  expect(service.snapshot().sources.container.error).toBe("account_binding_unavailable");
  container.rejectAccountSetup = false;
  expect(await poll(15)).toEqual({ host: 3, container: 1 });
  expect(service.snapshot().sources.container.error).toBeNull();
  expect(await poll(15)).toEqual({ host: 3, container: 3 });
  // A failure that spans an owner update cannot delay preparation for the new revision.
  container.rejectAccountSetup = true;
  const gate = Promise.withResolvers<void>();
  container.accountSetupGate = gate.promise;
  const attempts = container.accountSetupAttempts;
  const pending = service.reconcile({ background: true });
  while (container.accountSetupAttempts === attempts) await new Promise(setImmediate);
  await service.update({
    expectedRevision: service.snapshot().revision,
    settings: { appendSystemPrompt: "Edited during account setup" },
  });
  gate.resolve();
  container.accountSetupGate = null;
  await pending;
  container.rejectAccountSetup = false;
  expect(await poll(5)).toEqual({ host: 1, container: 1 });
  expect(service.snapshot().sources.container.error).toBeNull();
});

test("one managed account that cannot be prepared does not stop the others, and is never written to", async () => {
  const warnings: string[] = [];
  const { service, host, container } = fixture((message) => warnings.push(message));
  await service.reconcile();
  const first = "4b0c7d1e-2a3f-4c5d-8e6f-7a8b9c0d1e2f";
  const second = "5c1d8e2f-3b4a-4d6e-9f7a-8b9c0d1e2f3a";
  const account = (creationId: string, label: string) => ({
    id: `managed/${creationId}`,
    providerType: "codex",
    accountSetup: { provider: "codex" as const, creationId },
    bindings: { host: `codex-account-${creationId}`, container: `codex-account-${creationId}` },
    policy: { label, enabled: true },
  });
  container.rejectAccountSetupFor = [`managed/${first}`];
  await service.update({
    expectedRevision: service.snapshot().revision,
    settings: {
      appendSystemPrompt: "Applied beside a failed account",
      providerDefinitions: [account(first, "First"), account(second, "Second")],
    },
  });
  const partial = await service.reconcile();
  // Dev could not prepare the first account. The second is created and the revision applies.
  expect(container.accountCreations).toEqual([`codex-account-${second}`]);
  expect(container.config.providers[`codex-account-${second}`]).toMatchObject({ label: "Second" });
  expect(container.config.providers[`codex-account-${first}`]).toBeUndefined();
  expect(container.config.appendSystemPrompt).toBe("Applied beside a failed account");
  expect(partial.sources.host).toMatchObject({ pendingRevision: null, error: null });
  expect(partial.sources.container).toMatchObject({
    pendingRevision: partial.revision,
    error: "account_binding_unavailable",
  });
  expect(
    warnings.filter((text) => text.includes(`managed/${first}`) && text.includes("container")),
  ).toHaveLength(1);
  container.rejectAccountSetupFor = [];
  const ready = await service.reconcile();
  expect(ready.sources.container).toMatchObject({ pendingRevision: null, error: null });
  expect(container.config.providers[`codex-account-${first}`]).toMatchObject({ label: "First" });
  // The first account now has a matching local entry, and its preparation fails again.
  // Shared policy is never written to an entry that preparation refused, so nothing is
  // written to Dev until it prepares; Host is unaffected.
  container.rejectAccountSetupFor = [`managed/${first}`];
  await service.update({
    expectedRevision: ready.revision,
    settings: { appendSystemPrompt: "Held on Dev" },
  });
  const held = await service.reconcile();
  expect(host.config.appendSystemPrompt).toBe("Held on Dev");
  expect(container.config.appendSystemPrompt).toBe("Applied beside a failed account");
  expect(held.sources.container.error).toBe("account_binding_unavailable");
  // Switching the failing account off needs no preparation. Its own switch-off reaches Dev,
  // and so does everything that waited behind it.
  const definitions = structuredClone(held.settings!.providerDefinitions!);
  definitions.find((entry) => entry.id === `managed/${first}`)!.policy.enabled = false;
  await service.update({
    expectedRevision: held.revision,
    settings: { providerDefinitions: definitions },
  });
  const released = await service.reconcile();
  expect(container.config.providers[`codex-account-${first}`]).toMatchObject({ enabled: false });
  expect(container.config.appendSystemPrompt).toBe("Held on Dev");
  expect(released.sources.container).toMatchObject({ pendingRevision: null, error: null });
});

test("excluded account bindings are not recreated after local removal or coordinator recovery", async () => {
  const { service, host, container, journal } = fixture();
  await service.reconcile();
  const creationId = "b1e45ec3-59b4-4a29-90c3-a50493180fc2";
  const providerId = `codex-account-${creationId}`;
  const definition = {
    id: `managed/${creationId}`,
    providerType: "codex",
    accountSetup: { provider: "codex" as const, creationId },
    bindings: { host: providerId, container: providerId },
    policy: { label: "Shared retained account", enabled: true },
  };
  const excluded = {
    host: { providerIds: [definition.id], terminalProfileIds: [], metadataProviderIds: [] },
  };
  await service.update({
    expectedRevision: service.snapshot().revision,
    settings: { providerDefinitions: [definition], resourceExclusions: excluded },
  });
  await service.reconcile();
  expect(host.accountCreations).toEqual([]);
  expect(host.config.providers[providerId]).toBeUndefined();
  expect(container.accountCreations).toEqual([providerId]);
  expect(service.snapshot().sources.host.pendingRevision).toBeNull();
  await service.update({
    expectedRevision: service.snapshot().revision,
    settings: { resourceExclusions: {} },
  });
  await service.reconcile();
  expect(host.accountCreations).toEqual([providerId]);
  await service.update({
    expectedRevision: service.snapshot().revision,
    settings: { resourceExclusions: excluded },
  });
  await service.reconcile();
  delete host.config.providers[providerId];
  const restored = new InstallationSettingsService(journal, [host, container]);
  await restored.reconcile();
  expect(host.accountCreations).toEqual([providerId]);
  expect(host.config.providers[providerId]).toBeUndefined();
  expect(container.config.providers[providerId].enabled).toBe(true);
  expect(restored.snapshot().settings?.providerDefinitions).toEqual([definition]);
  expect(restored.snapshot().sources.host.pendingRevision).toBeNull();
  expect(restored.snapshot().sources.host.error).toBeNull();
});

test("bundled providers join shared accounts without enabling external plugins or adding overrides", async () => {
  const { service, host, container } = fixture();
  await service.reconcile();
  const grok = {
    id: "grok-provider",
    builtin: true as const,
    path: "",
    enabled: true,
    status: "running" as const,
    providers: [{ id: "grok", label: "Grok" }],
  };
  host.builtinProviders.push(grok);
  container.builtinProviders.push(grok);
  expect(host.config.providers.grok).toBeUndefined();
  const enrolled = await service.reconcile();
  expect(enrolled.settings?.pluginsEnabled).toBe(false);
  expect(enrolled.settings?.plugins).toEqual([]);
  expect(enrolled.settings?.providerDefinitions).toContainEqual({
    id: "plugin/grok-provider/grok",
    providerType: "grok",
    bindings: { host: "grok", container: "grok" },
    policy: { label: "Grok" },
  });
  expect(enrolled.sources.host.error).toBeNull();
  expect(enrolled.sources.container.error).toBeNull();
  expect(host.config.providers.grok).toBeUndefined();
  // Once the daemon supplies its registered default, project the label without changing detection.
  host.config.providers.grok = {};
  expect((await service.reconcile()).revision).toBe(enrolled.revision);
  expect(host.config.providers.grok).toEqual({ label: "Grok" });
  // A reorder gives every provider a position, and the owner switches Grok on. Dev still has
  // no entry for it: Grok is simply not present there, and Dev's other settings still apply.
  const reordered = structuredClone(enrolled.settings!.providerDefinitions!);
  for (const [order, entry] of reordered.entries()) {
    entry.policy.order = order;
    if (entry.id === "plugin/grok-provider/grok") entry.policy.enabled = true;
  }
  await service.update({
    expectedRevision: enrolled.revision,
    settings: { appendSystemPrompt: "After the reorder", providerDefinitions: reordered },
  });
  const after = await service.reconcile();
  for (const source of Object.values(after.sources))
    expect(source).toEqual({ appliedRevision: after.revision, pendingRevision: null, error: null });
  expect(container.config.appendSystemPrompt).toBe("After the reorder");
  expect(container.config.providers.grok).toBeUndefined();
  expect(host.config.providers.grok).toMatchObject({ label: "Grok", enabled: true });
});

test("new plugin providers enroll once with only locally observed bindings and retain shared policy", async () => {
  const { service, host, container, journal } = fixture();
  await service.reconcile();
  await service.update({
    expectedRevision: 1,
    settings: {
      pluginsEnabled: true,
      plugins: [{ id: "agents", enabled: true, source: { kind: "directory" } }],
    },
  });
  await service.reconcile();
  host.plugins[0].providers = [{ id: "plugin-agent", label: "Plugin agent" }];
  host.config.providers["plugin-agent"] = { env: { PRIVATE: "host-secret" } };
  container.offline = true;
  const enrolled = await service.reconcile();
  const definition = enrolled.settings!.providerDefinitions!.find(
    (entry) => entry.id === "plugin/agents/plugin-agent",
  )!;
  expect(definition).toEqual({
    id: "plugin/agents/plugin-agent",
    providerType: "plugin-agent",
    bindings: { host: "plugin-agent" },
    // Enrollment leaves `enabled` unset, so Host detection decides until the owner chooses.
    policy: { label: "Plugin agent" },
  });
  expect(journal.backups.some((backup) => backup.reason === "plugin-provider-enrollment")).toBe(
    true,
  );
  expect(host.config.providers["plugin-agent"]).toMatchObject({
    env: { PRIVATE: "host-secret" },
  });
  expect(host.config.providers["plugin-agent"]?.enabled).toBeUndefined();
  enrolled.settings!.providerDefinitions!.find((entry) => entry.id === definition.id)!.policy = {
    label: "Owner name",
    enabled: false,
  };
  await service.update({
    expectedRevision: enrolled.revision,
    settings: {
      providerDefinitions: enrolled.settings!.providerDefinitions!,
    },
  });
  container.offline = false;
  container.plugins[0].providers = [{ id: "plugin-agent", label: "Dev label" }];
  container.config.providers["plugin-agent"] = { env: { PRIVATE: "dev-secret" } };
  const both = await service.reconcile();
  expect(both.settings!.providerDefinitions!.find((entry) => entry.id === definition.id)).toEqual({
    ...definition,
    bindings: { host: "plugin-agent", container: "plugin-agent" },
    policy: { label: "Owner name", enabled: false },
  });
  expect(container.config.providers["plugin-agent"]).toMatchObject({
    label: "Owner name",
    enabled: false,
    env: { PRIVATE: "dev-secret" },
  });
  expect(JSON.stringify(journal.state)).not.toContain("secret");
  expect((await service.reconcile()).revision).toBe(both.revision);
  // A registration whose id a local account on Dev already holds is left out there. Dev's
  // other settings still apply, and Dev is not reported as synchronized while it is left out.
  container.plugins[0].providers = [
    { id: "plugin-agent", label: "Dev label" },
    { id: "taken", label: "Taken" },
  ];
  container.config.providers.taken = { extends: "codex", label: "Local account" };
  await service.update({
    expectedRevision: both.revision,
    settings: { appendSystemPrompt: "Beside a taken id" },
  });
  const taken = await service.reconcile();
  expect(taken.settings!.providerDefinitions!.map((entry) => entry.id)).not.toContain(
    "plugin/agents/taken",
  );
  expect(container.config.appendSystemPrompt).toBe("Beside a taken id");
  expect(taken.sources.host).toMatchObject({ pendingRevision: null, error: null });
  expect(taken.sources.container).toMatchObject({
    pendingRevision: taken.revision,
    error: "account_binding_unavailable",
  });
  // Once the id is free, nothing is left out and Dev is synchronized again.
  delete container.config.providers.taken;
  container.plugins[0].providers = [{ id: "plugin-agent", label: "Dev label" }];
  expect((await service.reconcile()).sources.container).toMatchObject({
    pendingRevision: null,
    error: null,
  });
});

test("older browser policy migration waits for both environments and preserves canonical values", async () => {
  const { service, host, container, journal } = fixture();
  await service.reconcile();
  if (!journal.state?.settings) throw new Error("Missing fixture settings");
  delete journal.state.settings.browserTools;
  const canonicalPrompt = journal.state.settings.appendSystemPrompt;
  host.config.appendSystemPrompt = "later local drift";
  host.config.browserTools.enabled = true;
  container.config.browserTools.enabled = false;
  container.offline = true;
  const restored = new InstallationSettingsService(journal, [host, container]);
  const pending = await restored.reconcile();
  expect(pending.settings?.browserTools).toBeUndefined();
  expect(pending.sources.container.error).toBe("read_failed");
  await expect(
    restored.update({
      expectedRevision: pending.revision,
      settings: { browserTools: { enabled: false } },
    }),
  ).rejects.toBeInstanceOf(InstallationSettingsNotInitialized);
  container.offline = false;
  const upgraded = await restored.reconcile();
  expect(upgraded.settings?.appendSystemPrompt).toBe(canonicalPrompt);
  expect(upgraded.settings?.browserTools).toEqual({ enabled: true });
  expect(upgraded.settings?.resourceExclusions.container.browserTools).toBe(true);
  expect(host.config.browserTools.enabled).toBe(true);
  expect(container.config.browserTools.enabled).toBe(false);
  const exclusions = structuredClone(upgraded.settings!.resourceExclusions);
  exclusions.container.browserTools = false;
  const saved = await restored.update({
    expectedRevision: upgraded.revision,
    settings: { resourceExclusions: exclusions },
  });
  expect(container.config.browserTools.enabled).toBe(false);
  await restored.reconcile();
  expect(container.config.browserTools.enabled).toBe(true);
  host.config.browserTools.enabled = false;
  await restored.reconcile();
  expect(host.config.browserTools.enabled).toBe(true);
  expect(restored.snapshot().revision).toBe(saved.revision);
});

test("owner changes commit while an environment read is pending without acknowledging stale projection", async () => {
  const { service, host, container } = fixture();
  await service.reconcile();
  const gate = Promise.withResolvers<void>();
  host.readGate = gate.promise;
  const projection = service.reconcile();
  await Promise.resolve();
  try {
    const saved = await service.update({ expectedRevision: 1, settings: { pluginsEnabled: true } });
    expect(saved.revision).toBe(2);
    expect(saved.sources.host.pendingRevision).toBe(2);
  } finally {
    gate.resolve();
    host.readGate = null;
  }
  await projection;
  expect(service.snapshot().settings?.pluginsEnabled).toBe(true);
  await service.reconcile();
  expect(host.config.pluginsEnabled).toBe(true);
  expect(container.config.pluginsEnabled).toBe(true);
  expect(service.snapshot().sources.host.appliedRevision).toBe(2);
});

test("a slow previous patch cannot acknowledge a newer owner revision", async () => {
  const { service, host, container } = fixture();
  await service.reconcile();
  await service.update({ expectedRevision: 1, settings: { appendSystemPrompt: "first" } });
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  host.patchGate = gate.promise;
  host.onPatch = started.resolve;
  const projection = service.reconcile();
  await started.promise;
  try {
    const saved = await service.update({
      expectedRevision: 2,
      settings: { appendSystemPrompt: "latest" },
    });
    expect(saved.revision).toBe(3);
  } finally {
    host.patchGate = null;
    host.onPatch = null;
    gate.resolve();
  }
  await projection;
  expect(service.snapshot().sources.host.pendingRevision).toBe(3);
  expect(service.snapshot().sources.host.appliedRevision).not.toBe(3);
  await service.reconcile();
  expect(host.config.appendSystemPrompt).toBe("latest");
  expect(container.config.appendSystemPrompt).toBe("latest");
  expect(service.snapshot().sources.host.appliedRevision).toBe(3);
});

test("project policies must leave the project available in at least one environment", async () => {
  const { service, host, container } = fixture();
  host.config.installationProjectPolicies = {};
  const initial = await service.reconcile();
  const everywhere = {
    "/Users/me/dev/app": { excludedEnvironments: ["host" as const, "container" as const] },
  };
  await expect(
    service.update({
      expectedRevision: initial.revision,
      settings: { projectPolicies: everywhere },
    }),
  ).rejects.toThrow("at least one environment");
  for (const key of ["relative/app", "/Users/me/dev/app/", "C:\\Users\\me\\dev\\app\\", "C:app"])
    await expect(
      service.update({
        expectedRevision: initial.revision,
        settings: { projectPolicies: { [key]: { excludedEnvironments: ["container"] } } },
      }),
    ).rejects.toBeInstanceOf(InstallationSettingsInvalidUpdate);
  await expect(
    service.update({
      expectedRevision: initial.revision,
      settings: { projectPolicies: { "/Users/me/dev/app": { providerIds: ["unknown"] } } },
    }),
  ).rejects.toBeInstanceOf(InstallationSettingsInvalidUpdate);

  const policies = { "/Users/me/dev/app": { excludedEnvironments: ["container" as const] } };
  const saved = await service.update({
    expectedRevision: initial.revision,
    settings: { projectPolicies: policies },
  });
  expect(saved.settings?.projectPolicies).toEqual(policies);
  await service.reconcile();
  // Only a daemon that keeps a copy receives one; older daemons are left alone.
  expect(host.config.installationProjectPolicies).toEqual(policies);
  expect(container.config.installationProjectPolicies).toBeUndefined();
});

test("a Host-only installation imports, edits and projects settings with one environment", async () => {
  const host = new SettingsEnvironmentFake("host");
  const journal = new SettingsJournalFake();
  const service = new InstallationSettingsService(journal, [host]);
  const initial = await service.reconcile();
  expect(initial.conflicts).toBeUndefined();
  expect(Object.keys(initial.sources)).toEqual(["host"]);
  await service.update({
    expectedRevision: initial.revision,
    settings: { appendSystemPrompt: "Host only" },
  });
  const projected = await service.reconcile();
  expect(host.config.appendSystemPrompt).toBe("Host only");
  expect(projected.sources.host).toMatchObject({ pendingRevision: null, error: null });
  // A Dev container added later changes the environment set; the stored journal
  // refuses it until an explicit migration adds Dev's source.
  expect(
    () =>
      new InstallationSettingsService(journal, [host, new SettingsEnvironmentFake("container")]),
  ).toThrow(InstallationSettingsInvalidUpdate);
});

test("an upgrade adopts the only usable connection as primary once and projects it", async () => {
  const { service, host, container } = fixture();
  host.config.installationPrimaryConnection = null;
  host.config.providers = {
    "claude-account": { extends: "claude", label: "Claude 1", enabled: true },
    "codex-account": { extends: "codex", label: "Codex 1", enabled: true },
  };
  // Nothing usable yet: it stays unchosen for a later pass.
  const waiting = await service.reconcile();
  expect(waiting.settings?.primaryConnection).toBeUndefined();
  const claude = waiting.settings?.providerDefinitions?.find(
    (entry) => entry.bindings.host === "claude-account",
  );
  if (!claude) throw new Error("Expected the Claude connection");

  // Right after the upgrade restart Codex is still loading or reads a transient usage error, so
  // Claude being the only usable one so far is not a reason to choose it.
  host.usableProviders = ["claude-account"];
  host.pendingProviders = ["codex-account"];
  expect((await service.reconcile()).settings?.primaryConnection).toBeUndefined();

  // Codex settles as signed out, so Claude really is the only usable connection.
  host.pendingProviders = [];
  const adopted = await service.reconcile();
  expect(adopted.revision).toBe(waiting.revision + 1);
  expect(adopted.settings?.primaryConnection).toEqual({ providerId: claude.id });
  expect(host.config.installationPrimaryConnection).toEqual({ provider: "claude-account" });
  // The marker that moves the daemon off the earlier first-usable launch rule.
  expect(host.config.installationPrimaryConnectionSupported).toBe(true);
  // Only a daemon that keeps a copy receives one.
  expect(container.config.installationPrimaryConnection).toBeUndefined();
  expect(container.config.installationPrimaryConnectionSupported).toBeUndefined();

  // Adoption happens once: a second usable connection never replaces the choice.
  host.usableProviders = ["codex-account", "claude-account"];
  const later = await service.reconcile();
  expect(later.settings?.primaryConnection).toEqual({ providerId: claude.id });
});

test("an upgrade with several usable connections leaves the choice to the owner", async () => {
  const { service, host } = fixture();
  host.config.installationPrimaryConnection = null;
  host.config.providers = {
    "claude-account": { extends: "claude", label: "Claude 1", enabled: true },
    "codex-account": { extends: "codex", label: "Codex 1", enabled: true },
  };
  host.usableProviders = ["claude-account", "codex-account"];
  const undecided = await service.reconcile();
  expect(undecided.settings?.primaryConnection).toBeNull();
  expect(host.config.installationPrimaryConnection).toBeNull();
  // Null is a decision: a later pass with one usable connection does not adopt it.
  host.usableProviders = ["codex-account"];
  expect((await service.reconcile()).settings?.primaryConnection).toBeNull();

  const codex = undecided.settings?.providerDefinitions?.find(
    (entry) => entry.bindings.host === "codex-account",
  );
  if (!codex) throw new Error("Expected the Codex connection");
  const chosen = await service.update({
    expectedRevision: service.snapshot().revision,
    settings: {
      primaryConnection: { providerId: codex.id, profileId: "shared-profile/codex/fast" },
    },
  });
  // A stale revision is refused like any other shared setting.
  await expect(
    service.update({
      expectedRevision: undecided.revision - 1,
      settings: { primaryConnection: null },
    }),
  ).rejects.toBeInstanceOf(InstallationSettingsConflict);
  await expect(
    service.update({
      expectedRevision: chosen.revision,
      settings: { primaryConnection: { providerId: "unknown" } },
    }),
  ).rejects.toBeInstanceOf(InstallationSettingsInvalidUpdate);
  await service.reconcile();
  expect(host.config.installationPrimaryConnection).toEqual({
    provider: "codex-account",
    profileId: "shared-profile/codex/fast",
  });

  // Removing the primary connection clears the choice instead of pointing at nothing.
  const removed = await service.update({
    expectedRevision: chosen.revision,
    settings: {
      providerDefinitions: removeDefinition(chosen.settings?.providerDefinitions, codex.id),
    },
  });
  expect(removed.settings?.primaryConnection).toBeNull();

  // Codex's settled reading cannot confirm a sign in, as with a setup-token connection, so the
  // owner chooses even though Claude is the only confirmed connection.
  const unconfirmed = fixture();
  unconfirmed.host.config.installationPrimaryConnection = null;
  unconfirmed.host.config.providers = {
    "claude-account": { extends: "claude", label: "Claude 1", enabled: true },
    "codex-account": { extends: "codex", label: "Codex 1", enabled: true },
  };
  unconfirmed.host.usableProviders = ["claude-account"];
  unconfirmed.host.unconfirmedProviders = ["codex-account"];
  expect((await unconfirmed.service.reconcile()).settings?.primaryConnection).toBeNull();
});

test("with Automatic everywhere an upgrade chooses nothing; older daemons keep their shape", async () => {
  const { service, host, container } = fixture();
  const claudeAccount = "0f6f1a0e-7d0b-4bd3-9a51-0d7e1f4b2c11";
  const codexAccount = "5b8d3f2a-1c4e-4f6a-8b9d-2e7c0a1f3d22";
  host.config.installationPrimaryConnection = null;
  host.config.installationPrimaryConnectionAutomatic = false;
  host.config.providers = {
    "claude-account": {
      extends: "claude",
      label: "Claude 1",
      installationAccountId: claudeAccount,
    },
    "codex-account": { extends: "codex", label: "Codex 1", installationAccountId: codexAccount },
  };
  container.config.providers = {
    "dev-claude": { extends: "claude", label: "Claude 1", installationAccountId: claudeAccount },
    "dev-codex": { extends: "codex", label: "Codex 1", installationAccountId: codexAccount },
  };
  host.usableProviders = ["claude-account"];
  host.pendingProviders = ["codex-account"];
  host.automaticPrimary = true;
  // Dev is an older daemon: it reports neither the marker nor Automatic support, so the
  // earlier adoption applies and waits for Codex to settle.
  container.automaticPrimary = false;
  expect((await service.reconcile()).settings?.primaryConnection).toBeUndefined();

  // Once every environment supports Automatic, the only usable connection is not chosen for the
  // owner: null means Automatic.
  container.automaticPrimary = true;
  const upgraded = await service.reconcile();
  expect(upgraded.settings?.primaryConnection).toBeNull();
  expect(host.config.installationPrimaryConnectionAutomatic).toBe(true);
  expect(container.config.installationPrimaryConnectionAutomatic).toBeUndefined();

  // The owner switches Codex off for Automatic. Host receives the switch; Dev, which would
  // reject the unknown policy key, receives the definitions without it.
  const definitions = structuredClone(upgraded.settings?.providerDefinitions ?? []);
  const codex = definitions.find((entry) => entry.accountId === codexAccount);
  if (!codex) throw new Error("Expected the Codex connection");
  codex.policy.automaticPrimary = false;
  // The same goes for an account's floor: Host says it reads floors, Dev does not.
  codex.policy.moveOnAtPct = 15;
  host.config.accountOrderFloor = true;
  container.patches = [];
  await service.update({
    expectedRevision: upgraded.revision,
    settings: { providerDefinitions: definitions },
  });
  const projected = await service.reconcile();
  expect(host.config.providers["codex-account"]?.automaticPrimary).toBe(false);
  expect(container.config.providers["dev-codex"]).not.toHaveProperty("automaticPrimary");
  expect(host.config.providers["codex-account"]?.moveOnAtPct).toBe(15);
  expect(container.config.providers["dev-codex"]).not.toHaveProperty("moveOnAtPct");
  const devPolicies = container.patches.flatMap(
    (patch) => patch.installationProviderPolicy?.definitions.map((entry) => entry.policy) ?? [],
  );
  // Dev already matches what it is sent, so the keys it cannot read cause no patch at all.
  expect(devPolicies.some((policy) => "automaticPrimary" in policy)).toBe(false);
  expect(devPolicies.some((policy) => "moveOnAtPct" in policy)).toBe(false);
  expect(projected.sources).toMatchObject({ host: { error: null }, container: { error: null } });
});

function removeDefinition<T extends { id: string; removed?: boolean }>(
  definitions: readonly T[] | undefined,
  id: string,
): T[] {
  const next = structuredClone([...(definitions ?? [])]);
  for (const entry of next) if (entry.id === id) entry.removed = true;
  return next;
}

test("an explicit primary connection must be live and keep a profile of its own type", async () => {
  const { service, host } = fixture();
  host.config.installationPrimaryConnection = null;
  host.config.providers = {
    "claude-account": { extends: "claude", label: "Claude 1", enabled: true },
    "codex-account": { extends: "codex", label: "Codex 1", enabled: true },
  };
  host.usableProviders = ["claude-account", "codex-account"];
  const initial = await service.reconcile();
  const definitions = initial.settings?.providerDefinitions ?? [];
  const claude = definitions.find((entry) => entry.bindings.host === "claude-account");
  const codex = definitions.find((entry) => entry.bindings.host === "codex-account");
  if (!claude || !codex) throw new Error("Expected both connections");
  const refuse = (settings: Parameters<typeof service.update>[0]["settings"]) =>
    expect(
      service.update({ expectedRevision: service.snapshot().revision, settings }),
    ).rejects.toMatchObject({
      reason: "primary-connection-unavailable",
      message: "That connection is no longer available.",
    });

  // A profile of another provider type, or one environment's local profile.
  await refuse({
    primaryConnection: { providerId: claude.id, profileId: "shared-profile/codex/a" },
  });
  await refuse({ primaryConnection: { providerId: claude.id, profileId: "local-profile" } });

  // Removed, or turned off, by an update that raced the choice.
  const removed = await service.update({
    expectedRevision: service.snapshot().revision,
    settings: { providerDefinitions: removeDefinition(definitions, claude.id) },
  });
  await refuse({ primaryConnection: { providerId: claude.id } });
  await service.update({
    expectedRevision: removed.revision,
    settings: {
      providerDefinitions: disableDefinition(removed.settings?.providerDefinitions, codex.id),
    },
  });
  await refuse({ primaryConnection: { providerId: codex.id } });
});

test("turning off the primary connection clears it for the owner to choose again", async () => {
  const { service, host } = fixture();
  host.config.installationPrimaryConnection = null;
  host.config.providers = {
    "claude-account": { extends: "claude", label: "Claude 1", enabled: true },
  };
  host.usableProviders = ["claude-account"];
  const adopted = await service.reconcile();
  const claude = adopted.settings?.providerDefinitions?.[0];
  if (!claude || adopted.settings?.primaryConnection?.providerId !== claude.id)
    throw new Error("Expected the adopted primary connection");
  const off = await service.update({
    expectedRevision: adopted.revision,
    settings: {
      providerDefinitions: disableDefinition(adopted.settings.providerDefinitions, claude.id),
    },
  });
  expect(off.settings?.primaryConnection).toBeNull();
});

function disableDefinition<T extends { id: string; policy: { enabled?: boolean } }>(
  definitions: readonly T[] | undefined,
  id: string,
): T[] {
  const next = structuredClone([...(definitions ?? [])]);
  for (const entry of next) if (entry.id === id) entry.policy.enabled = false;
  return next;
}

test("the owner's time zone persists, reaches daemons that know it and resolves override first", async () => {
  const { service, host, container, journal } = fixture();
  // Dev predates the setting and reports no key; it must stay synchronized without one.
  host.config.timeZone = { override: null, reported: null };
  const initial = await service.reconcile();
  expect(effectiveTimeZone(initial.settings?.timeZone)).toBeNull();

  // An unknown name, and a bare offset that Intl accepts but which ignores daylight saving.
  for (const override of ["Mars/Olympus_Mons", "+01:00"])
    await expect(
      service.update({
        expectedRevision: initial.revision,
        settings: { timeZone: { override, reported: null } },
      }),
    ).rejects.toThrow(InstallationSettingsInvalidUpdate);

  const reported = await service.update({
    expectedRevision: initial.revision,
    settings: { timeZone: { override: null, reported: "America/New_York" } },
  });
  expect(effectiveTimeZone(reported.settings?.timeZone)).toEqual({
    zone: "America/New_York",
    source: "browser",
  });
  const chosen = await service.update({
    expectedRevision: reported.revision,
    settings: { timeZone: { override: "Europe/Berlin", reported: "America/New_York" } },
  });
  expect(effectiveTimeZone(chosen.settings?.timeZone)).toEqual({
    zone: "Europe/Berlin",
    source: "override",
  });

  const applied = await service.reconcile();
  expect(host.config.timeZone).toEqual({ override: "Europe/Berlin", reported: "America/New_York" });
  expect(container.config.timeZone).toBeUndefined();
  expect(applied.sources.host.error).toBeNull();
  expect(applied.sources.container.error).toBeNull();
  const restarted = new InstallationSettingsService(journal, [host, container]);
  expect((await restarted.reconcile()).settings?.timeZone?.override).toBe("Europe/Berlin");
});

test("state saved before stored places gets them once, as one revision with a backup", async () => {
  const { host, container, journal, service } = fixture();
  host.config.providers = {
    "claude-home": { extends: "claude", label: "Home", enabled: true },
    "claude-work": { extends: "claude", label: "Work", enabled: true },
  };
  await service.reconcile();
  // The same state as a release before stored places wrote it: no account carries a place.
  const earlier = structuredClone(journal.state!);
  for (const entry of earlier.settings!.providerDefinitions!) delete entry.policy.order;
  journal.state = earlier;
  journal.backups = [];
  const upgraded = new InstallationSettingsService(journal, [host, container]);
  const clientCopy = upgraded.snapshot();

  const first = await upgraded.reconcile();
  expect(first.revision).toBe(clientCopy.revision + 1);
  expect(journal.backups.filter(({ reason }) => reason === "account-order-places")).toHaveLength(1);
  const places = (first.settings?.providerDefinitions ?? [])
    .filter((entry) => entry.providerType === "claude")
    .map((entry) => [entry.policy.label, entry.policy.order]);
  expect(places).toEqual([
    ["Home", expect.any(Number)],
    ["Work", expect.any(Number)],
  ]);
  expect(places[0]![1]).toBeLessThan(places[1]![1] as number);

  // Idempotent: the next passes change nothing and loop on nothing.
  const second = await upgraded.reconcile();
  expect(second.revision).toBe(first.revision);
  expect(journal.backups.filter(({ reason }) => reason === "account-order-places")).toHaveLength(1);

  // A client still holding the earlier copy is refused, not merged.
  await expect(
    upgraded.update({
      expectedRevision: clientCopy.revision,
      settings: { appendSystemPrompt: "From an open Settings page" },
    }),
  ).rejects.toBeInstanceOf(InstallationSettingsConflict);
});

test("the coordinator stamps the Settings order so daemons follow it before anyone reorders", async () => {
  const { service, host } = fixture();
  host.config.accountOrderMoves = { enabled: false, afterLast: "wait" };
  // This daemon lists Work before Home.
  host.config.providers = {
    "claude-work": { extends: "claude", label: "Work", enabled: true },
    "claude-home": { extends: "claude", label: "Home", enabled: true },
  };
  const initial = await service.reconcile();
  const definitions = initial.settings?.providerDefinitions ?? [];
  const home = definitions.find((entry) => entry.policy.label === "Home")!;
  const work = definitions.find((entry) => entry.policy.label === "Work")!;
  // An older client puts Home first without stamping places; moves stay off.
  const saved = await service.update({
    expectedRevision: initial.revision,
    settings: {
      providerDefinitions: [home, work, ...definitions.filter((e) => e !== home && e !== work)],
    },
  });
  await service.reconcile();
  const claudeRows = readSharedAccountOrder(host.config)
    .order.rows.map(({ account }) => account)
    .filter((account) => account.startsWith("claude-"));
  expect(claudeRows).toEqual(["claude-home", "claude-work"]);
  // Stamped once: another pass changes nothing.
  const revision = service.snapshot().revision;
  await service.reconcile();
  expect(service.snapshot().revision).toBe(revision);
  expect(revision).toBeGreaterThanOrEqual(saved.revision);
});

test("the account order setting reaches daemons that know it, and an older client's save keeps the order", async () => {
  const { service, host, container } = fixture();
  // Dev predates the setting and reports no key; it must stay synchronized without one.
  host.config.accountOrderMoves = { enabled: false, afterLast: "wait" };
  host.config.providers = {
    "claude-home": { extends: "claude", label: "Home", enabled: true },
    "claude-work": { extends: "claude", label: "Work", enabled: true },
  };
  const initial = await service.reconcile();
  const definitions = initial.settings?.providerDefinitions ?? [];
  const names = (list: typeof definitions) => list.map((entry) => entry.policy.label);
  expect(names(definitions)).toEqual(["Home", "Work"]);

  // The owner's app moves Work above Home inside the Claude family and turns moves on.
  const moved = await service.update({
    expectedRevision: initial.revision,
    settings: {
      providerDefinitions: [definitions[1]!, definitions[0]!],
      accountOrderMoves: { enabled: true, afterLast: "ask" },
    },
  });
  expect(names(moved.settings?.providerDefinitions ?? [])).toEqual(["Work", "Home"]);

  // An older app never sees the setting. Its family reorder rewrites every definition's family
  // rank in place and sends no accountOrderMoves.
  const older = await service.update({
    expectedRevision: moved.revision,
    settings: {
      providerDefinitions: (moved.settings?.providerDefinitions ?? []).map((entry) =>
        Object.assign(structuredClone(entry), { policy: { ...entry.policy, order: 0 } }),
      ),
    },
  });
  expect(names(older.settings?.providerDefinitions ?? [])).toEqual(["Work", "Home"]);
  expect(older.settings?.accountOrderMoves).toEqual({ enabled: true, afterLast: "ask" });

  const applied = await service.reconcile();
  expect(host.config.accountOrderMoves).toEqual({ enabled: true, afterLast: "ask" });
  expect(container.config.accountOrderMoves).toBeUndefined();
  expect(applied.sources.host.error).toBeNull();
  // Dev lacks these Host accounts; the setting it predates must not fail its verification.
  expect(applied.sources.container.error).not.toBe("verification_failed");
});

test("the paid-usage setting reaches daemons that know it, keyed by each daemon's own account", async () => {
  const { service, host, container } = fixture();
  // Dev predates the setting and reports no key; it must stay synchronized without one.
  host.config.paidUsage = { mode: "per-account", accounts: {} };
  host.config.providers = {
    "claude-home": { extends: "claude", label: "Home", enabled: true },
    "codex-work": { extends: "codex", label: "Work", enabled: true },
  };
  const initial = await service.reconcile();
  const definitions = initial.settings?.providerDefinitions ?? [];
  const id = (label: string) => definitions.find((entry) => entry.policy.label === label)!.id;
  const saved = await service.update({
    expectedRevision: initial.revision,
    settings: {
      paidUsage: { mode: "per-account", accounts: { [id("Home")]: "use", [id("Work")]: "pick" } },
    },
  });
  expect(saved.settings?.paidUsage?.accounts).toEqual({
    [id("Home")]: "use",
    [id("Work")]: "pick",
  });

  // An older app's save sends no paidUsage; the setting stays.
  const older = await service.update({
    expectedRevision: saved.revision,
    settings: { appendSystemPrompt: "From an older app" },
  });
  expect(older.settings?.paidUsage?.mode).toBe("per-account");

  const applied = await service.reconcile();
  expect(host.config.paidUsage).toEqual({
    mode: "per-account",
    accounts: { "claude-home": "use", "codex-work": "pick" },
  });
  expect(container.config.paidUsage).toBeUndefined();
  expect(applied.sources.host.error).toBeNull();
  expect(applied.sources.container.error).not.toBe("verification_failed");

  // A daemon restarted after a re-upgrade is projected the same choices again.
  host.config.paidUsage = { mode: "per-account", accounts: {} };
  await service.reconcile();
  expect(host.config.paidUsage.accounts).toEqual({ "claude-home": "use", "codex-work": "pick" });
});

test("a model gateway in the Claude family gets no place in the account order", () => {
  const account = (id: string) => ({
    id,
    providerType: "claude",
    bindings: { host: id },
    policy: {},
  });
  const gateway = {
    id: "managed/gateway",
    providerType: "claude",
    accountSetup: {
      provider: "gateway" as const,
      creationId: "g",
      address: "https://gw.example.test",
    },
    bindings: { host: "gateway-account-g" },
    policy: {},
  };
  const stamped = stampAccountOrderPlaces([
    account("claude-home"),
    gateway,
    account("claude-work"),
  ])!;
  // The two subscription accounts get places 0 and 1, as if the gateway were not there.
  expect(stamped.map((entry) => [entry.id, entry.policy.order])).toEqual([
    ["claude-home", 0],
    ["managed/gateway", undefined],
    ["claude-work", 0.01],
  ]);
  // Once stamped, the gateway changes nothing.
  expect(stampAccountOrderPlaces(stamped)).toBeNull();
});

test("a legacy Dev container is never bound to a saved gateway and settles without spurious account_binding_unavailable", async () => {
  const { service, host, container } = fixture();
  host.gatewaySupported = true;
  const initial = await service.reconcile();
  container.offline = true;
  const creationId = "71fca551-79a4-4af9-b9e6-9ec7222f9e1d";
  const gateway = {
    id: `managed/${creationId}`,
    providerType: "claude",
    accountSetup: {
      provider: "gateway" as const,
      creationId,
      address: "https://gateway.example.test",
    },
    bindings: { host: `gateway-account-${creationId}` },
    policy: { label: "Model gateway" },
  };
  await service.update({
    expectedRevision: initial.revision,
    settings: {
      providerDefinitions: [...(initial.settings!.providerDefinitions ?? []), gateway],
    },
  });
  const bound = () =>
    service.snapshot().settings!.providerDefinitions!.find((entry) => entry.id === gateway.id)!
      .bindings;

  // Offline, then online, then reporting gateway support: legacy Dev is never asked or bound
  // and settles cleanly with no spurious account_binding_unavailable error.
  await service.reconcile();
  expect(bound()).toEqual({ host: gateway.bindings.host });
  container.offline = false;
  container.gatewaySupported = true;
  const revision = service.snapshot().revision;
  const after = await service.reconcile();
  expect(bound()).toEqual({ host: gateway.bindings.host });
  expect(after.revision).toBe(revision);
  expect(container.gatewaySupportChecks).toBe(0);
  expect(after.sources.host).toMatchObject({ appliedRevision: revision, error: null });
  expect(after.sources.container).toMatchObject({ appliedRevision: revision, error: null });
});

test("a Host that reconnects with gateway support is bound to a saved gateway without another owner save", async () => {
  const { service, host, journal } = fixture();
  const initial = await service.reconcile();
  const creationId = "71fca551-79a4-4af9-b9e6-9ec7222f9e1d";
  const gateway = {
    id: `managed/${creationId}`,
    providerType: "claude",
    accountSetup: {
      provider: "gateway" as const,
      creationId,
      address: "https://gateway.example.test",
    },
    bindings: {},
    policy: { label: "Model gateway" },
  };
  await service.update({
    expectedRevision: initial.revision,
    settings: {
      providerDefinitions: [...(initial.settings!.providerDefinitions ?? []), gateway],
    },
  });
  const bound = () =>
    service.snapshot().settings!.providerDefinitions!.find((entry) => entry.id === gateway.id)!
      .bindings;

  await service.reconcile();
  expect(bound()).toEqual({});

  host.gatewaySupported = true;
  const revision = service.snapshot().revision;
  await service.reconcile();
  expect(bound()).toEqual({ host: `gateway-account-${creationId}` });
  expect(service.snapshot().revision).toBe(revision + 1);
  expect(journal.backups.at(-1)?.reason).toBe("gateway-account-binding");

  const checks = host.gatewaySupportChecks;
  await service.reconcile();
  expect(host.gatewaySupportChecks).toBe(checks);
  expect(service.snapshot().revision).toBe(revision + 1);
});

test("a refused Host gateway binding leaves Host unbound while unrelated settings still sync", async () => {
  const { service, host, container } = fixture();
  const initial = await service.reconcile();
  const creationId = "0b8f8a0e-3c1e-4f55-9a52-1f1f6b0f4e7a";
  const localId = `gateway-account-${creationId}`;
  const gateway = {
    id: `managed/${creationId}`,
    providerType: "claude",
    accountSetup: {
      provider: "gateway" as const,
      creationId,
      address: "https://gateway.example.test",
    },
    bindings: {},
    policy: { label: "Model gateway" },
  };
  // Another definition already binds Host's local account of that name, so binding the gateway
  // there would bind one local account twice.
  const squatter = {
    id: "squatter",
    providerType: "opencode",
    bindings: { host: localId },
    policy: { label: "Squatter" },
  };
  const saved = await service.update({
    expectedRevision: initial.revision,
    settings: {
      appendSystemPrompt: "Shared instruction",
      providerDefinitions: [...(initial.settings!.providerDefinitions ?? []), gateway, squatter],
    },
  });
  host.gatewaySupported = true;
  const after = await service.reconcile();
  expect(
    after.settings!.providerDefinitions!.find((entry) => entry.id === gateway.id)!.bindings,
  ).toEqual({});
  expect(after.revision).toBe(saved.revision);
  expect(container.config.appendSystemPrompt).toBe("Shared instruction");
  expect(after.sources.host.error).toBe("account_binding_unavailable");
  expect(after.sources.container).toMatchObject({ appliedRevision: saved.revision, error: null });
});

test("generic account setup validates baseProviderId and deterministic bindings and keeps excluded or unsupported environments non-blocking", async () => {
  const { service, host, container } = fixture();
  await service.reconcile();
  const creationId = "9d4b5f0a-7c1e-4b3a-8c2e-1a2b3c4d5e6f";
  const providerId = `antigravity-account-${creationId}`;
  const definition: InstallationProvider = {
    id: `managed/${creationId}`,
    providerType: "antigravity",
    accountSetup: {
      provider: "generic",
      baseProviderId: "antigravity",
      creationId,
      options: { project: "alpha" },
    },
    bindings: { host: providerId, container: providerId },
    policy: { label: "Antigravity Work", enabled: true },
  };
  await expect(
    service.update({
      expectedRevision: service.snapshot().revision,
      settings: { providerDefinitions: [{ ...definition, providerType: "claude" }] },
    }),
  ).rejects.toThrow("deterministic binding IDs");
  await expect(
    service.update({
      expectedRevision: service.snapshot().revision,
      settings: {
        providerDefinitions: [
          { ...definition, bindings: { host: "other-id", container: providerId } },
        ],
      },
    }),
  ).rejects.toThrow("deterministic binding IDs");

  await service.update({
    expectedRevision: service.snapshot().revision,
    settings: {
      providerDefinitions: [definition],
      resourceExclusions: {
        container: {
          providerIds: [definition.id],
          terminalProfileIds: [],
          metadataProviderIds: [],
        },
      },
    },
  });
  const excludedSync = await service.reconcile();
  expect(host.accountCreations).toEqual([providerId]);
  expect(container.accountCreations).toEqual([]);
  expect(host.config.providers[providerId]).toMatchObject({
    extends: "antigravity",
    label: "Antigravity Work",
    enabled: true,
  });
  expect(container.config.providers[providerId]).toBeUndefined();
  expect(excludedSync.sources.host).toMatchObject({ pendingRevision: null, error: null });
  expect(excludedSync.sources.container).toMatchObject({ pendingRevision: null, error: null });

  // Generic plugin accounts stay strictly on the Home Host: removing container exclusions
  // never provisions the account in legacy Dev or reports account_binding_unavailable there.
  container.rejectAccountSetup = true;
  await service.update({
    expectedRevision: excludedSync.revision,
    settings: { resourceExclusions: {} },
  });
  const withoutExclusion = await service.reconcile();
  expect(withoutExclusion.sources.host).toMatchObject({ pendingRevision: null, error: null });
  expect(withoutExclusion.sources.container).toMatchObject({ pendingRevision: null, error: null });
  expect(container.accountCreations).toEqual([]);
  expect(container.config.providers[providerId]).toBeUndefined();

  container.rejectAccountSetup = false;
  const ready = await service.reconcile();
  expect(container.accountCreations).toEqual([]);
  expect(container.config.providers[providerId]).toBeUndefined();
  expect(ready.sources.host).toMatchObject({ pendingRevision: null, error: null });
  expect(ready.sources.container).toMatchObject({ pendingRevision: null, error: null });
});

test("runtime prepareProviderAccounts gates generic accounts on genericAccountCreation and dispatches to createProviderAccount", async () => {
  const creationId = "4f7c9b12-83d1-4a52-9d60-2b8e4c1a7f30";
  const providerId = `antigravity-account-${creationId}`;
  const definition: InstallationProvider = {
    id: `managed/${creationId}`,
    providerType: "antigravity",
    accountSetup: {
      provider: "generic",
      baseProviderId: "antigravity",
      creationId,
      options: { workspace: "demo" },
    },
    bindings: { "host-id": providerId, "dev-id": providerId },
    policy: { label: "Antigravity Work" },
  };
  const hostClient = {
    getLastServerInfoMessage: () => ({
      features: {
        installationSettingsAuthority: true,
        genericAccountCreation: true,
      },
    }),
    createProviderAccount: vi.fn(async () => ({ providerId, name: "Antigravity Work" })),
    close: vi.fn(async () => undefined),
  };
  const devClient = {
    getLastServerInfoMessage: () => ({
      features: { installationSettingsAuthority: true },
    }),
    createProviderAccount: vi.fn(async () => ({ providerId, name: "Antigravity Work" })),
    close: vi.fn(async () => undefined),
  };
  const stateDir = mkdtempSync(path.join(tmpdir(), "settings-service-generic-"));
  try {
    const config = {
      stateDir,
      ownerPasswordFile: path.join(stateDir, "owner-password"),
      public: {
        environments: [
          { serverId: "host-id", kind: "host" },
          { serverId: "dev-id", kind: "container" },
        ],
      },
    } as unknown as InstallationConfig;
    const runtimeService = createInstallationSettings(
      config,
      undefined,
      async (kind) => (kind === "host" ? hostClient : devClient) as unknown as DaemonClient,
    );
    const [hostEnv, devEnv] = runtimeService["environments"];

    await expect(hostEnv.prepareProviderAccounts([definition])).resolves.toBeUndefined();
    expect(hostClient.createProviderAccount).toHaveBeenCalledExactlyOnceWith(
      "antigravity",
      creationId,
      "Antigravity Work",
      { workspace: "demo" },
    );

    // Legacy Dev containers skip generic plugin accounts even if a stale binding exists.
    await expect(devEnv.prepareProviderAccounts([definition])).resolves.toBeUndefined();
    expect(devClient.createProviderAccount).not.toHaveBeenCalled();

    await expect(
      devEnv.prepareProviderAccounts([{ ...definition, bindings: { "host-id": providerId } }]),
    ).resolves.toBeUndefined();
    expect(devClient.createProviderAccount).not.toHaveBeenCalled();
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("reconciling a legacy Dev container with a stale gateway entry disables it and settles cleanly", async () => {
  const { service, host, container } = fixture();
  const creationId = "9f1a2b3c-4d5e-4f6a-8b9c-0d1e2f3a4b5c";
  const localId = `gateway-account-${creationId}`;
  const gatewayProvider = {
    extends: "claude",
    label: "Model gateway",
    enabled: true,
    gateway: {},
    env: { ANTHROPIC_BASE_URL: "https://gateway.example.test" },
  };
  host.config.providers = { [localId]: structuredClone(gatewayProvider) };
  container.config.providers = { [localId]: structuredClone(gatewayProvider) };
  const initial = await service.reconcile();
  const saved = await service.update({
    expectedRevision: initial.revision,
    settings: {
      providerDefinitions: [
        {
          id: `managed/${creationId}`,
          providerType: "claude",
          accountSetup: {
            provider: "gateway",
            creationId,
            address: "https://gateway.example.test",
          },
          bindings: { host: localId, container: localId },
          policy: { label: "Model gateway", enabled: true },
        },
      ],
    },
  });
  expect(saved.settings?.providerDefinitions).toHaveLength(1);
  const reconciled = await service.reconcile();
  expect(reconciled.sources.host.error).toBeNull();
  expect(reconciled.sources.container.error).toBeNull();
  expect(host.config.providers[localId]?.enabled).toBe(true);
  expect(container.config.providers[localId]?.enabled).toBe(false);
});
