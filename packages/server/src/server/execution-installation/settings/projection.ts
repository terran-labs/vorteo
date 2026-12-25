import {
  isHostOnlyProviderDefinition,
  planInstallationProviders,
  type InstallationProviderSkip,
} from "./providers.js";
import type { ExecutionEnvironmentKind } from "@getpaseo/protocol/execution-installation";
import { installationResourceRevision } from "./resource-bindings.js";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { DEFAULT_TERMINAL_PROFILES } from "@getpaseo/protocol/terminal-profiles";
import {
  InstallationSettingsSchema,
  UNSET_ACCOUNT_ORDER_MOVES,
  UNSET_PAID_USAGE,
  type PaidUsageAccountChoice,
  installationProviderReference,
  localInstallationProvider,
  type InstallationProjectPolicy,
  type InstallationSettings,
} from "@getpaseo/protocol/installation-settings";
import { composeEnvironmentSystemPrompt, readUserSystemPrompt } from "./instructions.js";
import type { InstallationProvider } from "@getpaseo/protocol/installation-provider";
import { localPrimaryConnection } from "./primary-connection.js";
import { projectTimeZone } from "./time-zone.js";

/** Pick known policy values only. Never journal the daemon config or extension fields. */
export function readInstallationSettings(
  config: MutableDaemonConfig,
  installationInstructions: readonly string[] = [],
): InstallationSettings {
  return InstallationSettingsSchema.parse({
    browserTools: { enabled: config.browserTools.enabled },
    skills: { selection: config.skills?.selection ?? { mode: "all" } },
    mcp: { injectIntoAgents: config.mcp.injectIntoAgents },
    appendSystemPrompt: readUserSystemPrompt(config.appendSystemPrompt, installationInstructions),
    autoArchiveAfterMerge: config.autoArchiveAfterMerge,
    enableTerminalAgentHooks: config.enableTerminalAgentHooks,
    metadataGeneration: {
      providers: config.metadataGeneration.providers.map(
        ({ provider, model, thinkingOptionId }) => ({
          provider: installationProviderReference(provider, config.providers),
          ...(model === undefined ? {} : { model }),
          ...(thinkingOptionId === undefined ? {} : { thinkingOptionId }),
        }),
      ),
    },
    pluginsEnabled: config.pluginsEnabled ?? false,
    terminalProfiles: (config.terminalProfiles ?? DEFAULT_TERMINAL_PROFILES).map(
      ({ id, name, command, args, icon }) => {
        const profile: InstallationSettings["terminalProfiles"][number] = { id, name, command };
        if (args !== undefined) profile.args = args;
        if (icon !== undefined) profile.icon = icon;
        return profile;
      },
    ),
    resourceExclusions: {},
  });
}

/**
 * The daemon's copy of the project policies, with accounts named by their local provider id in
 * that environment so client choosers can filter without the shared catalog.
 */
export function localProjectPolicies(
  settings: InstallationSettings,
  serverId: string,
): Record<string, InstallationProjectPolicy> {
  const policies = structuredClone(settings.projectPolicies ?? {});
  for (const policy of Object.values(policies)) {
    if (!policy.providerIds) continue;
    policy.providerIds = policy.providerIds.flatMap((id) => {
      const local = settings.providerDefinitions?.find((entry) => entry.id === id)?.bindings[
        serverId
      ];
      return local ? [local] : [];
    });
  }
  return policies;
}

/** Daemons that support Automatic always report its marker, false until a coordinator sets it. */
function automaticAware(localConfig: MutableDaemonConfig): boolean {
  return localConfig.installationPrimaryConnectionAutomatic !== undefined;
}

/** Same capability rule as the time zone: daemons that follow the account order report the key. */
function projectAccountOrderMoves(
  settings: Pick<InstallationSettings, "accountOrderMoves">,
  localConfig: MutableDaemonConfig,
): { accountOrderMoves?: NonNullable<MutableDaemonConfig["accountOrderMoves"]> } {
  if (localConfig.accountOrderMoves === undefined) return {};
  return { accountOrderMoves: { ...(settings.accountOrderMoves ?? UNSET_ACCOUNT_ORDER_MOVES) } };
}

/**
 * "When a plan runs out", with each account's choice keyed by this daemon's local account id
 * (the definition's binding for it). Shared between projection and daemon-side admission checks.
 */
export function localPaidUsage(
  settings: Pick<InstallationSettings, "paidUsage" | "providerDefinitions">,
  serverId: string,
): NonNullable<MutableDaemonConfig["paidUsage"]> {
  const paid = settings.paidUsage ?? UNSET_PAID_USAGE;
  const accounts: Record<string, PaidUsageAccountChoice> = {};
  for (const definition of settings.providerDefinitions ?? []) {
    const local = definition.bindings[serverId];
    const choice = paid.accounts[definition.id];
    if (local && choice) accounts[local] = choice;
  }
  return { mode: paid.mode, accounts };
}

