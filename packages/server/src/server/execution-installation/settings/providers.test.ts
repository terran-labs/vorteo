import { expect, test } from "vitest";
import type { InstallationProvider } from "@getpaseo/protocol/installation-provider";
import type { ProviderOverrides } from "@getpaseo/protocol/provider-config";
import {
  persistInstallationProviders,
  readInstallationProviders,
  mergeInstallationProviders,
  projectInstallationProviders,
  planInstallationProviders,
  installationProvidersSettled,
  installationAccountBindingsComplete,
  validateProviderAccountSetup,
} from "./providers.js";
const accountId = "ef227b47-c914-4d5b-bd92-2e50d784407b";
const host: ProviderOverrides = {
  "host-account": {
    extends: "codex",
    installationAccountId: accountId,
    label: "Shared account",
    enabled: true,
    env: { CODEX_HOME: "/private/host/account", TOKEN: "private-host-value" },
    command: ["/host/codex"],
    options: { local: "host" },
    models: [{ id: "model-a", label: "A" }],
  },
};
const dev: ProviderOverrides = {
  "dev-account": {
    ...host["host-account"],
    env: { CODEX_HOME: "/private/dev/account", TOKEN: "private-dev-value" },
    command: ["/dev/codex"],
    options: { local: "dev" },
  },
};

