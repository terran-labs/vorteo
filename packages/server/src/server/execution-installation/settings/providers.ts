import type { ExecutionEnvironmentKind } from "@getpaseo/protocol/execution-installation";
import type { InstallationSettings } from "@getpaseo/protocol/installation-settings";
import type { PluginListItem } from "@getpaseo/protocol/messages";
import { isDeepStrictEqual } from "node:util";
import {
  InstallationProviderSchema,
  InstallationProviderPolicySchema,
  type InstallationProvider,
} from "@getpaseo/protocol/installation-provider";
import {
  isValidGenericAccountBase,
  type ProviderOverrides,
} from "@getpaseo/protocol/provider-config";
import { resolveProviderType } from "@getpaseo/protocol/provider-preferences";
import { gatewayAddressAllowed } from "../../gateway/gateway-address.js";
import { normalizeGatewayAddress } from "../../gateway/gateway-client.js";

const policyKeys = InstallationProviderPolicySchema.keyof().options;

/** Matching labels are never account identity. Unverified bindings remain distinct. */
export function readInstallationProviders(
  serverId: string,
  providers: ProviderOverrides,
): InstallationProvider[] {
  return Object.entries(providers)
    .filter(([, provider]) => !provider.removed)
    .map(([localId, provider]) => {
      const accountId = provider.installationAccountId;
      const policy: Record<string, unknown> = {};
      for (const key of policyKeys) if (provider[key] !== undefined) policy[key] = provider[key];
      return InstallationProviderSchema.parse({
        id: accountId
          ? `account/${accountId}`
          : `environment/${encodeURIComponent(serverId)}/${localId}`,
        providerType: resolveProviderType(localId, providers),
        ...(accountId ? { accountId } : {}),
        bindings: { [serverId]: localId },
        policy,
      });
    })
    .sort((left, right) => left.id.localeCompare(right.id));
}

/** Preserve the union in every candidate, and require a choice for competing portable values. */
export function mergeInstallationProviders(observations: Record<string, InstallationProvider[]>) {
  const definitions = new Map<string, InstallationProvider[]>();
  for (const [serverId, items] of Object.entries(observations)) {
    const observedBindings = new Set<string>();
    for (const item of items) {
      const validated = InstallationProviderSchema.parse(item);
      if (Object.keys(validated.bindings).length !== 1 || !validated.bindings[serverId])
        throw new Error("A provider observation cannot assign bindings in another environment");
      const localId = validated.bindings[serverId];
      const expectedId = validated.accountId
        ? `account/${validated.accountId}`
        : `environment/${encodeURIComponent(serverId)}/${localId}`;
      if (validated.id !== expectedId)
        throw new Error("Provider observation has a conflicting identity");
      if (observedBindings.has(localId)) throw new Error("Duplicate local provider binding");
      observedBindings.add(localId);
      const group = definitions.get(validated.id) ?? [];
      if (group.some((entry) => entry.bindings[serverId]))
        throw new Error("An account has multiple provider bindings in one environment");
      group.push(validated);
      definitions.set(validated.id, group);
    }
  }
  const conflicts: string[] = [];
  const candidates: Record<string, InstallationProvider[]> = {};
  for (const serverId of Object.keys(observations)) candidates[serverId] = [];
  for (const [id, choices] of definitions) {
    const first = choices[0]!;
    if (
      choices.some(
        (entry) => entry.providerType !== first.providerType || entry.accountId !== first.accountId,
      )
    )
      throw new Error("Provider identity has conflicting account or runtime types");
    if (choices.some((entry) => !isDeepStrictEqual(entry.policy, first.policy))) conflicts.push(id);
    const bindings = Object.fromEntries(choices.flatMap((entry) => Object.entries(entry.bindings)));
    for (const [serverId, catalog] of Object.entries(candidates)) {
      const chosen = choices.find((entry) => entry.bindings[serverId]) ?? first;
      catalog.push(structuredClone({ ...chosen, bindings }));
    }
  }
  for (const catalog of Object.values(candidates))
    catalog.sort((left, right) => left.id.localeCompare(right.id));
  return { candidates, conflicts: conflicts.sort(), needsReview: conflicts.length > 0 };
}

function localProvider(providers: ProviderOverrides, id: string) {
  return Object.hasOwn(providers, id) ? providers[id] : undefined;
}

/** Why one shared definition was left unapplied in one environment. */
export type InstallationProviderSkipReason =
  | "not_set_up"
  | "type_changed"
  | "account_changed"
  | "shared_binding";