/**
 * Same capability rule: daemons that know the setting always report the key; older ones never
 * receive it.
 */
function projectPaidUsage(
  settings: Pick<InstallationSettings, "paidUsage" | "providerDefinitions">,
  localConfig: MutableDaemonConfig,
  serverId: string,
): { paidUsage?: NonNullable<MutableDaemonConfig["paidUsage"]> } {
  if (localConfig.paidUsage === undefined) return {};
  return { paidUsage: localPaidUsage(settings, serverId) };
}

/**
 * The definitions a daemon receives. COMPAT(primaryConnectionAutomatic): added 2026-11-25,
 * remove after 2027-05-25. Older daemons parse definitions strictly and reject the Automatic
 * policy key, so it goes only to daemons that support Automatic.
 */
function daemonDefinitions(
  definitions: InstallationProvider[],
  localConfig: MutableDaemonConfig,
): InstallationProvider[] {
  const automatic = automaticAware(localConfig);
  // COMPAT(accountOrderFloor): added 2026-12-24, remove after 2027-06-24. The same strict
  // daemons reject an account's floor, so it goes only to daemons that report they read it.
  const floor = localConfig.accountOrderFloor === true;
  if (automatic && floor) return definitions;
  return definitions.map((definition) => {
    const policy = { ...definition.policy };
    if (!automatic) delete policy.automaticPrimary;
    if (!floor) delete policy.moveOnAtPct;
    return { ...definition, policy };
  });
}

function projectedProviderDefinitions(
  definitions: readonly InstallationProvider[] | undefined,
  environmentKind: ExecutionEnvironmentKind | undefined,
): InstallationProvider[] | undefined {
  if (!definitions) return undefined;
  if (environmentKind === "container") {
    return definitions.filter((definition) => !isHostOnlyProviderDefinition(definition));
  }
  return [...definitions];
}

/**
 * The patch for one environment, with the provider definitions that could not be applied there.
 * One provider or metadata entry that cannot bind never stops the rest of the settings.
 */