test("only explicit exclusions or disabled accounts waive a required account binding", () => {
  const definitions = readInstallationProviders("host", host);
  const definition = definitions[0];
  expect(installationAccountBindingsComplete(definitions, "host")).toBe(true);
  expect(installationAccountBindingsComplete(definitions, "dev")).toBe(false);
  expect(installationAccountBindingsComplete(definitions, "dev", [definition.id])).toBe(true);
  expect(installationAccountBindingsComplete([{ ...definition, removed: true }], "dev")).toBe(true);
  expect(
    installationAccountBindingsComplete(
      [{ ...definition, policy: { ...definition.policy, enabled: false } }],
      "dev",
    ),
  ).toBe(true);
  const plugin = { ...definition, accountId: undefined, providerType: "plugin-agent" };
  expect(installationAccountBindingsComplete([plugin], "dev")).toBe(true);
  // A legacy container needs only the accounts set up in it. The Host needs every account.
  expect(installationAccountBindingsComplete(definitions, "dev", [], "container")).toBe(true);
  expect(installationAccountBindingsComplete(definitions, "other-host", [], "host")).toBe(false);
});
test("an environment's own Claude or Codex provider never blocks another environment", () => {
  // Each daemon reports its built-in providers as environment-scoped definitions.
  const definitions = [
    ...readInstallationProviders("host", { claude: {}, codex: {} }),
    ...readInstallationProviders("dev", { claude: {}, codex: {} }),
  ];
  expect(definitions.map((definition) => definition.id)).toContain("environment/host/claude");
  expect(installationAccountBindingsComplete(definitions, "host")).toBe(true);
  expect(installationAccountBindingsComplete(definitions, "dev")).toBe(true);
});
test("verified accounts share one portable definition while credentials and runtime state remain local", () => {
  const observed = {
    host: readInstallationProviders("host", host),
    dev: readInstallationProviders("dev", dev),
  };
  const merged = mergeInstallationProviders(observed);
  expect(merged.needsReview).toBe(false);
  expect(merged.candidates.host).toEqual(merged.candidates.dev);
  expect(merged.candidates.host).toHaveLength(1);
  expect(merged.candidates.host[0].bindings).toEqual({ host: "host-account", dev: "dev-account" });
  const serialized = JSON.stringify(merged);
  for (const value of ["TOKEN", "private-host-value", "CODEX_HOME", "/host/codex", "options"])
    expect(serialized).not.toContain(value);
  const definition = {
    ...merged.candidates.host[0],
    policy: { label: "Renamed globally", enabled: false },
  };
  const projected = projectInstallationProviders([definition], "dev", dev);
  expect(projected["dev-account"]).toMatchObject({
    label: "Renamed globally",
    enabled: false,
    env: dev["dev-account"].env,
    command: ["/dev/codex"],
    options: { local: "dev" },
  });
  expect(projected["dev-account"].models).toBeUndefined();
  expect(dev["dev-account"].label).toBe("Shared account");
});
test("matching labels and local IDs never merge unverified accounts or discard another environment", () => {
  const unverified = { codex: { label: "Codex 1", enabled: true } };
  const merged = mergeInstallationProviders({
    host: readInstallationProviders("host", unverified),
    dev: readInstallationProviders("dev", unverified),
  });
  expect(merged.needsReview).toBe(false);
  expect(merged.candidates.host).toHaveLength(2);
  expect(merged.candidates.host.map((entry) => entry.id)).toEqual([
    "environment/dev/codex",
    "environment/host/codex",
  ]);
  expect(merged.candidates.host).toEqual(merged.candidates.dev);
});
test("Dev defaults preserve a restored Host legacy binding used by existing sessions", () => {
  const restoredHost: ProviderOverrides = {
    codex: { enabled: true, env: { CODEX_HOME: "/host/legacy" } },
    ...host,
  };
  const container: ProviderOverrides = {
    codex: { enabled: false, env: { CODEX_HOME: "/dev/legacy" } },
    ...dev,
  };
  const merged = mergeInstallationProviders({
    host: readInstallationProviders("host", restoredHost),
    dev: readInstallationProviders("dev", container),
  });
  expect(merged.conflicts).toEqual([]);
  const projectedHost = projectInstallationProviders(merged.candidates.dev, "host", restoredHost);
  const projectedDev = projectInstallationProviders(merged.candidates.dev, "dev", container);
  expect(projectedHost.codex).toEqual(restoredHost.codex);
  expect(projectedDev.codex).toEqual(container.codex);
  expect(Object.keys(projectedHost)).toEqual(Object.keys(restoredHost));
  expect(Object.keys(projectedDev)).toEqual(Object.keys(container));
});
test("conflicting account policies retain complete candidates for explicit resolution", () => {
  const differing = structuredClone(dev);
  differing["dev-account"].enabled = false;
  differing["dev-account"].label = "Different local label";
  differing["pi"] = { enabled: true, label: "Pi" };
  const merged = mergeInstallationProviders({
    host: readInstallationProviders("host", host),
    dev: readInstallationProviders("dev", differing),
  });
  expect(merged.conflicts).toEqual([`account/${accountId}`]);
  expect(merged.needsReview).toBe(true);
  for (const candidate of Object.values(merged.candidates)) {
    expect(candidate).toHaveLength(2);
    expect(candidate[0].bindings).toEqual({ host: "host-account", dev: "dev-account" });
  }
  expect(merged.candidates.host[0].policy.label).toBe("Shared account");
  expect(merged.candidates.dev[0].policy.label).toBe("Different local label");
});
test("exclusions only disable the chosen local binding and never create authentication", () => {
  const definitions = mergeInstallationProviders({
    host: readInstallationProviders("host", host),
    dev: readInstallationProviders("dev", dev),
  }).candidates.host;
  const excluded = projectInstallationProviders(definitions, "dev", dev, [definitions[0].id]);
  expect(excluded["dev-account"].enabled).toBe(false);
  expect(excluded["dev-account"].env).toEqual(dev["dev-account"].env);
  expect(projectInstallationProviders(definitions, "host", host)["host-account"].enabled).toBe(
    true,
  );
  expect(projectInstallationProviders(definitions, "unbound", {})).toEqual({});
  // A definition that cannot bind is named and left alone; it stops nothing else.
  const builtin = {
    id: "environment/dev/pi",
    providerType: "pi",
    bindings: { dev: "pi" },
    policy: { order: 3 },
  };
  expect(planInstallationProviders([...definitions, builtin], "dev", { pi: {} })).toEqual({
    providers: { pi: { order: 3 } },
    skipped: [
      { id: definitions[0].id, localId: "dev-account", reason: "not_set_up", reported: true },
    ],
  });
  const changed = structuredClone(dev);
  changed["dev-account"].installationAccountId = "7902159c-15b4-49de-b746-0a7bc33424e9";
  const rebound = planInstallationProviders([...definitions, builtin], "dev", {
    ...changed,
    pi: {},
  });
  expect(rebound.providers).toEqual({ ...changed, pi: { order: 3 } });
  expect(rebound.skipped).toMatchObject([{ reason: "account_changed", reported: true }]);
  // Switched off in Settings but unable to match here: the local entry is switched off, never
  // left on with nothing said.
  const off = { ...definitions[0], policy: { ...definitions[0].policy, enabled: false } };
  const switchedOff = planInstallationProviders([off], "dev", changed);
  expect(switchedOff.providers["dev-account"]).toEqual({
    ...changed["dev-account"],
    enabled: false,
  });
  expect(switchedOff.skipped).toMatchObject([{ reason: "account_changed", reported: false }]);
  // Two definitions claiming one local entry: neither is applied, whatever their order.
  const twin = { ...definitions[0], id: "account/twin", policy: { label: "Twin", enabled: false } };
  const contested = planInstallationProviders([twin, ...definitions, builtin], "dev", {
    ...dev,
    pi: {},
  });
  expect(contested.providers).toEqual({ ...dev, pi: { order: 3 } });
  expect(contested.skipped.map((skip) => [skip.id, skip.reason, skip.reported])).toEqual([
    ["account/twin", "shared_binding", false],
    [definitions[0].id, "shared_binding", true],
  ]);
});
test("observations cannot assign foreign bindings or conceal duplicate account bindings", () => {
  const entries = readInstallationProviders("host", host);
  expect(() => mergeInstallationProviders({ dev: entries })).toThrow("another environment");
  expect(() =>
    mergeInstallationProviders({
      host: [...entries, { ...entries[0], bindings: { host: "other-account" } }],
    }),
  ).toThrow("multiple provider bindings");
  expect(() => mergeInstallationProviders({ host: [{ ...entries[0], id: "forged" }] })).toThrow(
    "conflicting identity",
  );
});

