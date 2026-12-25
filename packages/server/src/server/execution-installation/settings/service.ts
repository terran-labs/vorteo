import {
  settingsWithAccountOrderPlaces,
  snapshotWithAccountOrderPlaces,
} from "./account-order-places.js";
import { applyLatchedPaidUsage } from "./paid-usage-file.js";
import { assertTimeZoneUpdate, pickTimeZone } from "./time-zone.js";
import {
  changesSavedGatewayAddress,
  enrollInstallationPluginProviders,
  gatewayBindingsMissing,
  installationAccountBindingsComplete,
  installationProvidersSettled,
  isHostOnlyProviderDefinition,
  mergeInstallationProviders,
  type InstallationProviderSkip,
  readInstallationProviders,
  validateProviderAccountSetup,
  withGatewayBindings,
  withHiddenGatewayDefinitions,
} from "./providers.js";
import type { InstallationProvider } from "@getpaseo/protocol/installation-provider";
import { mergeInstallationSkills } from "./skill-catalog.js";
import type { InstallationSkill } from "@getpaseo/protocol/skill-library";
import {
  readInstallationPlugins,
  mergeInstallationPlugins,
  installationPluginsSettled,
} from "./plugins.js";
import type { InstallationPlugin } from "@getpaseo/protocol/plugin-installation";
import type { PluginListItem } from "@getpaseo/protocol/messages";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type {
  AgentSkillSelection,
  AgentSkillsSaveResult,
  MutableDaemonConfig,
  MutableDaemonConfigPatch,
} from "@getpaseo/protocol/messages";
import type { ExecutionEnvironmentKind } from "@getpaseo/protocol/execution-installation";
import {
  isDefaultConnection,
  isProjectPolicyKey,
  InstallationSettingsFieldSchema,
  InstallationSettingsSchema,
  InstallationSettingsSnapshotSchema,
  InstallationSettingsUpdateSchema,
  type InstallationSettings,
  type InstallationSettingsField,
  type InstallationSettingsSnapshot,
  type InstallationSettingsUpdate,
} from "@getpaseo/protocol/installation-settings";
import {
  planInstallationSettings,
  readInstallationSettings,
  type projectInstallationSettings,
} from "./projection.js";

export interface SettingsEnvironment {
  serverId: string;
  kind: ExecutionEnvironmentKind;
  /** Trusted installation metadata, not a value read from a guest daemon. */
  installationInstructions?: string;
  read(): Promise<MutableDaemonConfig>;
  /**
   * Resolves with the ids of the definitions that could not be prepared here, or nothing when
   * all were. Rejects only when the environment could prepare none, such as when it is offline.
   */
  prepareProviderAccounts(
    definitions: readonly InstallationProvider[],
  ): Promise<readonly string[] | void>;
  readPlugins(options?: { includeBuiltinProviders?: boolean }): Promise<PluginListItem[]>;
  /**
   * Whether the daemon can hold a gateway account and receive its key. Optional: an environment
   * without it is never bound to a gateway by the coordinator.
   */
  supportsGatewayAccounts?(): Promise<boolean>;
  readSkillCatalog(): Promise<InstallationSkill[]>;
  skillCatalogSettled(definitions: readonly InstallationSkill[]): Promise<boolean>;
  projectSkillCatalog(definitions: readonly InstallationSkill[]): Promise<void>;
  projectPlugins(
    definitions: readonly InstallationPlugin[],
    excludedIds: readonly string[],
  ): Promise<void>;
  previewSkills(selection: AgentSkillSelection): Promise<AgentSkillsSaveResult>;
  /**
   * Local provider ids that can run a system thread now, best first; those whose readiness is
   * not settled yet, still loading or ready with a usage reading that failed; and ready ones
   * whose settled reading neither confirms nor refuses a sign in. `automatic` is true when the
   * daemon treats an unchosen primary connection as Automatic.
   */
  readProviderReadiness(): Promise<ProviderReadiness>;
  patch(
    patch: MutableDaemonConfigPatch,
    confirmedSkillRemovals?: readonly string[],
  ): Promise<MutableDaemonConfig>;
}

export interface ProviderReadiness {
  usable: string[];
  pending: string[];
  unconfirmed: string[];
  automatic: boolean;
}

interface SettingsProjectionVerification {
  environment: SettingsEnvironment;
  expected: InstallationSettings;
  patch: ReturnType<typeof projectInstallationSettings>;
  skills: InstallationSettings["skills"];
  plugins: InstallationSettings["plugins"];
  skillLibrary: InstallationSettings["skillLibrary"];
  excludedPluginIds: readonly string[];
  /**
   * What a verified pass records. A provider definition that could not be applied here leaves
   * the rest applied, but the environment is never reported as synchronized.
   */
  applied: "account_binding_unavailable" | null;
}

const UNPREPARED_REASON = "the account could not be prepared in this environment";

const UNAPPLIED_REASONS: Record<InstallationProviderSkip["reason"], string> = {
  not_set_up: "no local connection in this environment",
  type_changed: "the local connection is another provider type",
  account_changed: "the local connection belongs to another account",
  shared_binding: "another definition claims the same local connection",
};

export const SettingsBackupSchema = z.strictObject({
  reason: z.enum([
    "initial-migration",
    "browser-policy-migration",
    "plugin-catalog-migration",
    "skill-catalog-migration",
    "provider-catalog-migration",
    "plugin-provider-enrollment",
    "account-order-places",
    "gateway-account-binding",
    "primary-connection-adoption",
    "owner-update",
    "environment-projection",
  ]),
  previous: InstallationSettingsSnapshotSchema,
  observations: z.record(z.string().min(1), InstallationSettingsSchema),
});
export type SettingsBackup = z.infer<typeof SettingsBackupSchema>;

/**
 * The definitions as a daemon is sent them, without the policy keys it does not read yet.
 * Compared with the stored ones instead, an older daemon beside a floor or an Automatic choice
 * never matched and was patched again on every pass.
 */
function definitionsAsSent(
  patch: { installationProviderPolicy?: { definitions: InstallationProvider[] } },
  stored: InstallationProvider[],
  kind: ExecutionEnvironmentKind | undefined,
): InstallationProvider[] {
  if (patch.installationProviderPolicy) return patch.installationProviderPolicy.definitions;
  return kind === "container"
    ? stored.filter((definition) => !isHostOnlyProviderDefinition(definition))
    : stored;
}

export interface SettingsJournal {
  validateSkillCatalog(definitions: readonly InstallationSkill[]): void;
  read(): InstallationSettingsSnapshot | null;
  /** True when this journal loaded without readable gateway definitions; see gateway-definitions-file.ts. */
  gatewaysUnavailable?(): boolean;
  /** True while an unreadable paid-usage.json latches Wait; see paid-usage-file.ts. */
  paidUsageLatched?(): boolean;
  write(snapshot: InstallationSettingsSnapshot): void;
  backup(backup: SettingsBackup): void;
}

export class InstallationSettingsConflict extends Error {
  constructor(
    readonly revision: number,
    readonly fields: InstallationSettingsField[] = [],
  ) {
    super("Reload shared settings and explicitly resolve every initial policy difference.");
    this.name = "InstallationSettingsConflict";
  }
}

const INVALID_UPDATE_MESSAGES: Partial<Record<string, string>> = {
  "project-policy":
    "A project must stay available in at least one environment, keyed by its absolute root path.",
  "primary-connection-unavailable": "That connection is no longer available.",
  "time-zone": "Choose a time zone from the list.",
  "gateway-address":
    "A saved model gateway's address can't be changed. Remove the gateway and add it again with the new address.",
};

export class InstallationSettingsInvalidUpdate extends Error {
  constructor(
    readonly reason:
      | "environment"
      | "provider"
      | "provider-binding"
      | "plugin"
      | "skill"
      | "terminal-profile"
      | "metadata-provider"
      | "installation-instructions"
      | "project-policy"
      | "primary-connection"
      | "primary-connection-unavailable"
      | "gateway-address"
      | "time-zone",
  ) {
    super(
      INVALID_UPDATE_MESSAGES[reason] ??
        "Shared settings reference an unknown environment or resource.",
    );
    this.name = "InstallationSettingsInvalidUpdate";
  }
}

export class InstallationSettingsNotInitialized extends Error {
  constructor() {
    super("Read every installation environment before editing shared settings.");
    this.name = "InstallationSettingsNotInitialized";
  }
}