export interface InstallationProviderSkip {
  /** The shared definition's id. Never a label. */
  id: string;
  localId: string;
  reason: InstallationProviderSkipReason;
  /**
   * False when nothing needs the owner: the definition is off, removed or excluded here, or it
   * is a plugin's provider that this computer does not have.
   */
  reported: boolean;
}

export interface InstallationProviderPlan {
  /** A full local replacement, not a merge patch. Omitted portable fields are removed. */
  providers: ProviderOverrides;
  skipped: InstallationProviderSkip[];
}

const SKIP_REFUSALS: Record<InstallationProviderSkipReason, string> = {
  not_set_up: "The shared provider needs a matching local runtime binding",
  type_changed: "The shared provider needs a matching local runtime binding",
  account_changed: "The shared provider account binding changed",
  shared_binding: "Several shared providers use the same local binding",
};

/** The refusal a caller gives when it needs exactly this definition applied. */
export function installationProviderSkipRefusal(reason: InstallationProviderSkipReason): string {
  return SKIP_REFUSALS[reason];
}

// A plugin's own provider, not an account. Discovery can precede the daemon's provider
// defaults, and a plugin can be absent from one computer, so a missing local entry means
// "not present here" whatever the shared policy says. Reordering in Settings, and the
// coordinator's own order stamping, give such a definition a position with no local entry.
function isPluginRuntime(definition: InstallationProvider, localId: string) {
  return (
    definition.id.startsWith("plugin/") &&
    definition.providerType === localId &&
    !definition.accountId &&
    !definition.accountSetup
  );
}

/** How many definitions name each local entry here. */
function countClaims(definitions: readonly InstallationProvider[], serverId: string) {
  const claims = new Map<string, number>();
  for (const definition of definitions) {
    const localId = definition.bindings[serverId];
    if (localId) claims.set(localId, (claims.get(localId) ?? 0) + 1);
  }
  return claims;
}

/** Why this definition cannot be applied to the local entry it names, or null when it can. */
function skipReason(
  definition: InstallationProvider,
  localId: string,
  local: ProviderOverrides,
  contested: boolean,
): InstallationProviderSkipReason | null {
  // Several definitions claim this local entry, and nothing says whose it is. None of them
  // is applied and the entry keeps its current policy. Skipping them is enough: every other
  // definition names a different local entry and is checked on its own. Saving refuses this
  // state (validateProviderCatalog), so it takes a damaged journal or an enrollment race.
  if (contested) return "shared_binding";
  const provider = localProvider(local, localId);
  // No usable local entry. Nothing is written, so no runtime binding is manufactured.
  if (!provider || provider.removed) return "not_set_up";
  // The local entry runs another provider type, so this policy is not for it.
  if (resolveProviderType(localId, local) !== definition.providerType) return "type_changed";
  // The local entry belongs to another installation account, so this account's policy is
  // never written to it. Each definition is checked against its own local entry, which is
  // why one mismatch cannot cause a wrong write anywhere else.
  if (provider.installationAccountId !== definition.accountId) return "account_changed";
  return null;
}

/**
 * Switches off the entries nothing wants on: no definition claims them, or every definition
 * that claims one without matching it is off, removed or excluded here. An off switch that
 * cannot be matched must not leave its local entry running. Only `enabled` is touched.
 */
function switchOffUnwanted(
  projected: ProviderOverrides,
  claims: ReadonlyMap<string, number>,
  unmatched: ReadonlySet<string>,
  wantedOn: ReadonlySet<string>,
) {
  for (const [id, provider] of Object.entries(projected))
    if (!claims.has(id) || (unmatched.has(id) && !wantedOn.has(id))) provider.enabled = false;
}

/**
 * Applies each shared definition to the local entry it names, one definition at a time. A
 * definition that cannot be applied here is skipped and listed, and never stops the others:
 * one plugin provider without a local entry once held back a whole catalog, and with it every
 * launch. No policy is ever written to a local entry its definition does not match: a skipped
 * entry keeps what it had, and is switched off when every definition that claims it is off,
 * removed or excluded here, as an entry nothing claims already is. The launch check
 * (assertInstallationProviderLaunch) still refuses the affected provider.
 */