test("portable replacement retains independent persisted runtime extensions", () => {
  const local = {
    codex: {
      label: "Before",
      models: [{ id: "old", label: "Old" }],
      env: { PRIVATE: "original" },
      runtimeExtension: { retained: true },
    },
  };
  const definition = readInstallationProviders("host", local)[0];
  definition.policy = { label: "After" };
  const projected = projectInstallationProviders([definition], "host", local);
  expect(projected.codex).toHaveProperty("runtimeExtension", { retained: true });
  const persisted = { codex: { ...local.codex, env: { PRIVATE: "independent edit" } } };
  const next = persistInstallationProviders(persisted, projected);
  expect(next.codex).toMatchObject({
    label: "After",
    env: { PRIVATE: "independent edit" },
    runtimeExtension: { retained: true },
  });
  expect(next.codex.models).toBeUndefined();
});

test("launch admission rejects excluded, removed, rebound and pending providers before local projection catches up", async () => {
  const { assertInstallationProviderLaunch } = await import("./provider-admission.js");
  const { MutableDaemonConfigSchema } = await import("@getpaseo/protocol/messages");
  const { readInstallationSettings } = await import("./projection.js");
  const config = MutableDaemonConfigSchema.parse({
    mcp: { injectIntoAgents: false },
    providers: host,
  });
  const definitions = readInstallationProviders("host", config.providers);
  const admission = {
    installationId: "4c07b582-7d41-4be4-9725-36f975708983",
    serverId: "host",
    environment: "host" as const,
    revision: 2,
    installationInstructions: "",
    settings: { ...readInstallationSettings(config), providerDefinitions: definitions },
  };
  expect(() => assertInstallationProviderLaunch(config, "host-account", admission)).not.toThrow();
  // A rename or reorder that has not reached this daemon never refuses a launch, and a
  // definition that cannot be applied here refuses only itself.
  Object.assign(definitions[0].policy, { label: "Renamed", description: "Moved", order: 4.5 });
  definitions.push({
    id: "plugin/grok-provider/grok",
    providerType: "grok",
    bindings: { host: "grok" },
    policy: { label: "Grok", order: 9.99 },
  });
  expect(() => assertInstallationProviderLaunch(config, "host-account", admission)).not.toThrow();
  expect(() => assertInstallationProviderLaunch(config, "grok", admission)).toThrow("not set up");
  admission.settings.resourceExclusions.host = {
    terminalProfileIds: [],
    metadataProviderIds: [],
    providerIds: [definitions[0].id],
  };
  expect(() => assertInstallationProviderLaunch(config, "host-account", admission)).toThrow(
    "excluded",
  );
  admission.settings.resourceExclusions = {};
  definitions[0].removed = true;
  expect(() => assertInstallationProviderLaunch(config, "host-account", admission)).toThrow(
    "disabled",
  );
  definitions[0].removed = false;
  definitions[0].policy.enabled = false;
  expect(() => assertInstallationProviderLaunch(config, "host-account", admission)).toThrow(
    "disabled",
  );
  definitions[0].policy.enabled = true;
  delete definitions[0].policy.models;
  expect(() => assertInstallationProviderLaunch(config, "host-account", admission)).toThrow(
    "still being applied",
  );
  delete config.providers["host-account"].models;
  expect(() => assertInstallationProviderLaunch(config, "host-account", admission)).not.toThrow();
  config.providers["host-account"].installationAccountId = "7902159c-15b4-49de-b746-0a7bc33424e9";
  expect(() => assertInstallationProviderLaunch(config, "host-account", admission)).toThrow(
    "account binding changed",
  );
  admission.settings.providerDefinitions = [];
  expect(() => assertInstallationProviderLaunch(config, "host-account", admission)).toThrow(
    "unique shared catalog binding",
  );
});