/** The poll runs every 5 seconds, so the first retry waits for the second tick after a failure. */
const ACCOUNT_RETRY_BASE_MS = 10_000;
const ACCOUNT_RETRY_MAX_MS = 5 * 60_000;
const SKILL_CATALOG_SETTLEMENT_TTL_MS = 60_000;

/** Capped exponential delay: 10 s, 20 s, 40 s, 80 s, 160 s, then 5 minutes. */
function accountRetryDelay(failures: number): number {
  return Math.min(ACCOUNT_RETRY_BASE_MS * 2 ** (failures - 1), ACCOUNT_RETRY_MAX_MS);
}

function retireDevSource(
  state: InstallationSettingsSnapshot,
  hostId: string,
  retiringDevId: string,
) {
  delete state.sources[retiringDevId];
  const settings = state.settings;
  if (settings) {
    delete settings.resourceExclusions[retiringDevId];
    for (const definition of settings.providerDefinitions ?? []) {
      if (!Object.hasOwn(definition.bindings, retiringDevId)) continue;
      delete definition.bindings[retiringDevId];
      if (Object.hasOwn(definition.bindings, hostId)) continue;
      // Losing a binding must never enroll a Dev-only account on the Host.
      const excluded = (settings.resourceExclusions[hostId] ??= {
        terminalProfileIds: [],
        metadataProviderIds: [],
      });
      excluded.providerIds = [...new Set([...(excluded.providerIds ?? []), definition.id])];
      if (settings.primaryConnection?.providerId === definition.id)
        settings.primaryConnection = null;
    }
    state.sources[hostId].pendingRevision = ++state.revision;
  } else if (state.conflicts) {
    delete state.conflicts.candidates[retiringDevId];
  }
}

/** A single installation authority. Environment observations never become edits after migration. */
export class InstallationSettingsService {
  private state: InstallationSettingsSnapshot;
  private queue: Promise<void> = Promise.resolve();
  private projectionRevision: number | null = null;
  private readonly installationInstructions: string[] = [];
  private skillRemovalConfirmations: Record<string, readonly string[]> = {};
  /**
   * Failed account preparation per environment. Only background polls wait for retryAt.
   * `unprepared` lists the accounts still wanted on that failed while the others were
   * prepared; without it the environment could prepare none.
   */
  private readonly accountRetries = new Map<
    string,
    { failures: number; retryAt: number; revision: number; unprepared?: readonly string[] }
  >();
  /** Plugin providers already named in the log as not shared, per environment. */
  private readonly loggedPluginConflicts = new Set<string>();
  /** Plugin providers the current pass left out of each environment because their id is taken. */
  private readonly pluginConflicts = new Map<string, ReadonlySet<string>>();
  private readonly skillCatalogSettlements = new Map<
    string,
    { environment: SettingsEnvironment; key: string; checkedAt: number }
  >();
  /** The revision each unapplied definition was last logged at, per environment and reason. */
  private readonly loggedSkips = new Map<string, number>();
  /**
   * The last projection backup written per environment. A patch that an environment keeps
   * refusing, such as an older daemon beside a newer coordinator, is retried every pass; the
   * same revision and observation are backed up once, not every five seconds.
   */
  private readonly projectionBackups = new Map<
    string,
    { revision: number; observed: InstallationSettings }
  >();

  constructor(
    private readonly journal: SettingsJournal,
    private readonly environments: readonly SettingsEnvironment[],
    private readonly now: () => number = Date.now,
    retiringDevId?: string,
    private readonly warn?: (message: string) => void,
  ) {
    const ids = environments.map((environment) => environment.serverId);
    if (!ids.length || new Set(ids).size !== ids.length || ids.some((id) => !id))
      throw new InstallationSettingsInvalidUpdate("environment");
    for (const environment of environments) {
      if (environment.installationInstructions)
        this.installationInstructions.push(environment.installationInstructions);
    }
    const stored = journal.read();
    this.state =
      stored === null ? this.emptySnapshot() : InstallationSettingsSnapshotSchema.parse(stored);
    // Only an irreversible lifecycle transition with the exact former pair can
    // retire a settings source. Unknown IDs still fail closed below.
    const host = environments[0];
    const projecting =
      stored &&
      retiringDevId &&
      environments.length === 1 &&
      host.kind === "host" &&
      host.serverId !== retiringDevId &&
      isDeepStrictEqual(Object.keys(stored.sources).sort(), [host.serverId, retiringDevId].sort());
    if (projecting) retireDevSource(this.state, host.serverId, retiringDevId);
    if (!isDeepStrictEqual(Object.keys(this.state.sources).sort(), ids.toSorted()))
      throw new InstallationSettingsInvalidUpdate("environment");
    if (
      this.state.conflicts !== undefined &&
      !isDeepStrictEqual(Object.keys(this.state.conflicts.candidates).sort(), ids.toSorted())
    )
      throw new InstallationSettingsInvalidUpdate("environment");
    if (this.state.settings !== null) this.validateResources(this.state.settings);
    if (projecting) {
      journal.backup({ reason: "environment-projection", previous: stored, observations: {} });
      journal.write(this.snapshot());
    }
  }

  snapshot(): InstallationSettingsSnapshot {
    return structuredClone(this.state);
  }

  /**
   * True when this coordinator started without readable gateway definitions, until it
   * restarts. Their absence from the snapshot then means "unknown", not "removed", so gateway
   * key checks and withdrawals wait.
   */
  gatewayDefinitionsUnavailable(): boolean {
    return this.journal.gatewaysUnavailable?.() ?? false;
  }

  previewSkills(
    selection: AgentSkillSelection,
  ): Promise<Record<string, AgentSkillsSaveResult | null>> {
    return this.enqueue(async () => {
      const plans: Record<string, AgentSkillsSaveResult | null> = {};
      for (const environment of this.environments) {
        try {
          plans[environment.serverId] = await environment.previewSkills(selection);
        } catch {
          plans[environment.serverId] = null;
        }
      }
      return plans;
    });
  }

  /**
   * `gatewayAccountsHidden` marks an owner client that never saw gateway definitions; its catalog
   * keeps them rather than deleting them.
   */
  async update(
    input: InstallationSettingsUpdate,
    options?: SettingsUpdateOptions,
  ): Promise<InstallationSettingsSnapshot> {
    const request = InstallationSettingsUpdateSchema.parse(input);
    if (request.confirmedSkillRemovals) {
      if (
        !request.settings.skills ||
        Object.keys(request.confirmedSkillRemovals).some((id) => !this.state.sources[id])
      )
        throw new InstallationSettingsInvalidUpdate("environment");
    }
    const previous = this.state;
    if (
      this.needsPluginCatalogMigration() ||
      this.needsSkillCatalogMigration() ||
      this.needsProviderCatalogMigration() ||
      this.needsBrowserPolicyMigration()
    )
      throw new InstallationSettingsNotInitialized();
    if (request.expectedRevision !== previous.revision)
      throw new InstallationSettingsConflict(previous.revision);
    if (previous.settings === null && previous.conflicts === undefined)
      throw new InstallationSettingsNotInitialized();
    let base: InstallationSettings;
    if (previous.conflicts !== undefined) {
      const unresolved = previous.conflicts.fields.filter(
        (field) => request.settings[field] === undefined,
      );
      if (unresolved.length) throw new InstallationSettingsConflict(previous.revision, unresolved);
      base = previous.conflicts.candidates[this.environments[0].serverId];
    } else {
      base = previous.settings;
    }
    const patch = ownerPatch(base, request.settings, options);
    const requested = InstallationSettingsSchema.parse({ ...base, ...patch });
    pruneUnspecified(requested, patch);
    // An older client's unstamped copy of the stored order is the same order.
    const settings = settingsWithAccountOrderPlaces(requested);
    if (request.settings.primaryConnection) assertPrimaryConnectionChoice(settings);
    assertTimeZoneUpdate(
      request.settings.timeZone,
      () => new InstallationSettingsInvalidUpdate("time-zone"),
    );
    this.validateResources(settings);
    if (changesSavedGatewayAddress(base.providerDefinitions, settings.providerDefinitions))
      throw new InstallationSettingsInvalidUpdate("gateway-address");
    if (previous.settings !== null && isDeepStrictEqual(settings, previous.settings)) {
      this.skillRemovalConfirmations = request.confirmedSkillRemovals ?? {};
      return this.snapshot();
    }
    const revision = previous.revision + 1;
    const next: InstallationSettingsSnapshot = {
      version: 1,
      revision,
      settings,
      sources: structuredClone(previous.sources),
    };
    for (const status of Object.values(next.sources)) {
      status.pendingRevision = revision;
      status.error = null;
    }
    this.journal.backup({ reason: "owner-update", previous: this.snapshot(), observations: {} });
    this.commit(next);
    this.skillRemovalConfirmations = request.confirmedSkillRemovals ?? {};
    // Reconciliation is explicit so the route can acknowledge durable ownership before RPC work.
    return this.snapshot();
  }