export function planInstallationProviders(
  definitions: readonly InstallationProvider[],
  serverId: string,
  local: ProviderOverrides,
  excludedIds: readonly string[] = [],
): InstallationProviderPlan {
  const projected = structuredClone(local);
  const skipped: InstallationProviderSkip[] = [];
  // Local entries a skipped definition names, and those that one of them still wants on.
  const unmatched = new Set<string>();
  const wantedOn = new Set<string>();
  // Counted before any definition is applied, so list order never picks a winner.
  const claims = countClaims(definitions, serverId);
  for (const definition of definitions) {
    const localId = definition.bindings[serverId];
    if (!localId) continue;
    const disabled = definition.removed || excludedIds.includes(definition.id);
    const reason = skipReason(definition, localId, local, claims.get(localId)! > 1);
    // Off, removed or excluded here with no usable local entry: there is nothing to apply and
    // nothing to report. A removed local entry is still marked off.
    if (disabled && reason === "not_set_up") {
      if (localProvider(local, localId)) projected[localId]!.enabled = false;
      continue;
    }
    if (reason) {
      const wanted = !disabled && definition.policy.enabled !== false;
      const absentPlugin = reason === "not_set_up" && isPluginRuntime(definition, localId);
      skipped.push({ id: definition.id, localId, reason, reported: wanted && !absentPlugin });
      unmatched.add(localId);
      if (wanted) wantedOn.add(localId);
      continue;
    }
    const next = projected[localId]!;
    for (const key of policyKeys) delete next[key];
    Object.assign(next, structuredClone(definition.policy));
    if (disabled) next.enabled = false;
  }
  switchOffUnwanted(projected, claims, unmatched, wantedOn);
  return { providers: projected, skipped };
}

/** Returns a full local replacement, not a merge patch. Omitted portable fields are removed. */
export function projectInstallationProviders(
  definitions: readonly InstallationProvider[],
  serverId: string,
  local: ProviderOverrides,
  excludedIds: readonly string[] = [],
): ProviderOverrides {
  return planInstallationProviders(definitions, serverId, local, excludedIds).providers;
}

/**
 * For a caller that vouches for the named local entries itself (an edit to one, a new account
 * binding): a definition that cannot be applied refuses the whole call instead of being skipped.
 */
export function requireInstallationProviders(
  definitions: readonly InstallationProvider[],
  serverId: string,
  local: ProviderOverrides,
  excludedIds: readonly string[] = [],
): ProviderOverrides {
  const plan = planInstallationProviders(definitions, serverId, local, excludedIds);
  const refused = plan.skipped[0];
  if (refused) throw new Error(SKIP_REFUSALS[refused.reason]);
  return plan.providers;
}