test("local removal requires its own environment exclusion and retains missing or removed bindings as unavailable", async () => {
  const { assertInstallationProviderRemoval } = await import("./provider-admission.js");
  const { MutableDaemonConfigSchema } = await import("@getpaseo/protocol/messages");
  const { readInstallationSettings } = await import("./projection.js");
  const config = MutableDaemonConfigSchema.parse({
    mcp: { injectIntoAgents: false },
    providers: host,
  });
  const definitions = readInstallationProviders("host", host);
  const admission = {
    installationId: "4c07b582-7d41-4be4-9725-36f975708983",
    serverId: "host",
    environment: "host" as const,
    revision: 2,
    installationInstructions: "",
    settings: { ...readInstallationSettings(config), providerDefinitions: definitions },
  };
  expect(() => assertInstallationProviderRemoval("host-account", admission)).toThrow(
    "Exclude this provider",
  );
  admission.settings.resourceExclusions.dev = {
    terminalProfileIds: [],
    metadataProviderIds: [],
    providerIds: [definitions[0].id],
  };
  expect(() => assertInstallationProviderRemoval("host-account", admission)).toThrow(
    "Exclude this provider",
  );
  definitions[0].removed = true;
  expect(() => assertInstallationProviderRemoval("host-account", admission)).not.toThrow();
  definitions[0].removed = false;
  admission.settings.resourceExclusions.host = admission.settings.resourceExclusions.dev;
  expect(() => assertInstallationProviderRemoval("host-account", admission)).not.toThrow();
  expect(() => assertInstallationProviderRemoval("unbound-local-runtime", admission)).not.toThrow();
  expect(projectInstallationProviders(definitions, "host", {}, [definitions[0].id])).toEqual({});
  const removed = { "host-account": { ...host["host-account"], removed: true } };
  expect(projectInstallationProviders(definitions, "host", removed, [definitions[0].id])).toEqual({
    "host-account": { ...removed["host-account"], enabled: false },
  });
  expect(planInstallationProviders(definitions, "host", removed)).toMatchObject({
    providers: removed,
    skipped: [{ reason: "not_set_up" }],
  });
});