export function planInstallationSettings(
  settings: InstallationSettings,
  serverId: string,
  localConfig: MutableDaemonConfig,
  installationInstructions = "",
  environmentKind?: ExecutionEnvironmentKind,
) {
  const exclusions = settings.resourceExclusions[serverId];
  const projectedDefinitions = projectedProviderDefinitions(
    settings.providerDefinitions,
    environmentKind,
  );
  let effectiveProviders = localConfig.providers;
  let skippedProviders: InstallationProviderSkip[] = [];
  if (projectedDefinitions) {
    const plan = planInstallationProviders(
      projectedDefinitions,
      serverId,
      localConfig.providers,
      exclusions?.providerIds,
    );
    effectiveProviders = plan.providers;
    skippedProviders = plan.skipped;
  }
  const saved = localConfig.installationResourceBindings;
  const localTerminals = [
    ...(localConfig.terminalProfiles ?? DEFAULT_TERMINAL_PROFILES),
    ...(saved?.terminalProfiles ?? []),
  ];
  const localProviders = [
    ...localConfig.metadataGeneration.providers,
    ...(saved?.metadataProviders ?? []),
  ];
  const retainedTerminals = settings.terminalProfiles.flatMap((profile) => {
    if (!exclusions?.terminalProfileIds.includes(profile.id)) return [];
    const local = localTerminals.find((entry) => entry.id === profile.id);
    return local ? [local] : [];
  });
  const metadataProviders = settings.metadataGeneration.providers.map((provider) => {
    const definition = settings.providerDefinitions?.find((entry) => {
      const reference = entry.accountId
        ? `installation-account/${entry.accountId}`
        : entry.bindings[serverId];
      return reference === provider.provider;
    });
    const providerExcluded =
      definition !== undefined &&
      (definition.policy.enabled === false || exclusions?.providerIds?.includes(definition.id));
    const excluded =
      providerExcluded || exclusions?.metadataProviderIds.includes(provider.provider);
    const availableId = localInstallationProvider(provider.provider, effectiveProviders);
    // The account has no usable local entry here, so it cannot generate metadata here. That
    // never stops the other settings for this environment.
    const unavailable = !excluded && availableId === null;
    // An excluded account can be disabled or physically removed, and an unavailable one is
    // missing. Its stable catalog binding still identifies the private metadata options to
    // retain for recovery.
    const localId =
      excluded || unavailable ? (definition?.bindings[serverId] ?? availableId) : availableId;
    return { provider, localId, excluded, unavailable };
  });
  const retained = metadataProviders.filter((entry) => entry.excluded || entry.unavailable);
  const retainedProviders = retained.flatMap(({ provider, localId }) => {
    const choices = localProviders.filter((entry) => entry.provider === localId);
    const local =
      choices.find(
        (entry) =>
          entry.model === provider.model && entry.thinkingOptionId === provider.thinkingOptionId,
      ) ?? choices[0];
    return local ? [local] : [];
  });
  const availableProfiles = settings.terminalProfiles.filter(
    (profile) => !exclusions?.terminalProfileIds.includes(profile.id),
  );
  const terminalProfiles = availableProfiles.map((profile) => {
    const local = localTerminals.find((entry) => entry.id === profile.id);
    const projected = Object.assign({}, local, profile);
    if (profile.args === undefined) delete projected.args;
    if (profile.icon === undefined) delete projected.icon;
    return projected;
  });
  const availableProviders = metadataProviders.filter((entry) => !entry.excluded);
  const providers = availableProviders.flatMap(({ provider, localId, unavailable }) => {
    // An unavailable account keeps its place under its shared reference, which no local
    // provider answers to, so it runs nowhere here. Dropping it instead could empty the list,
    // and to the daemon an empty list means Automatic: metadata prompts would go to accounts
    // the owner did not choose. With the entry kept, the owner's Manual choice stays Manual.
    const target = unavailable ? provider.provider : localId;
    if (target === null) return [];
    const localChoices = localProviders.filter((entry) => entry.provider === target);
    const local =
      localChoices.find(
        (entry) =>
          entry.model === provider.model && entry.thinkingOptionId === provider.thinkingOptionId,
      ) ?? localChoices[0];
    const projected = Object.assign({}, local, provider, { provider: target });
    if (provider.model === undefined) delete projected.model;
    if (provider.thinkingOptionId === undefined) delete projected.thinkingOptionId;
    return [projected];
  });
  const patch = structuredClone({
    ...(settings.browserTools
      ? { browserTools: { enabled: settings.browserTools.enabled && !exclusions?.browserTools } }
      : {}),
    ...(projectedDefinitions
      ? {
          installationProviderPolicy: {
            definitions: daemonDefinitions(projectedDefinitions, localConfig),
            excludedIds: exclusions?.providerIds ?? [],
          },
        }
      : {}),
    ...(settings.skills ? { skills: settings.skills } : {}),
    // Only daemons that keep a copy report the key; older ones would drop it on every pass.
    ...(localConfig.installationProjectPolicies !== undefined
      ? { installationProjectPolicies: localProjectPolicies(settings, serverId) }
      : {}),
    // Same capability rule: daemons that know the setting always report the key.
    ...(localConfig.installationPrimaryConnection !== undefined
      ? {
          installationPrimaryConnection: localPrimaryConnection(settings, serverId),
          // Tells the daemon this coordinator owns the choice, so it stops using the earlier
          // first-usable launch rule. Older coordinators never send it.
          installationPrimaryConnectionSupported: true,
          // Same capability rule: only daemons that support Automatic report the key.
          ...(automaticAware(localConfig) ? { installationPrimaryConnectionAutomatic: true } : {}),
        }
      : {}),
    // Same capability rule: daemons that store the owner's time zone always report the key.
    ...projectTimeZone(settings, localConfig),
    ...projectAccountOrderMoves(settings, localConfig),
    ...projectPaidUsage(settings, localConfig, serverId),
    expectedInstallationResourceRevision: installationResourceRevision(localConfig),
    installationResourceBindings: {
      terminalProfiles: retainedTerminals,
      metadataProviders: retainedProviders,
    },
    mcp: settings.mcp,
    appendSystemPrompt: composeEnvironmentSystemPrompt(
      settings.appendSystemPrompt,
      installationInstructions,
    ),
    autoArchiveAfterMerge: settings.autoArchiveAfterMerge,
    enableTerminalAgentHooks: settings.enableTerminalAgentHooks,
    metadataGeneration: Object.assign({}, localConfig.metadataGeneration, { providers }),
    pluginsEnabled: settings.pluginsEnabled,
    terminalProfiles,
  });
  return { patch, skippedProviders };
}

export function projectInstallationSettings(
  settings: InstallationSettings,
  serverId: string,
  localConfig: MutableDaemonConfig,
  installationInstructions = "",
  environmentKind?: ExecutionEnvironmentKind,
) {
  return planInstallationSettings(
    settings,
    serverId,
    localConfig,
    installationInstructions,
    environmentKind,
  ).patch;
}