/** Persist portable replacements without replacing independent local runtime extensions. */
export function persistInstallationProviders(
  base: ProviderOverrides | undefined,
  projected: ProviderOverrides,
): ProviderOverrides {
  const result = structuredClone(base ?? {});
  for (const [id, provider] of Object.entries(projected)) {
    const retained = Object.hasOwn(result, id) ? result[id] : structuredClone(provider);
    for (const key of policyKeys) delete retained[key];
    for (const key of policyKeys)
      if (provider[key] !== undefined)
        Object.assign(retained, { [key]: structuredClone(provider[key]) });
    Object.defineProperty(result, id, {
      value: retained,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return result;
}

export function installationProvidersSettled(
  definitions: readonly InstallationProvider[],
  serverId: string,
  providers: ProviderOverrides,
  excludedIds: readonly string[] = [],
) {
  const expected = projectInstallationProviders(definitions, serverId, providers, excludedIds);
  return isDeepStrictEqual(
    readInstallationProviders(serverId, providers),
    readInstallationProviders(serverId, expected),
  );
}

/**
 * Model gateways and generic plugin accounts live strictly on the Home Host; legacy Dev
 * containers are never provisioned, bound, or projected for them.
 */
export function isHostOnlyProviderDefinition(definition: InstallationProvider): boolean {
  const provider = definition.accountSetup?.provider;
  return provider === "gateway" || provider === "generic";
}

/**
 * A projected policy is not a complete account connection when the Host has no binding. A legacy
 * container needs only the accounts that were set up in it.
 */
export function installationAccountBindingsComplete(
  definitions: readonly InstallationProvider[],
  serverId: string,
  excludedIds: readonly string[] = [],
  environmentKind?: ExecutionEnvironmentKind,
): boolean {
  return definitions.every((definition) => {
    const inactive = definition.removed || definition.policy.enabled === false;
    if (inactive || excludedIds.includes(definition.id)) return true;
    // Model gateways and generic plugin accounts live strictly on the Home Host.
    if (environmentKind === "container" && isHostOnlyProviderDefinition(definition)) return true;
    // An environment's built-in provider entry (local id equal to its type, no account)
    // belongs to that environment by identity; another environment can never be missing it.
    // A named account, even one defined in a single environment, still needs every binding.
    if (
      definition.accountId === undefined &&
      definition.accountSetup === undefined &&
      definition.id.startsWith("environment/") &&
      Object.values(definition.bindings).every((localId) => localId === definition.providerType)
    )
      return true;
    const account =
      definition.accountId !== undefined ||
      definition.accountSetup !== undefined ||
      definition.providerType === "codex" ||
      definition.providerType === "claude";
    if (!account || Object.hasOwn(definition.bindings, serverId)) return true;
    // New accounts start on the Host alone, so an account never bound to a legacy container is
    // not missing there. A sign-in through the installation binds it to every environment, and a
    // bound account still has to be prepared before the container counts as synchronized.
    return environmentKind === "container";
  });
}

export function validateProviderAccountSetup(definition: InstallationProvider): void {
  const setup = definition.accountSetup;
  if (!setup) return;
  const providerId =
    setup.provider === "generic"
      ? `${setup.baseProviderId}-account-${setup.creationId}`
      : `${setup.provider}-account-${setup.creationId}`;
  let providerType: string = setup.provider;
  if (setup.provider === "generic") providerType = setup.baseProviderId;
  else if (setup.provider === "gateway") providerType = "claude";
  if (
    (setup.provider === "generic" && !isValidGenericAccountBase(setup.baseProviderId)) ||
    definition.providerType !== providerType ||
    (setup.signIn !== undefined && setup.provider !== "claude") ||
    Object.values(definition.bindings).some((id) => id !== providerId)
  )
    throw new Error(
      "Managed account setup must retain its provider type and deterministic binding IDs",
    );
  if (
    setup.provider === "gateway" &&
    (definition.accountId ||
      normalizeGatewayAddress(setup.address) !== setup.address ||
      !gatewayAddressAllowed(setup.address, setup.plainHttp === true))
  )
    throw new Error("A shared gateway needs its canonical address and matching transport consent");
}

/**
 * A saved gateway keeps its address, HTTP consent and creation. Moving it would need the old
 * key withdrawn from every environment before the existing binding is rebound, and that path
 * is not connected yet, so the owner removes the gateway and adds it again instead.
 */
// KNOWN-LIMITATION(gateway-address-immutable): a saved gateway's address and HTTP permission cannot be edited; accepted because withdrawing the old key everywhere and rebinding exists only in the authority and its tests, not on a production path; to close: call invalidateGatewayAddress on a committed address edit and gate the binding on gatewayAddressWithdrawalComplete, then lift this refusal.
export function changesSavedGatewayAddress(
  previous: readonly InstallationProvider[] = [],
  next: readonly InstallationProvider[] = [],
): boolean {
  return next.some((definition) => {
    const saved = previous.find((entry) => entry.id === definition.id)?.accountSetup;
    if (saved?.provider !== "gateway") return false;
    const setup = definition.accountSetup;
    return (
      setup?.provider !== "gateway" ||
      setup.creationId !== saved.creationId ||
      setup.address !== saved.address ||
      (setup.plainHttp === true) !== (saved.plainHttp === true)
    );
  });
}

/**
 * COMPAT(gatewayAccounts): added 2026-12-09. An owner client without the gateway capability never
 * sees gateway definitions, so its catalog save would delete them. Put each saved gateway back
 * after the nearest earlier entry the client kept. Returns null when the client's catalog names a
 * gateway itself, which it can only do by crafting the entry.
 */
export function withHiddenGatewayDefinitions(
  previous: readonly InstallationProvider[] = [],
  next: readonly InstallationProvider[],
): InstallationProvider[] | null {
  const hidden = new Set(
    previous.filter((entry) => entry.accountSetup?.provider === "gateway").map((entry) => entry.id),
  );
  if (next.some((entry) => hidden.has(entry.id) || entry.accountSetup?.provider === "gateway"))
    return null;
  const result = [...next];
  previous.forEach((entry, index) => {
    if (!hidden.has(entry.id)) return;
    let at = 0;
    for (let earlier = index - 1; earlier >= 0; earlier -= 1) {
      const found = result.findIndex((kept) => kept.id === previous[earlier].id);
      if (found >= 0) {
        at = found + 1;
        break;
      }
    }
    result.splice(at, 0, structuredClone(entry));
  });
  return result;
}

function unboundGateway(definition: InstallationProvider, serverId: string): boolean {
  return (
    definition.accountSetup?.provider === "gateway" &&
    !definition.removed &&
    !Object.hasOwn(definition.bindings, serverId)
  );
}

/** Whether a saved gateway still has no binding for this environment. */
export function gatewayBindingsMissing(
  definitions: readonly InstallationProvider[],
  serverId: string,
): boolean {
  return definitions.some((definition) => unboundGateway(definition, serverId));
}

/** Bind every saved gateway to these environments where it is not bound yet. */
export function withGatewayBindings(
  definitions: readonly InstallationProvider[],
  serverIds: readonly string[],
): InstallationProvider[] {
  return definitions.map((definition) => {
    const missing = serverIds.filter((serverId) => unboundGateway(definition, serverId));
    if (!missing.length || definition.accountSetup?.provider !== "gateway") return definition;
    const localId = `gateway-account-${definition.accountSetup.creationId}`;
    const bindings = { ...definition.bindings };
    for (const serverId of missing) bindings[serverId] = localId;
    return { ...definition, bindings };
  });
}

/** Add only plugin-owned runtime bindings. Never import subsequent daemon policy drift. */
interface PluginProviderEnrollment {
  settings: InstallationSettings;
  serverId: string;
  plugins: readonly PluginListItem[];
  providers: ProviderOverrides;
  /** Told the definition id of each registration left out because its id is already taken. */
  onConflict?: (id: string) => void;
}

function approvedPluginRegistration(plugin: PluginListItem, input: PluginProviderEnrollment) {
  const approved = input.settings.plugins?.find((entry) => entry.id === plugin.id);
  const excluded = input.settings.resourceExclusions[input.serverId]?.pluginIds ?? [];
  if (!plugin.enabled || plugin.status !== "running" || excluded.includes(plugin.id)) return false;
  // Built-ins run independently of the external plugin switch. Reject ambiguous origins.
  if (plugin.builtin) {
    return (
      !approved &&
      plugin.path === "" &&
      !plugin.installation &&
      !plugin.source &&
      !plugin.resolvedSource &&
      !plugin.npm
    );
  }
  if (!input.settings.pluginsEnabled || !approved?.enabled) return false;
  return approved.source.kind === "directory"
    ? plugin.installation?.identity.kind === "directory"
    : isDeepStrictEqual(approved.source, plugin.resolvedSource);
}

/** "conflict" when a local account or another runtime already holds the registration's id. */
function pluginProviderBinding(
  id: string,
  plugin: PluginListItem,
  providers: ProviderOverrides,
): boolean | "conflict" {
  const local = localProvider(providers, id);
  if (!local) return plugin.builtin === true;
  if (local.removed) return false;
  if (local.extends || local.installationAccountId || resolveProviderType(id, providers) !== id)
    return "conflict";
  return true;
}

export function enrollInstallationPluginProviders(
  input: PluginProviderEnrollment,
): InstallationProvider[] {
  const definitions = structuredClone(input.settings.providerDefinitions ?? []);
  for (const plugin of input.plugins) {
    if (!approvedPluginRegistration(plugin, input)) continue;
    for (const registration of plugin.providers ?? []) {
      const id = `plugin/${encodeURIComponent(plugin.id)}/${encodeURIComponent(registration.id)}`;
      const binding = pluginProviderBinding(registration.id, plugin, input.providers);
      // A local account or another runtime already uses this id here. The registration is
      // left out and named. It once failed the whole environment, which then received no
      // shared settings at all. Leaving it out adds no binding, so it allows nothing new.
      if (binding === "conflict") input.onConflict?.(id);
      if (binding !== true) continue;
      const bound = definitions.find((entry) => entry.bindings[input.serverId] === registration.id);
      if (bound) continue;
      const existing = definitions.find((entry) => entry.id === id);
      if (existing) {
        // The shared catalog holds another kind of provider under this identity.
        if (
          existing.accountId ||
          existing.accountSetup ||
          existing.providerType !== registration.id
        ) {
          input.onConflict?.(id);
          continue;
        }
        existing.bindings[input.serverId] = registration.id;
      } else {
        definitions.push({
          id,
          providerType: registration.id,
          bindings: { [input.serverId]: registration.id },
          // No `enabled`: the provider follows Host detection until the owner chooses.
          policy: { label: registration.label || registration.id },
        });
      }
    }
  }
  return definitions;
}