test("restoration retains account identity and stays excluded until portable policy catches up", async () => {
  const { assertInstallationProviderProjection, assertInstallationProviderLaunch } =
    await import("./provider-admission.js");
  const { MutableDaemonConfigSchema } = await import("@getpaseo/protocol/messages");
  const { readInstallationSettings } = await import("./projection.js");
  const installation = {
    installationId: "4c07b582-7d41-4be4-9725-36f975708983",
    serverId: "host",
    environment: "host" as const,
    revision: 1,
  };
  const config = MutableDaemonConfigSchema.parse({
    mcp: { injectIntoAgents: false },
    providers: host,
    sharedProviderPreferences: {
      version: 1,
      revision: 1,
      providers: {},
      legacyProfiles: {},
      installation,
    },
  });
  const definitions = readInstallationProviders("host", host);
  definitions[0].policy.label = "Renamed while removed";
  config.providers["host-account"].removed = true;
  config.providers["host-account"].enabled = false;
  const admission = {
    ...installation,
    revision: 2,
    installationInstructions: "",
    settings: {
      ...readInstallationSettings(config),
      providerDefinitions: definitions,
      resourceExclusions: {
        host: { terminalProfileIds: [], metadataProviderIds: [], providerIds: [definitions[0].id] },
      },
    },
  };
  const patch = { providers: { "host-account": { removed: false, enabled: false } } };
  expect(() => assertInstallationProviderProjection(config, patch, admission)).not.toThrow();
  expect(() =>
    assertInstallationProviderProjection(
      config,
      {
        providers: { "host-account": { ...patch.providers["host-account"], label: "Independent" } },
      },
      admission,
    ),
  ).toThrow("installation coordinator");
  config.providers["host-account"].removed = false;
  expect(() => assertInstallationProviderLaunch(config, "host-account", admission)).toThrow(
    "excluded",
  );
  config.providers["host-account"].removed = true;
  config.providers["host-account"].installationAccountId = "7902159c-15b4-49de-b746-0a7bc33424e9";
  expect(() => assertInstallationProviderProjection(config, patch, admission)).toThrow(
    "account binding changed",
  );
});