  /**
   * Background polls back off failed account preparation and reuse recent skill settlement.
   * Explicit calls, such as after a sign-in, always inspect again.
   */
  reconcile(options: { background?: boolean } = {}): Promise<InstallationSettingsSnapshot> {
    return this.enqueue(async () => {
      if (!options.background) this.skillCatalogSettlements.clear();
      this.projectionRevision = null;
      if (this.state.settings === null && this.state.conflicts === undefined) await this.migrate();
      if (this.needsPluginCatalogMigration()) await this.migratePluginCatalog();
      if (this.needsPluginCatalogMigration()) return this.snapshot();
      if (this.needsSkillCatalogMigration()) await this.migrateSkillCatalog();
      if (this.needsSkillCatalogMigration()) return this.snapshot();
      if (this.needsProviderCatalogMigration()) await this.migrateProviderCatalog();
      if (this.needsProviderCatalogMigration()) return this.snapshot();
      if (this.needsBrowserPolicyMigration()) await this.migrateBrowserPolicy();
      if (this.needsBrowserPolicyMigration()) return this.snapshot();
      if (this.state.settings?.primaryConnection === undefined && this.state.settings !== null)
        await this.adoptPrimaryConnection();
      if (this.state.settings !== null) {
        this.storeAccountOrderPlaces();
        const unavailable = await this.enrollPluginProviders();
        await this.bindGatewayAccounts(unavailable);
        for (const environment of this.environments)
          if (!unavailable.has(environment.serverId))
            await this.project(environment, options.background === true);
      }
      return this.snapshot();
    });
  }

  /**
   * Stores each account's place once for state saved before this release or by an older client,
   * as one revision with a backup. Afterwards every commit keeps them, so this changes nothing.
   */
  private storeAccountOrderPlaces(): void {
    const previous = this.snapshot();
    // A snapshot in conflict gets its places with the owner's resolving update.
    if (!previous.settings || snapshotWithAccountOrderPlaces(previous) === previous) return;
    const next = { ...previous, revision: previous.revision + 1, settings: previous.settings };
    for (const source of Object.values(next.sources)) source.pendingRevision = next.revision;
    this.journal.backup({ reason: "account-order-places", previous, observations: {} });
    this.commit(next);
  }

  private async enrollPluginProviders(): Promise<Set<string>> {
    const unavailable = new Set<string>();
    const previous = this.snapshot();
    this.pluginConflicts.clear();
    if (!previous.settings?.providerDefinitions) return unavailable;
    const settings = structuredClone(previous.settings);
    for (const environment of this.environments) {
      const conflicts = new Set<string>();
      this.pluginConflicts.set(environment.serverId, conflicts);
      try {
        const plugins = await environment.readPlugins({ includeBuiltinProviders: true });
        if (!plugins.some((plugin) => plugin.providers?.length)) continue;
        const local = await environment.read();
        settings.providerDefinitions = enrollInstallationPluginProviders({
          settings,
          serverId: environment.serverId,
          plugins,
          providers: local.providers,
          onConflict: (id) => {
            conflicts.add(id);
            this.logPluginConflict(environment.serverId, id);
          },
        });
      } catch {
        // Projection will be skipped. Its one-use approval must not survive a reconnect.
        delete this.skillRemovalConfirmations[environment.serverId];
        unavailable.add(environment.serverId);
      }
    }
    if (previous.revision !== this.state.revision) return unavailable;
    if (!isDeepStrictEqual(settings.providerDefinitions, previous.settings.providerDefinitions)) {
      this.validateResources(settings);
      const next = { ...previous, revision: previous.revision + 1, settings };
      for (const source of Object.values(next.sources)) source.pendingRevision = next.revision;
      this.journal.backup({ reason: "plugin-provider-enrollment", previous, observations: {} });
      this.commit(next);
    }
    for (const serverId of unavailable) this.recordStatus(serverId, "read_failed");
    return unavailable;
  }

  /**
   * A gateway saved while the Host was offline or not yet updated has no binding there.
   * Once the Host daemon reports gateway support, add the binding the app would have
   * saved, so the owner does not have to save the gateway again. Gateways stay strictly
   * on the Home Host and are never bound to legacy Dev containers.
   */
  private async bindGatewayAccounts(unavailable: ReadonlySet<string>): Promise<void> {
    const previous = this.snapshot();
    if (!previous.settings?.providerDefinitions) return;
    const definitions = previous.settings.providerDefinitions;
    const ready: string[] = [];
    for (const environment of this.environments) {
      if (
        environment.kind !== "host" ||
        unavailable.has(environment.serverId) ||
        !environment.supportsGatewayAccounts
      )
        continue;
      if (!gatewayBindingsMissing(definitions, environment.serverId)) continue;
      if (await environment.supportsGatewayAccounts().catch(() => false))
        ready.push(environment.serverId);
    }
    if (!ready.length || previous.revision !== this.state.revision) return;
    const settings = structuredClone(previous.settings);
    let bound = false;
    for (const serverId of ready) {
      // One environment whose binding is refused (another definition already binds the same
      // local account, say) stays unbound and reports it; the others bind and every
      // environment still receives its settings this pass.
      const candidate = {
        ...settings,
        providerDefinitions: withGatewayBindings(settings.providerDefinitions ?? [], [serverId]),
      };
      try {
        this.validateResources(candidate);
      } catch {
        // KNOWN-LIMITATION(gateway-binding-refusal-visibility): this status is cleared from view by the same pass's projection and written again every pass, and the reason is not shown; accepted because the environment stays unbound and safe and its sync status still says the account binding is unavailable; to close: keep a per-environment binding refusal with its reason until the definitions change, and show it in Settings.
        this.recordStatus(serverId, "account_binding_unavailable");
        continue;
      }
      settings.providerDefinitions = candidate.providerDefinitions;
      bound = true;
    }
    if (!bound) return;
    const next = { ...previous, revision: previous.revision + 1, settings };
    for (const source of Object.values(next.sources)) source.pendingRevision = next.revision;
    this.journal.backup({ reason: "gateway-account-binding", previous, observations: {} });
    this.commit(next);
  }

  /**
   * Upgrades an installation that has never chosen a primary connection, once. When every
   * environment supports Automatic, it is recorded as null, which means Automatic, and nothing is
   * chosen for the owner. Otherwise the only usable connection becomes primary; with several the
   * owner chooses, so it is set to null. With none it stays unchosen and a later pass, or the setup guide, decides. A failed read retries, and
   * so does a pass where any eligible connection is still loading or its usage reading failed:
   * right after the upgrade restart, that connection may be usable too, and adopting the only
   * one ready so far would choose for the owner. An eligible connection whose settled reading
   * cannot confirm a sign in, such as a setup-token connection, may be usable as well, so the
   * owner chooses.
   */
  private async adoptPrimaryConnection(): Promise<void> {
    const previous = this.snapshot();
    if (!previous.settings?.providerDefinitions) return;
    const readings: ProviderReadiness[] = [];
    for (const environment of this.environments) {
      try {
        readings.push(await environment.readProviderReadiness());
      } catch {
        return;
      }
    }
    if (readings.every((readiness) => readiness.automatic)) {
      if (previous.revision === this.state.revision) this.commitAdoption(previous, null);
      return;
    }
    const usable = new Set<string>();
    let unconfirmed = false;
    for (const [index, environment] of this.environments.entries()) {
      const readiness = readings[index]!;
      const excluded = previous.settings.resourceExclusions[environment.serverId]?.providerIds;
      const eligible = (localId: string) =>
        previous.settings!.providerDefinitions!.find(
          (entry) =>
            !entry.removed &&
            entry.policy.enabled !== false &&
            entry.bindings[environment.serverId] === localId &&
            !excluded?.includes(entry.id),
        );
      if (readiness.pending.some((localId) => eligible(localId))) return;
      if (readiness.unconfirmed.some((localId) => eligible(localId))) unconfirmed = true;
      for (const localId of readiness.usable) {
        const definition = eligible(localId);
        if (definition) usable.add(adoptionIdentity(definition, previous.settings));
      }
    }
    if ((usable.size === 0 && !unconfirmed) || previous.revision !== this.state.revision) return;
    const [only] = usable;
    this.commitAdoption(previous, usable.size === 1 && !unconfirmed ? { providerId: only! } : null);
  }