test("only authenticated built-ins enroll without a configured source or local override", async () => {
  const { enrollInstallationPluginProviders } = await import("./providers.js");
  const { MutableDaemonConfigSchema } = await import("@getpaseo/protocol/messages");
  const { readInstallationSettings } = await import("./projection.js");
  const settings = {
    ...readInstallationSettings(
      MutableDaemonConfigSchema.parse({ mcp: { injectIntoAgents: false } }),
    ),
    pluginsEnabled: false,
    plugins: [],
    providerDefinitions: [],
  };
  const plugin = {
    id: "grok-provider",
    builtin: true as const,
    path: "",
    enabled: true,
    status: "running" as const,
    providers: [{ id: "grok", label: "Grok" }],
  };
  const input = { settings, serverId: "host", plugins: [plugin], providers: {} };
  const discovered = enrollInstallationPluginProviders(input);
  expect(discovered).toEqual([
    {
      id: "plugin/grok-provider/grok",
      providerType: "grok",
      bindings: { host: "grok" },
      policy: { label: "Grok" },
    },
  ]);
  // A reorder gives every provider a position, and the owner may switch one on, before this
  // daemon has any entry for it. Such a provider is simply not present here.
  const codex = {
    id: "environment/host/codex",
    providerType: "codex",
    bindings: { host: "codex" },
    policy: { enabled: true, order: 1 },
  };
  for (const policy of [
    { label: "Grok", order: 8.99 },
    { label: "Grok", order: 8.99, enabled: false },
    { label: "Grok", order: 8.99, enabled: true, description: "Switched on elsewhere" },
  ])
    expect(
      planInstallationProviders([codex, { ...discovered[0]!, policy }], "host", {
        codex: { enabled: true, order: 0 },
      }),
    ).toEqual({
      providers: { codex: { enabled: true, order: 1 } },
      skipped: [
        { id: "plugin/grok-provider/grok", localId: "grok", reason: "not_set_up", reported: false },
      ],
    });
  const directory = {
    ...plugin,
    builtin: undefined,
    path: "/plugins/grok",
    installation: { identity: { kind: "directory" as const, path: "/plugins/grok" } },
  };
  const external = {
    ...input,
    plugins: [directory],
    providers: { grok: {} },
    settings: { ...settings, pluginsEnabled: true },
  };
  expect(enrollInstallationPluginProviders(external)).toEqual([]);
  expect(
    enrollInstallationPluginProviders({ ...external, plugins: [{ ...directory, builtin: true }] }),
  ).toEqual([]);
  const plugins = [{ id: plugin.id, enabled: true, source: { kind: "directory" as const } }];
  expect(
    enrollInstallationPluginProviders({ ...external, settings: { ...settings, plugins } }),
  ).toEqual([]);
  expect(
    enrollInstallationPluginProviders({ ...external, settings: { ...external.settings, plugins } }),
  ).toHaveLength(1);
  for (const override of [
    { enabled: false },
    { status: "disabled" as const },
    { status: "failed" as const },
  ]) {
    expect(
      enrollInstallationPluginProviders({ ...input, plugins: [{ ...plugin, ...override }] }),
    ).toEqual([]);
  }
  expect(
    enrollInstallationPluginProviders({ ...input, providers: { grok: { removed: true } } }),
  ).toEqual([]);
  // A local account already uses the built-in's id: the registration is left out, not refused.
  for (const grok of [{ extends: "codex" }, { installationAccountId: accountId }]) {
    expect(enrollInstallationPluginProviders({ ...input, providers: { grok } })).toEqual([]);
  }
  settings.resourceExclusions.host = {
    terminalProfileIds: [],
    metadataProviderIds: [],
    pluginIds: [plugin.id],
  };
  expect(enrollInstallationPluginProviders(input)).toEqual([]);
});

test("plugin enrollment requires an approved running source and rejects local account shadows", async () => {
  const { enrollInstallationPluginProviders } = await import("./providers.js");
  const { InstallationSettingsSchema } = await import("@getpaseo/protocol/installation-settings");
  const { MutableDaemonConfigSchema } = await import("@getpaseo/protocol/messages");
  const { readInstallationSettings } = await import("./projection.js");
  const settings = InstallationSettingsSchema.parse({
    ...readInstallationSettings(
      MutableDaemonConfigSchema.parse({ mcp: { injectIntoAgents: false } }),
    ),
    providerDefinitions: [],
    pluginsEnabled: true,
    plugins: [{ id: "approved", enabled: true, source: { kind: "directory" } }],
  });
  const plugin = {
    id: "approved",
    enabled: true,
    status: "running" as const,
    path: "/private/plugin",
    installation: { identity: { kind: "directory" as const, path: "/private/plugin" } },
    providers: [{ id: "plugin-runtime", label: "Runtime" }],
  };
  const input = {
    settings,
    serverId: "host",
    plugins: [plugin],
    providers: { "plugin-runtime": {} },
  };
  const [enrolled] = enrollInstallationPluginProviders(input);
  // Enrollment is not an owner choice, so the provider stays on the detection default.
  expect(enrolled?.policy).toEqual({ label: "Runtime" });
  expect(
    enrollInstallationPluginProviders({ ...input, plugins: [{ ...plugin, id: "unapproved" }] }),
  ).toEqual([]);
  expect(
    enrollInstallationPluginProviders({ ...input, plugins: [{ ...plugin, status: "disabled" }] }),
  ).toEqual([]);
  expect(
    enrollInstallationPluginProviders({
      ...input,
      plugins: [{ ...plugin, installation: undefined }],
    }),
  ).toEqual([]);
  // A local account that already uses the plugin provider's id is left out and named. It
  // once failed the whole environment, which then received no shared settings.
  const conflicts: string[] = [];
  for (const shadow of [
    { extends: "codex", label: "Different account" },
    { installationAccountId: accountId },
  ]) {
    expect(
      enrollInstallationPluginProviders({
        ...input,
        providers: { "plugin-runtime": shadow },
        onConflict: (id) => conflicts.push(id),
      }),
    ).toEqual([]);
  }
  expect(conflicts).toEqual(["plugin/approved/plugin-runtime", "plugin/approved/plugin-runtime"]);
  settings.resourceExclusions.host = {
    terminalProfileIds: [],
    metadataProviderIds: [],
    pluginIds: ["approved"],
  };
  expect(enrollInstallationPluginProviders(input)).toEqual([]);
});

test("removed definitions disable local runtime without losing credentials or stable account bindings", () => {
  const definition = { ...readInstallationProviders("host", host)[0], removed: true };
  const projected = projectInstallationProviders([definition], "host", host);
  expect(projected["host-account"]).toEqual({ ...host["host-account"], enabled: false });
  expect(definition.bindings).toEqual({ host: "host-account" });
  expect(
    projectInstallationProviders([{ ...definition, removed: false }], "host", projected),
  ).toEqual(host);
});

test("generic managed accounts validate baseProviderId bindings and skip excluded environments in completeness checks", () => {
  const creationId = "8c5d9e20-12ab-4cd3-9ef4-567890abcdef";
  const localId = `antigravity-account-${creationId}`;
  const definition: InstallationProvider = {
    id: `managed/${creationId}`,
    providerType: "antigravity",
    accountSetup: {
      provider: "generic",
      baseProviderId: "antigravity",
      creationId,
      options: { profile: "work" },
    },
    bindings: { host: localId },
    policy: { label: "Antigravity Work", enabled: true },
  };
  expect(() => validateProviderAccountSetup(definition)).not.toThrow();
  expect(() => validateProviderAccountSetup({ ...definition, providerType: "generic" })).toThrow(
    "deterministic binding IDs",
  );
  expect(() =>
    validateProviderAccountSetup({
      ...definition,
      bindings: { host: `generic-account-${creationId}` },
    }),
  ).toThrow("deterministic binding IDs");

  expect(installationAccountBindingsComplete([definition], "host", [], "host")).toBe(true);
  expect(installationAccountBindingsComplete([definition], "dev")).toBe(false);
  expect(installationAccountBindingsComplete([definition], "dev", [], "container")).toBe(true);
  expect(installationAccountBindingsComplete([definition], "dev", [definition.id])).toBe(true);

  const localHost: ProviderOverrides = {
    [localId]: {
      extends: "antigravity",
      label: "Local",
      env: { HOME: "/private/host/antigravity" },
    },
  };
  const projectedHost = projectInstallationProviders([definition], "host", localHost);
  expect(projectedHost[localId]).toMatchObject({
    extends: "antigravity",
    label: "Antigravity Work",
    enabled: true,
    env: { HOME: "/private/host/antigravity" },
  });
  expect(projectInstallationProviders([definition], "dev", {}, [definition.id])).toEqual({});
});