  private commitAdoption(
    previous: InstallationSettingsSnapshot,
    primaryConnection: InstallationSettings["primaryConnection"],
  ): void {
    if (!previous.settings) return;
    const settings: InstallationSettings = {
      ...structuredClone(previous.settings),
      primaryConnection,
    };
    this.validateResources(settings);
    const next = { ...previous, revision: previous.revision + 1, settings };
    for (const source of Object.values(next.sources)) source.pendingRevision = next.revision;
    this.journal.backup({ reason: "primary-connection-adoption", previous, observations: {} });
    this.commit(next);
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private emptySnapshot(): InstallationSettingsSnapshot {
    const sources: InstallationSettingsSnapshot["sources"] = {};
    for (const { serverId } of this.environments) {
      sources[serverId] = { appliedRevision: null, pendingRevision: null, error: null };
    }
    return { version: 1, revision: 0, settings: null, sources };
  }

  private commit(proposed: InstallationSettingsSnapshot): void {
    // Every commit stores each account's place, whichever path or client produced it.
    let next = snapshotWithAccountOrderPlaces(proposed);
    if (this.journal.paidUsageLatched?.()) next = applyLatchedPaidUsage(next);
    if (isDeepStrictEqual(next, this.state)) return;
    this.journal.write(structuredClone(next));
    this.state = this.journal.paidUsageLatched?.() ? applyLatchedPaidUsage(next) : next;
  }

  private validateSkillCatalog(settings: InstallationSettings): string[] {
    if (settings.skillLibrary) this.journal.validateSkillCatalog(settings.skillLibrary);
    const skillIds = settings.skillLibrary?.map((skill) => skill.identity) ?? [];
    const skillNames = settings.skillLibrary?.map((skill) => skill.name) ?? [];
    if (
      new Set(skillIds).size !== skillIds.length ||
      new Set(skillNames).size !== skillNames.length
    )
      throw new InstallationSettingsInvalidUpdate("skill");
    return skillIds;
  }

  private validateProviderCatalog(settings: InstallationSettings): string[] {
    const ids: string[] = [];
    const bindings = new Set<string>();
    for (const definition of settings.providerDefinitions ?? []) {
      if (ids.includes(definition.id)) throw new InstallationSettingsInvalidUpdate("provider");
      validateProviderAccountSetup(definition);
      if (
        !definition.policy.label &&
        Object.values(definition.bindings).some((localId) => localId !== definition.providerType)
      )
        throw new InstallationSettingsInvalidUpdate("provider");
      ids.push(definition.id);
      for (const [serverId, providerId] of Object.entries(definition.bindings)) {
        const key = JSON.stringify([serverId, providerId]);
        if (!Object.hasOwn(this.state.sources, serverId) || bindings.has(key))
          throw new InstallationSettingsInvalidUpdate("provider-binding");
        bindings.add(key);
      }
    }
    return ids;
  }

  /** False when the text would be refused because it embeds installation-owned instructions. */
  acceptsAppendSystemPrompt(text: string): boolean {
    return !this.installationInstructions.some((instructions) => text.includes(instructions));
  }

  private validateResources(settings: InstallationSettings): void {
    if (
      this.installationInstructions.some((instructions) =>
        settings.appendSystemPrompt.includes(instructions),
      )
    )
      throw new InstallationSettingsInvalidUpdate("installation-instructions");
    const pluginIds = settings.plugins?.map((plugin) => plugin.id) ?? [];
    if (new Set(pluginIds).size !== pluginIds.length)
      throw new InstallationSettingsInvalidUpdate("plugin");
    const skillIds = this.validateSkillCatalog(settings);
    const definitionIds = this.validateProviderCatalog(settings);
    const terminalIds = settings.terminalProfiles.map((profile) => profile.id);
    if (new Set(terminalIds).size !== terminalIds.length)
      throw new InstallationSettingsInvalidUpdate("terminal-profile");
    const providers = new Set(settings.metadataGeneration.providers.map((entry) => entry.provider));
    for (const [serverId, exclusions] of Object.entries(settings.resourceExclusions)) {
      if (!this.state.sources[serverId]) throw new InstallationSettingsInvalidUpdate("environment");
      if (exclusions.providerIds?.some((id) => !definitionIds.includes(id)))
        throw new InstallationSettingsInvalidUpdate("provider");
      if (exclusions.skillIdentities?.some((id) => !skillIds.includes(id)))
        throw new InstallationSettingsInvalidUpdate("skill");
      if (exclusions.pluginIds?.some((id) => !pluginIds.includes(id)))
        throw new InstallationSettingsInvalidUpdate("plugin");
      if (exclusions.terminalProfileIds.some((id) => !terminalIds.includes(id)))
        throw new InstallationSettingsInvalidUpdate("terminal-profile");
      if (exclusions.metadataProviderIds.some((id) => !providers.has(id)))
        throw new InstallationSettingsInvalidUpdate("metadata-provider");
    }
    this.validateProjectPolicies(settings, { definitionIds, skillIds });
    if (
      settings.primaryConnection &&
      !definitionIds.includes(settings.primaryConnection.providerId)
    )
      throw new InstallationSettingsInvalidUpdate("primary-connection");
  }

  private validateProjectPolicies(
    settings: InstallationSettings,
    catalog: { definitionIds: readonly string[]; skillIds: readonly string[] },
  ): void {
    const kinds = new Set(this.environments.map((environment) => environment.kind));
    for (const [root, policy] of Object.entries(settings.projectPolicies ?? {})) {
      const excluded = new Set(policy.excludedEnvironments);
      const excludesEverywhere = [...kinds].every((kind) => excluded.has(kind));
      if (!isProjectPolicyKey(root) || excludesEverywhere)
        throw new InstallationSettingsInvalidUpdate("project-policy");
      if (policy.providerIds?.some((id) => !catalog.definitionIds.includes(id)))
        throw new InstallationSettingsInvalidUpdate("provider");
      if (policy.skillIdentities?.some((id) => !catalog.skillIds.includes(id)))
        throw new InstallationSettingsInvalidUpdate("skill");
    }
  }

  private needsPluginCatalogMigration(): boolean {
    if (this.state.settings) return this.state.settings.plugins === undefined;
    return (
      this.state.conflicts !== undefined &&
      Object.values(this.state.conflicts.candidates).some(
        (candidate) => candidate.plugins === undefined,
      )
    );
  }

  private async migratePluginCatalog(): Promise<void> {
    const observations = await Promise.allSettled(
      this.environments.map(async (environment) =>
        readInstallationPlugins(await environment.readPlugins()),
      ),
    );
    const previous = this.snapshot();
    const sources = structuredClone(previous.sources);
    const inventories: Record<string, InstallationPlugin[]> = {};
    for (const [index, observation] of observations.entries()) {
      const id = this.environments[index].serverId;
      sources[id].pendingRevision = previous.revision;
      sources[id].error = observation.status === "rejected" ? "read_failed" : null;
      if (observation.status === "fulfilled") inventories[id] = observation.value;
    }
    if (observations.some((observation) => observation.status === "rejected")) {
      this.commit({ ...previous, sources });
      return;
    }
    const merged = mergeInstallationPlugins(inventories);
    const candidates: Record<string, InstallationSettings> = {};
    for (const { serverId } of this.environments) {
      const base = previous.settings ?? previous.conflicts?.candidates[serverId];
      if (!base) throw new InstallationSettingsNotInitialized();
      candidates[serverId] = Object.assign(structuredClone(base), {
        plugins: merged.candidates[serverId],
      });
    }
    const fields = new Set(previous.conflicts?.fields ?? []);
    if (merged.needsReview) fields.add("plugins");
    const revision = previous.revision + 1;
    for (const status of Object.values(sources)) status.pendingRevision = revision;
    this.journal.backup({ reason: "plugin-catalog-migration", previous, observations: candidates });
    if (fields.size) {
      this.commit({
        version: 1,
        revision,
        sources,
        settings: null,
        conflicts: { candidates, fields: [...fields] },
      });
    } else {
      const settings = candidates[this.environments[0].serverId];
      this.validateResources(settings);
      this.commit({ version: 1, revision, sources, settings });
    }
  }

  private needsSkillCatalogMigration(): boolean {
    if (this.state.settings) return this.state.settings.skillLibrary === undefined;
    return (
      this.state.conflicts !== undefined &&
      Object.values(this.state.conflicts.candidates).some(
        (candidate) => candidate.skillLibrary === undefined,
      )
    );
  }

  private async migrateSkillCatalog(): Promise<void> {
    const previous = this.snapshot();
    const observations: Record<string, InstallationSkill[]> = {};
    for (const environment of this.environments) {
      try {
        observations[environment.serverId] = await environment.readSkillCatalog();
      } catch {
        this.recordStatus(environment.serverId, "read_failed");
        return;
      }
    }
    const merged = mergeInstallationSkills(observations);
    const candidates: Record<string, InstallationSettings> = {};
    for (const { serverId } of this.environments) {
      const base = previous.settings ?? previous.conflicts?.candidates[serverId];
      if (!base) throw new InstallationSettingsNotInitialized();
      candidates[serverId] = {
        ...structuredClone(base),
        skillLibrary: merged.candidates[serverId],
      };
    }
    const fields = new Set(previous.conflicts?.fields ?? []);
    if (merged.needsReview) fields.add("skillLibrary");
    const revision = previous.revision + 1;
    const sources = structuredClone(this.state.sources);
    for (const source of Object.values(sources)) {
      source.pendingRevision = revision;
      source.error = null;
    }
    this.journal.backup({ reason: "skill-catalog-migration", previous, observations: candidates });
    if (fields.size)
      this.commit({
        version: 1,
        revision,
        sources,
        settings: null,
        conflicts: { candidates, fields: [...fields] },
      });
    else {
      const settings = candidates[this.environments[0].serverId];
      this.validateResources(settings);
      this.commit({ version: 1, revision, sources, settings });
    }
  }

  private needsProviderCatalogMigration(): boolean {
    if (this.state.settings) return this.state.settings.providerDefinitions === undefined;
    return (
      this.state.conflicts !== undefined &&
      Object.values(this.state.conflicts.candidates).some(
        (candidate) => candidate.providerDefinitions === undefined,
      )
    );
  }

  private async migrateProviderCatalog(): Promise<void> {
    const previous = this.snapshot();
    const observations: Record<string, InstallationProvider[]> = {};
    for (const environment of this.environments) {
      try {
        observations[environment.serverId] = readInstallationProviders(
          environment.serverId,
          (await environment.read()).providers,
        );
      } catch {
        this.recordStatus(environment.serverId, "read_failed");
        return;
      }
    }
    const merged = mergeInstallationProviders(observations);
    const candidates: Record<string, InstallationSettings> = {};
    for (const { serverId } of this.environments) {
      const base = previous.settings ?? previous.conflicts?.candidates[serverId];
      if (!base) throw new InstallationSettingsNotInitialized();
      candidates[serverId] = {
        ...structuredClone(base),
        providerDefinitions: merged.candidates[serverId],
      };
    }
    const fields = new Set(previous.conflicts?.fields ?? []);
    if (merged.needsReview) fields.add("providerDefinitions");
    const revision = previous.revision + 1;
    const sources = structuredClone(this.state.sources);
    for (const source of Object.values(sources)) {
      source.pendingRevision = revision;
      source.error = null;
    }
    this.journal.backup({
      reason: "provider-catalog-migration",
      previous,
      observations: candidates,
    });
    if (fields.size)
      this.commit({
        version: 1,
        revision,
        sources,
        settings: null,
        conflicts: { candidates, fields: [...fields] },
      });
    else {
      const settings = candidates[this.environments[0].serverId];
      this.validateResources(settings);
      this.commit({ version: 1, revision, sources, settings });
    }
  }

  private needsBrowserPolicyMigration(): boolean {
    if (this.state.settings) return this.state.settings.browserTools === undefined;
    return Object.values(this.state.conflicts?.candidates ?? {}).some(
      (candidate) => candidate.browserTools === undefined,
    );
  }

  private async migrateBrowserPolicy(): Promise<void> {
    const previous = this.snapshot();
    const sources = structuredClone(previous.sources);
    const candidates: Record<string, InstallationSettings> = {};
    const observations = await Promise.allSettled(
      this.environments.map(async (environment) => (await environment.read()).browserTools.enabled),
    );
    for (const [index, observation] of observations.entries()) {
      const id = this.environments[index].serverId;
      sources[id].error = observation.status === "rejected" ? "read_failed" : null;
      if (observation.status === "rejected") continue;
      const base = previous.settings ?? previous.conflicts?.candidates[id];
      if (!base) throw new InstallationSettingsNotInitialized();
      candidates[id] = { ...structuredClone(base), browserTools: { enabled: observation.value } };
    }
    if (observations.some((observation) => observation.status === "rejected")) {
      this.commit({ ...previous, sources });
      return;
    }
    this.journal.backup({ reason: "browser-policy-migration", previous, observations: candidates });
    shareBrowserTools(candidates);
    const revision = previous.revision + 1;
    for (const status of Object.values(sources)) status.pendingRevision = revision;
    if (previous.conflicts) {
      this.commit({
        ...previous,
        revision,
        sources,
        conflicts: { ...previous.conflicts, candidates },
      });
    } else {
      const settings = candidates[this.environments[0].serverId];
      this.validateResources(settings);
      this.commit({ version: 1, revision, sources, settings });
    }
  }

  private async migrate(): Promise<void> {
    const observations = await Promise.allSettled(
      this.environments.map(async (environment) => {
        const local = await environment.read();
        return {
          ...readInstallationSettings(local, this.installationInstructions),
          providerDefinitions: readInstallationProviders(environment.serverId, local.providers),
          plugins: readInstallationPlugins(await environment.readPlugins()),
          skillLibrary: await environment.readSkillCatalog(),
        };
      }),
    );
    const next = this.snapshot();
    const candidates: Record<string, InstallationSettings> = {};
    const conflicts = new Set<InstallationSettingsField>();
    for (const [index, observation] of observations.entries()) {
      const id = this.environments[index].serverId;
      next.sources[id].error = observation.status === "rejected" ? "read_failed" : null;
      if (observation.status === "fulfilled") {
        candidates[id] = observation.value;
      }
    }
    if (observations.some((observation) => observation.status === "rejected")) {
      this.commit(next);
      return;
    }
    const mergedPlugins = mergeInstallationPlugins(
      Object.fromEntries(
        Object.entries(candidates).map(([id, candidate]) => [id, candidate.plugins ?? []]),
      ),
    );
    for (const [id, plugins] of Object.entries(mergedPlugins.candidates))
      candidates[id].plugins = plugins;
    if (mergedPlugins.needsReview) conflicts.add("plugins");
    const skillObservations: Record<string, InstallationSkill[]> = {};
    for (const [id, candidate] of Object.entries(candidates))
      skillObservations[id] = candidate.skillLibrary ?? [];
    const mergedSkills = mergeInstallationSkills(skillObservations);
    for (const [id, candidate] of Object.entries(candidates))
      candidate.skillLibrary = mergedSkills.candidates[id];
    if (mergedSkills.needsReview) conflicts.add("skillLibrary");
    const mergedProviders = mergeInstallationProviders(
      Object.fromEntries(
        Object.entries(candidates).map(([id, candidate]) => [
          id,
          candidate.providerDefinitions ?? [],
        ]),
      ),
    );
    for (const [id, definitions] of Object.entries(mergedProviders.candidates))
      candidates[id].providerDefinitions = definitions;
    if (mergedProviders.needsReview) conflicts.add("providerDefinitions");
    const browserObservations = structuredClone(candidates);
    shareBrowserTools(candidates);
    const first = candidates[this.environments[0].serverId];
    for (const field of InstallationSettingsFieldSchema.options) {
      if (
        Object.values(candidates).some(
          (candidate) => !isDeepStrictEqual(first[field], candidate[field]),
        )
      )
        conflicts.add(field);
    }
    const revision = 1;
    for (const status of Object.values(next.sources)) status.pendingRevision = revision;
    this.journal.backup({
      reason: "initial-migration",
      previous: this.snapshot(),
      observations: browserObservations,
    });
    if (conflicts.size) {
      this.commit({
        ...next,
        revision,
        settings: null,
        conflicts: { candidates, fields: [...conflicts] },
      });
    } else {
      this.validateResources(first);
      this.commit({ ...next, revision, settings: first, conflicts: undefined });
    }
  }

  private availableSkills(settings: InstallationSettings, serverId: string): InstallationSkill[] {
    const excluded = settings.resourceExclusions[serverId]?.skillIdentities ?? [];
    return (settings.skillLibrary ?? []).filter((skill) => !excluded.includes(skill.identity));
  }

  private async inspectResources(
    environment: SettingsEnvironment,
    settings: InstallationSettings,
    background: boolean,
  ) {
    const revision = this.state.revision;
    const localConfig = await environment.read();
    const observed = readInstallationSettings(localConfig, this.installationInstructions);
    const excludedPluginIds = settings.resourceExclusions[environment.serverId]?.pluginIds ?? [];
    let pluginsSettled = true;
    if (settings.plugins)
      pluginsSettled = installationPluginsSettled(
        await environment.readPlugins(),
        settings.plugins,
        excludedPluginIds,
      );
    let skillCatalogSettled = true;
    if (settings.skillLibrary) {
      const definitions = this.availableSkills(settings, environment.serverId);
      const key = JSON.stringify([
        environment.kind,
        revision,
        definitions,
        settings.resourceExclusions[environment.serverId],
      ]);
      const cached = this.skillCatalogSettlements.get(environment.serverId);
      const now = this.now();
      const fresh =
        cached !== undefined &&
        cached.environment === environment &&
        cached.key === key &&
        now >= cached.checkedAt &&
        now - cached.checkedAt < SKILL_CATALOG_SETTLEMENT_TTL_MS;
      // This background check is advisory. Explicit reads and projection verification
      // stay fresh, while external skill drift is discovered within one minute.
      if (!background || !fresh) {
        this.skillCatalogSettlements.delete(environment.serverId);
        skillCatalogSettled = await environment.skillCatalogSettled(definitions);
        if (background && skillCatalogSettled && this.state.revision === revision)
          this.skillCatalogSettlements.set(environment.serverId, {
            environment,
            key,
            checkedAt: this.now(),
          });
      }
    }
    let skillPlan: AgentSkillsSaveResult | null = null;
    if (settings.skills) skillPlan = await environment.previewSkills(settings.skills.selection);
    return {
      localConfig,
      observed,
      excludedPluginIds,
      pluginsSettled,
      skillCatalogSettled,
      skillPlan,
    };
  }

  /**
   * Prepares the managed accounts this environment should hold. Resolves with the accounts
   * still wanted on that could not be prepared, which is empty when all were. Resolves with
   * null when the environment could prepare none, or is waiting to retry after that.
   */
  private async prepareAccounts(
    environment: SettingsEnvironment,
    accounts: readonly InstallationProvider[],
    background: boolean,
  ): Promise<readonly string[] | null> {
    if (!accounts.length) return [];
    const serverId = environment.serverId;
    const retry = this.accountRetries.get(serverId);
    // An owner update can commit during preparation; record a failure against the attempted revision.
    const revision = this.state.revision;
    // A new owner revision retries at once; the previous result stays reported while waiting.
    if (background && retry?.revision === revision && this.now() < retry.retryAt)
      return retry.unprepared ?? null;
    let failed: readonly string[] | null = null;
    try {
      failed = (await environment.prepareProviderAccounts(accounts)) ?? [];
    } catch {
      // The environment could prepare none of them.
    }
    if (failed?.length === 0) {
      this.accountRetries.delete(serverId);
      return failed;
    }
    // One account that cannot be prepared never stops the others. A switched-off account that
    // cannot be prepared needs nothing from the owner: it is retried, never reported.
    const unprepared = failed?.filter(
      (id) => accounts.find((account) => account.id === id)?.policy.enabled !== false,
    );
    const failures = (retry?.failures ?? 0) + 1;
    const retryAt = this.now() + accountRetryDelay(failures);
    this.accountRetries.set(
      serverId,
      unprepared ? { failures, retryAt, revision, unprepared } : { failures, retryAt, revision },
    );
    if (!unprepared) this.recordStatus(serverId, "account_binding_unavailable");
    return unprepared ?? null;
  }

  private async prepareEnvironment(
    environment: SettingsEnvironment,
    settings: InstallationSettings,
    background: boolean,
  ) {
    const excluded = settings.resourceExclusions[environment.serverId]?.providerIds ?? [];
    const accounts =
      settings.providerDefinitions?.filter(
        (definition) =>
          !definition.removed &&
          definition.accountSetup &&
          !(environment.kind === "container" && isHostOnlyProviderDefinition(definition)) &&
          Object.hasOwn(definition.bindings, environment.serverId) &&
          !excluded.includes(definition.id),
      ) ?? [];
    const unprepared = await this.prepareAccounts(environment, accounts, background);
    if (!unprepared) return null;
    try {
      const inspected = await this.inspectResources(environment, settings, background);
      if (this.projectionRevision !== this.state.revision) return null;
      return Object.assign(inspected, { unprepared });
    } catch {
      this.recordStatus(environment.serverId, "read_failed");
      return null;
    }
  }

  private async project(environment: SettingsEnvironment, background: boolean): Promise<void> {
    const state = this.state;
    this.projectionRevision = state.revision;
    if (state.settings === null) return;
    const confirmedRemovals = this.skillRemovalConfirmations[environment.serverId] ?? [];
    delete this.skillRemovalConfirmations[environment.serverId];
    const inspected = await this.prepareEnvironment(environment, state.settings, background);
    if (!inspected) return;
    const {
      observed,
      localConfig,
      skillPlan,
      pluginsSettled,
      skillCatalogSettled,
      excludedPluginIds,
      unprepared,
    } = inspected;
    if (
      skillPlan?.confirmationRequired?.removals.some((name) => !confirmedRemovals.includes(name))
    ) {
      this.recordStatus(environment.serverId, "skill_removal_review_required");
      return;
    }
    const { patch, skippedProviders } = planInstallationSettings(
      state.settings,
      environment.serverId,
      localConfig,
      environment.installationInstructions,
      environment.kind,
    );
    // A definition that cannot be applied here is left out and named. Everything else in the
    // revision still applies, and launch admission refuses only that provider. The environment
    // is not reported as synchronized while one is outstanding.
    const applied = this.unappliedStatus(
      environment.serverId,
      state.revision,
      skippedProviders,
      unprepared,
    );
    if (applied === "hold") {
      this.recordStatus(environment.serverId, "account_binding_unavailable");
      return;
    }
    // Compare only canonical policy. Local resource bindings never enter the journal.
    const expected = readInstallationSettings(
      {
        ...localConfig,
        ...patch,
        mcp: { ...localConfig.mcp, ...patch.mcp },
      },
      this.installationInstructions,
    );
    const instructionsMatch = localConfig.appendSystemPrompt === patch.appendSystemPrompt;
    const bindingsMatch = environmentCopiesSettled(localConfig, patch);
    const skillsSettled = skillPlan === null || skillPlan.ops.length === 0;
    if (
      isDeepStrictEqual(observed, expected) &&
      instructionsMatch &&
      bindingsMatch &&
      skillsSettled &&
      skillCatalogSettled &&
      pluginsSettled &&
      (!state.settings.providerDefinitions ||
        installationProvidersSettled(
          definitionsAsSent(patch, state.settings.providerDefinitions, environment.kind),
          environment.serverId,
          localConfig.providers,
          state.settings.resourceExclusions[environment.serverId]?.providerIds,
        ))
    ) {
      this.recordStatus(environment.serverId, applied);
      return;
    }
    const pending = this.snapshot();
    pending.sources[environment.serverId].pendingRevision = state.revision;
    pending.sources[environment.serverId].error = null;
    this.backupProjectionOnce(environment.serverId, state.revision, observed);
    this.commit(pending);
    await this.applyProjection(
      {
        environment,
        expected,
        patch,
        skills: state.settings.skills,
        plugins: state.settings.plugins,
        skillLibrary: this.availableSkills(state.settings, environment.serverId),
        excludedPluginIds,
        applied,
      },
      confirmedRemovals,
    );
  }

  private async applyProjection(
    verification: SettingsProjectionVerification,
    confirmedRemovals: readonly string[],
  ): Promise<void> {
    const { environment, patch, plugins, excludedPluginIds } = verification;
    if (this.projectionRevision !== this.state.revision) return;
    this.skillCatalogSettlements.delete(environment.serverId);
    try {
      await environment.patch(patch, confirmedRemovals);
    } catch {
      this.recordStatus(environment.serverId, "patch_failed");
      return;
    }
    if (this.projectionRevision !== this.state.revision) return;
    if (plugins) {
      try {
        await environment.projectPlugins(plugins, excludedPluginIds);
      } catch {
        this.recordStatus(environment.serverId, "plugin_projection_failed");
        return;
      }
    }
    if (this.projectionRevision !== this.state.revision) return;
    if (verification.skillLibrary) {
      try {
        await environment.projectSkillCatalog(verification.skillLibrary);
      } catch {
        this.recordStatus(environment.serverId, "skill_projection_failed");
        return;
      }
    }
    await this.verifyProjection(verification);
  }

  private async verifyProjection({
    environment,
    expected,
    patch,
    skills,
    plugins,
    excludedPluginIds,
    skillLibrary,
    applied,
  }: SettingsProjectionVerification): Promise<void> {
    let verified: InstallationSettings;
    let verifiedConfig: MutableDaemonConfig;
    let verifiedSkillsSettled = true;
    let verifiedPluginsSettled = true;
    let verifiedCatalogSettled = true;
    let verifiedProvidersSettled = true;
    try {
      verifiedConfig = await environment.read();
      verified = readInstallationSettings(verifiedConfig, this.installationInstructions);
      if (patch.installationProviderPolicy)
        verifiedProvidersSettled = installationProvidersSettled(
          patch.installationProviderPolicy.definitions,
          environment.serverId,
          verifiedConfig.providers,
          patch.installationProviderPolicy.excludedIds,
        );
      if (plugins)
        verifiedPluginsSettled = installationPluginsSettled(
          await environment.readPlugins(),
          plugins,
          excludedPluginIds,
        );
      if (skillLibrary)
        verifiedCatalogSettled = await environment.skillCatalogSettled(skillLibrary);
      if (skills)
        verifiedSkillsSettled =
          (await environment.previewSkills(skills.selection)).ops.length === 0;
    } catch {
      this.recordStatus(environment.serverId, "verification_failed");
      return;
    }
    this.recordStatus(
      environment.serverId,
      verifiedSkillsSettled &&
        verifiedCatalogSettled &&
        verifiedPluginsSettled &&
        verifiedProvidersSettled &&
        isDeepStrictEqual(verified, expected) &&
        verifiedConfig.appendSystemPrompt === patch.appendSystemPrompt &&
        isDeepStrictEqual(
          verifiedConfig.installationResourceBindings,
          patch.installationResourceBindings,
        ) &&
        (patch.installationPrimaryConnection === undefined ||
          (isDeepStrictEqual(
            verifiedConfig.installationPrimaryConnection,
            patch.installationPrimaryConnection,
          ) &&
            verifiedConfig.installationPrimaryConnectionSupported ===
              patch.installationPrimaryConnectionSupported &&
            automaticMarkerSettled(verifiedConfig, patch))) &&
        timeZoneSettled(verifiedConfig, patch) &&
        accountOrderMovesSettled(verifiedConfig, patch) &&
        paidUsageSettled(verifiedConfig, patch)
        ? applied
        : "verification_failed",
    );
  }

  /** Backs up what an environment held before a projection, once per revision and observation. */
  private backupProjectionOnce(
    serverId: string,
    revision: number,
    observed: InstallationSettings,
  ): void {
    const last = this.projectionBackups.get(serverId);
    if (last?.revision === revision && isDeepStrictEqual(last.observed, observed)) return;
    this.journal.backup({
      reason: "environment-projection",
      previous: this.snapshot(),
      observations: { [serverId]: observed },
    });
    this.projectionBackups.set(serverId, { revision, observed });
  }

  /**
   * Names each definition a pass left unapplied, once per revision, so a skip that lasts for
   * weeks cannot flood the log. Ids and reasons only: never labels or config values.
   */
  private logUnappliedProviders(
    serverId: string,
    revision: number,
    unapplied: readonly { id: string; reason: string }[],
    held: boolean,
  ): void {
    if (!this.warn) return;
    const fresh = unapplied.filter((skip) => {
      const key = JSON.stringify([serverId, skip.id, skip.reason]);
      if (this.loggedSkips.get(key) === revision) return false;
      this.loggedSkips.set(key, revision);
      return true;
    });
    if (!fresh.length) return;
    const named = fresh.map((skip) => `${skip.id} (${skip.reason})`);
    const rest = held
      ? "Nothing is written to this environment until the account can be prepared."
      : "The rest of the revision is not held back.";
    this.warn(
      `Shared provider settings were not applied in ${serverId} at revision ${revision}: ${named.join("; ")}. ${rest}`,
    );
  }

  /**
   * What a pass records for the definitions it leaves unapplied, after naming them in the log:
   * null when there are none. "hold" means an account could not be prepared although its local
   * entry matches its definition. The plan would write shared policy to an entry that
   * preparation refused, so nothing is written to this environment until it prepares.
   * A plugin provider left out of the shared catalog because its id is taken here counts too:
   * an environment with anything left out is never reported as synchronized.
   */
  private unappliedStatus(
    serverId: string,
    revision: number,
    skipped: readonly InstallationProviderSkip[],
    unprepared: readonly string[],
  ): "hold" | "account_binding_unavailable" | null {
    const reported = skipped.filter((skip) => skip.reported && !unprepared.includes(skip.id));
    const named = [
      ...unprepared.map((id) => ({ id, reason: UNPREPARED_REASON })),
      ...reported.map((skip) => ({ id: skip.id, reason: UNAPPLIED_REASONS[skip.reason] })),
    ];
    const hold = unprepared.some((id) => !skipped.some((skip) => skip.id === id));
    this.logUnappliedProviders(serverId, revision, named, hold);
    if (hold) return "hold";
    // Named in the log when enrollment found them.
    const conflicts = this.pluginConflicts.get(serverId)?.size ?? 0;
    return named.length + conflicts > 0 ? "account_binding_unavailable" : null;
  }

  /** Names a plugin provider that could not be shared from an environment, once per run. */
  private logPluginConflict(serverId: string, id: string): void {
    const key = JSON.stringify([serverId, id]);
    if (!this.warn || this.loggedPluginConflicts.has(key)) return;
    this.loggedPluginConflicts.add(key);
    this.warn(
      `Plugin provider ${id} was not shared from ${serverId}: a local account or another shared provider already uses its id. The environment's other settings are not held back.`,
    );
  }

  private recordStatus(
    serverId: string,
    error: InstallationSettingsSnapshot["sources"][string]["error"],
  ): void {
    if (this.projectionRevision !== null && this.projectionRevision !== this.state.revision) return;
    const next = this.snapshot();
    // Keep applying unrelated settings, but never report a missing account as synchronized.
    if (error === null && next.settings?.providerDefinitions) {
      const environmentKind = this.environments.find((item) => item.serverId === serverId)?.kind;
      const complete = installationAccountBindingsComplete(
        next.settings.providerDefinitions,
        serverId,
        next.settings.resourceExclusions[serverId]?.providerIds,
        environmentKind,
      );
      if (!complete) error = "account_binding_unavailable";
    }
    const status = next.sources[serverId];
    if (error !== null) this.skillCatalogSettlements.delete(serverId);
    status.error = error;
    status.pendingRevision = error === null ? null : next.revision;
    if (error === null) status.appliedRevision = next.revision;
    this.commit(next);
  }
}

function pruneResourceExclusions(settings: InstallationSettings) {
  const terminalIds = new Set(settings.terminalProfiles.map((profile) => profile.id));
  const providerIds = new Set(settings.metadataGeneration.providers.map((entry) => entry.provider));
  const pluginIds = new Set(settings.plugins?.map((plugin) => plugin.id));
  const definitionIds = new Set(settings.providerDefinitions?.map((provider) => provider.id));
  for (const exclusion of Object.values(settings.resourceExclusions)) {
    if (exclusion.providerIds)
      exclusion.providerIds = exclusion.providerIds.filter((id) => definitionIds.has(id));
    if (exclusion.pluginIds)
      exclusion.pluginIds = exclusion.pluginIds.filter((id) => pluginIds.has(id));
    exclusion.terminalProfileIds = exclusion.terminalProfileIds.filter((id) => terminalIds.has(id));
    exclusion.metadataProviderIds = exclusion.metadataProviderIds.filter((id) =>
      providerIds.has(id),
    );
  }
}

/** Environment-local resource bindings and the copy of project policies already match. */
function environmentCopiesSettled(
  local: MutableDaemonConfig,
  patch: ReturnType<typeof projectInstallationSettings>,
): boolean {
  const bindings = local.installationResourceBindings ?? {
    terminalProfiles: [],
    metadataProviders: [],
  };
  // An unavailable account's placeholder and its real local id read as the same shared
  // reference, so the ids this daemon holds are compared too. Otherwise an account that
  // returns with nothing else to patch would keep its placeholder and generate no metadata.
  const metadataIds = (providers: readonly { provider: string }[] | undefined) =>
    providers?.map((entry) => entry.provider);
  return (
    isDeepStrictEqual(bindings, patch.installationResourceBindings) &&
    isDeepStrictEqual(
      metadataIds(local.metadataGeneration.providers),
      metadataIds(patch.metadataGeneration.providers),
    ) &&
    (patch.installationProjectPolicies === undefined ||
      isDeepStrictEqual(local.installationProjectPolicies, patch.installationProjectPolicies)) &&
    (patch.installationPrimaryConnection === undefined ||
      (isDeepStrictEqual(
        local.installationPrimaryConnection,
        patch.installationPrimaryConnection,
      ) &&
        local.installationPrimaryConnectionSupported ===
          patch.installationPrimaryConnectionSupported &&
        automaticMarkerSettled(local, patch))) &&
    timeZoneSettled(local, patch) &&
    accountOrderMovesSettled(local, patch) &&
    paidUsageSettled(local, patch)
  );
}

/** The daemon's "When a plan runs out" matches, or this daemon predates the setting. */
function paidUsageSettled(
  local: MutableDaemonConfig,
  patch: ReturnType<typeof projectInstallationSettings>,
): boolean {
  return (
    patch.paidUsage === undefined ||
    isDeepStrictEqual(
      local.paidUsage && { mode: local.paidUsage.mode, accounts: local.paidUsage.accounts },
      patch.paidUsage,
    )
  );
}

/** The daemon's account order setting matches, or this daemon predates the setting. */
function accountOrderMovesSettled(
  local: MutableDaemonConfig,
  patch: ReturnType<typeof projectInstallationSettings>,
): boolean {
  return (
    patch.accountOrderMoves === undefined ||
    isDeepStrictEqual(
      local.accountOrderMoves && {
        enabled: local.accountOrderMoves.enabled,
        afterLast: local.accountOrderMoves.afterLast,
      },
      patch.accountOrderMoves,
    )
  );
}

/** The daemon's Automatic marker matches, or this daemon predates Automatic. */
function automaticMarkerSettled(
  local: MutableDaemonConfig,
  patch: ReturnType<typeof projectInstallationSettings>,
): boolean {
  return (
    patch.installationPrimaryConnectionAutomatic === undefined ||
    local.installationPrimaryConnectionAutomatic === patch.installationPrimaryConnectionAutomatic
  );
}

/** The daemon's copy of the time zone matches, or this daemon predates the setting. */
function timeZoneSettled(
  local: MutableDaemonConfig,
  patch: ReturnType<typeof projectInstallationSettings>,
): boolean {
  return (
    patch.timeZone === undefined ||
    (local.timeZone !== undefined &&
      isDeepStrictEqual(pickTimeZone(local.timeZone), patch.timeZone))
  );
}

interface SettingsUpdateOptions {
  gatewayAccountsHidden?: boolean;
}

/** A client that never saw gateway definitions keeps them in the catalog it sends. */
function ownerPatch(
  base: InstallationSettings,
  sent: InstallationSettingsUpdate["settings"],
  options: SettingsUpdateOptions | undefined,
): InstallationSettingsUpdate["settings"] {
  if (!options?.gatewayAccountsHidden || !sent.providerDefinitions) return sent;
  const providerDefinitions = withHiddenGatewayDefinitions(
    base.providerDefinitions,
    sent.providerDefinitions,
  );
  if (!providerDefinitions) throw new InstallationSettingsInvalidUpdate("provider");
  return { ...sent, providerDefinitions };
}

/** Drops references the owner's update left dangling in fields it did not send. */
function pruneUnspecified(
  settings: InstallationSettings,
  sent: InstallationSettingsUpdate["settings"],
) {
  if (sent.resourceExclusions === undefined) pruneResourceExclusions(settings);
  if (sent.projectPolicies === undefined) pruneProjectPolicies(settings);
  if (sent.primaryConnection === undefined) prunePrimaryConnection(settings);
}

/** A connection that can run system threads: present, not removed and not turned off. */
function liveDefinition(settings: InstallationSettings, providerId: string) {
  const definition = settings.providerDefinitions?.find((entry) => entry.id === providerId);
  return definition && !definition.removed && definition.policy.enabled !== false
    ? definition
    : null;
}

/** A removed or turned off connection stops being primary, and the owner chooses again. */
function prunePrimaryConnection(settings: InstallationSettings) {
  const primary = settings.primaryConnection;
  if (primary && !liveDefinition(settings, primary.providerId)) settings.primaryConnection = null;
}

/**
 * An explicit choice must name a live connection, and its profile must be a shared profile of
 * that connection's provider type: other profile ids name one environment's local profile.
 * Refused with a typed reason, so a choice read from an older snapshot never saves a primary
 * that daemons would then reject.
 */
function assertPrimaryConnectionChoice(settings: InstallationSettings) {
  const primary = settings.primaryConnection;
  if (!primary) return;
  const definition = liveDefinition(settings, primary.providerId);
  const profileMatches =
    primary.profileId === undefined ||
    (primary.profileId.startsWith("shared-profile/") &&
      decodeURIComponent(primary.profileId.split("/")[1] ?? "") === definition?.providerType);
  if (!definition || !profileMatches)
    throw new InstallationSettingsInvalidUpdate("primary-connection-unavailable");
}

/**
 * The definition that stands for a connection when counting usable ones. A provider's shared
 * default connection can be one definition per environment; the Host's copy names them all.
 */
function adoptionIdentity(
  definition: InstallationProvider,
  settings: InstallationSettings,
): string {
  if (!isDefaultConnection(definition)) return definition.id;
  const first = (settings.providerDefinitions ?? []).find(
    (entry) =>
      !entry.removed &&
      entry.providerType === definition.providerType &&
      isDefaultConnection(entry),
  );
  return first?.id ?? definition.id;
}

function pruneProjectPolicies(settings: InstallationSettings) {
  const definitionIds = new Set(settings.providerDefinitions?.map((provider) => provider.id));
  const skillIds = new Set(settings.skillLibrary?.map((skill) => skill.identity));
  for (const policy of Object.values(settings.projectPolicies ?? {})) {
    if (policy.providerIds)
      policy.providerIds = policy.providerIds.filter((id) => definitionIds.has(id));
    if (policy.skillIdentities)
      policy.skillIdentities = policy.skillIdentities.filter((id) => skillIds.has(id));
  }
}

/** Preserve existing browser permission differences as explicit environment exceptions. */
function shareBrowserTools(candidates: Record<string, InstallationSettings>): void {
  const enabled = Object.values(candidates).some((candidate) => candidate.browserTools?.enabled);
  const excluded = Object.entries(candidates).filter(
    ([, candidate]) => !candidate.browserTools?.enabled,
  );
  for (const candidate of Object.values(candidates)) {
    candidate.browserTools = { enabled };
    if (!enabled) continue;
    for (const [serverId] of excluded) {
      candidate.resourceExclusions[serverId] = {
        ...(candidate.resourceExclusions[serverId] ?? {
          terminalProfileIds: [],
          metadataProviderIds: [],
        }),
        browserTools: true,
      };
    }
  }
}