test("the 24 December reorder shape applies every provider except the plugin one this computer lacks", async () => {
  const { assertInstallationProviderLaunch } = await import("./provider-admission.js");
  const { MutableDaemonConfigSchema } = await import("@getpaseo/protocol/messages");
  const { readInstallationSettings } = await import("./projection.js");
  const { InstallationProviderSchema } = await import("@getpaseo/protocol/installation-provider");
  // The redacted shape of an installation where a reorder gave all 25 definitions a position
  // and one plugin provider had no local entry. Every id and label here is synthetic.
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const builtins: Array<[type: string, order: number, enabled?: boolean]> = [
    ["antigravity", 0, true],
    ["claude", 1, false],
    ["codex", 2.03, false],
    ["copilot", 3, false],
    ["muse", 4, false],
    ["omp", 5.99],
    ["opencode", 6, false],
    ["pi", 7, false],
  ];
  const definitions = [
    ...[1, 3, 5].map((n, index) => ({
      id: `account/${uuid(n)}`,
      providerType: "codex",
      accountId: uuid(n),
      bindings: { srv_HOST: `codex-account-${uuid(n + 1)}` },
      policy: { enabled: true, label: `Codex ${index + 1}`, order: 2 + index / 100 },
    })),
    ...builtins.flatMap(([type, order, enabled]) =>
      ["srv_HOST", "srv_DEV"].map((serverId) => ({
        id: `environment/${serverId}/${type}`,
        providerType: type,
        // The second environment was retired, so its definitions kept no binding.
        bindings: serverId === "srv_HOST" ? { srv_HOST: type } : {},
        policy: { order, ...(enabled === undefined ? {} : { enabled }) },
      })),
    ),
    ...[7, 8, 9, 10].map((n, index) => ({
      id: n === 9 ? `environment/srv_HOST/claude-account-${uuid(n)}` : `managed/${uuid(n)}`,
      providerType: "claude",
      accountSetup: { provider: "claude" as const, creationId: uuid(n) },
      bindings: { srv_HOST: `claude-account-${uuid(n)}` },
      policy: { enabled: true, label: `Claude ${index + 1}`, order: 1.01 + index / 100 },
    })),
    {
      id: "plugin/grok-provider/grok",
      providerType: "grok",
      bindings: { srv_HOST: "grok" },
      policy: { label: "Grok", order: 8.99 },
    },
    {
      id: "plugin/hoplite-provider/hoplite",
      providerType: "hoplite",
      bindings: { srv_HOST: "hoplite" },
      policy: { label: "Hoplite", order: 9.99 },
    },
  ].map((definition) => InstallationProviderSchema.parse(definition));
  expect(definitions).toHaveLength(25);
  // Every bound provider has its local entry, without a position yet, except Hoplite.
  const local: ProviderOverrides = {};
  for (const definition of definitions) {
    const id = definition.bindings.srv_HOST;
    if (!id || id === "hoplite") continue;
    local[id] = {
      ...(id === definition.providerType ? {} : { extends: definition.providerType }),
      ...(definition.accountId ? { installationAccountId: definition.accountId } : {}),
      ...(definition.policy.label ? { label: definition.policy.label } : {}),
      ...(definition.policy.enabled === undefined ? {} : { enabled: definition.policy.enabled }),
    };
  }
  const excluded = ["copilot", "muse", "omp", "opencode", "pi"].map(
    (type) => `environment/srv_DEV/${type}`,
  );
  const plan = planInstallationProviders(definitions, "srv_HOST", local, excluded);
  expect(plan.skipped).toEqual([
    {
      id: "plugin/hoplite-provider/hoplite",
      localId: "hoplite",
      reason: "not_set_up",
      reported: false,
    },
  ]);
  expect(plan.providers.hoplite).toBeUndefined();
  for (const definition of definitions) {
    const id = definition.bindings.srv_HOST;
    if (id && id !== "hoplite") expect(plan.providers[id]?.order).toBe(definition.policy.order);
  }
  expect(installationProvidersSettled(definitions, "srv_HOST", plan.providers, excluded)).toBe(
    true,
  );
  // Before the positions reached the daemon, no other provider's launch was held back.
  const config = MutableDaemonConfigSchema.parse({
    mcp: { injectIntoAgents: false },
    providers: local,
  });
  const admission = {
    installationId: "4c07b582-7d41-4be4-9725-36f975708983",
    serverId: "srv_HOST",
    environment: "host" as const,
    revision: 98,
    installationInstructions: "",
    settings: {
      ...readInstallationSettings(config),
      providerDefinitions: definitions,
      resourceExclusions: {
        srv_HOST: { terminalProfileIds: [], metadataProviderIds: [], providerIds: excluded },
      },
    },
  };
  for (const id of [`codex-account-${uuid(2)}`, `claude-account-${uuid(8)}`, "antigravity", "grok"])
    expect(() => assertInstallationProviderLaunch(config, id, admission)).not.toThrow();
  expect(() => assertInstallationProviderLaunch(config, "hoplite", admission)).toThrow(
    "not set up",
  );
});
