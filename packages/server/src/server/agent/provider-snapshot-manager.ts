import { normalizeAgentModelCatalog } from "@getpaseo/protocol/agent-types";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { Logger } from "pino";
import pLimit, { type LimitFunction } from "p-limit";

import { expandTilde } from "../../utils/path.js";
import { withFreshExecutableProbes } from "../../executable-resolution/executable-resolution.js";
import { settledWithin, withTimeout } from "../../utils/promise-timeout.js";
import {
  filterSelectableAgentModels,
  type AgentClient,
  type AgentPersistenceHandle,
  type AgentSessionConfig,
  type AgentStreamEvent,
  type AgentCreateConfigParent,
  type AgentMode,
  type AgentModelDefinition,
  type AgentProvider,
  type FetchCatalogOptions,
  type ProviderSnapshotEntry,
} from "./agent-sdk-types.js";
import {
  raceProviderRefreshAbort,
  runProviderRefreshWithDeadline,
} from "./provider-refresh-deadline.js";
import { ClaudeAuthenticationError } from "./providers/claude/authentication.js";
import { checkProviderHarnessUpdate } from "./providers/harness-update-checker.js";
import type { ManagedAgent } from "./agent-manager.js";
import type { WorkspaceGitService } from "../workspace-git-service.js";
import type { ManagedProcessRegistry } from "../managed-processes/managed-processes.js";
import type { OpenCodeBridge } from "./providers/opencode/bridge.js";
import type { HostedSessionRouting } from "../session-host/hosted-agent-client.js";
import type {
  AgentProviderRuntimeSettingsMap,
  ProviderOverride,
} from "./provider-launch-config.js";
import {
  buildProviderRegistry,
  shutdownAgentClients,
  toProviderAccountMetadata,
  type ProviderDefinition,
  type ResolveFactoryManagedCodexAccount,
} from "./provider-registry.js";
import { BUILTIN_PROVIDER_IDS } from "@getpaseo/protocol/provider-manifest";
import { accountState, isFoundAccount } from "@getpaseo/protocol/account-state";
import type { ProviderDetection } from "@getpaseo/protocol/agent-types";
import { applyMutableProviderConfigToOverrides } from "../daemon-config-store.js";
import {
  formatProviderDiagnostic,
  formatProviderDiagnosticError,
} from "./providers/diagnostic-utils.js";
import type { MutableDaemonConfig } from "../daemon-config-store.js";
import type { HubExecutionAgentValidationIssue } from "@getpaseo/protocol/messages";
import {
  type AgentConfigurationValidationInput,
  validateAgentConfigurationAgainstProvider,
} from "./agent-configuration-validator.js";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { PluginAgentClientRegistry } from "./plugin-provider.js";
import type { HostKeyStore } from "../host-keys/host-key-store.js";
import { providerFailureDetail } from "../gateway/gateway-provider.js";
import type { GatewaySource } from "../gateway/gateway-source.js";

const DEFAULT_REFRESH_TIMEOUT_MS = 120_000;
/** How long a provider that is otherwise ready waits for the optional check for a newer CLI. */
const CLI_UPDATE_GRACE_MS = 1_000;
/** How soon a found sign-in's availability check that could not finish is tried again. */
const AVAILABILITY_RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;

/** The wait before retry number `attempt` (from 0): 1, then 5, then every 15 minutes. */
function retryDelay(attempt: number): number {
  return AVAILABILITY_RETRY_MS[Math.min(attempt, AVAILABILITY_RETRY_MS.length - 1)]!;
}
const MAX_REFRESH_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_DIAGNOSTIC_TIMEOUT_MS = 120_000;
const PROVIDER_REFRESH_DEADLINE_ENV = "PASEO_PROVIDER_REFRESH_TIMEOUT_MS";
export const GLOBAL_PROVIDER_SNAPSHOT_KEY = "paseo:global";

function validRefreshDeadline(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_REFRESH_TIMEOUT_MS
    ? value
    : undefined;
}

function providerRefreshDeadline(configured: number | undefined): number {
  const explicit = validRefreshDeadline(configured);
  if (explicit !== undefined) return explicit;
  return (
    validRefreshDeadline(Number(process.env[PROVIDER_REFRESH_DEADLINE_ENV])) ??
    DEFAULT_REFRESH_TIMEOUT_MS
  );
}

function resolveDiagnosticTimeoutMs(option: number | undefined, refreshTimeoutMs: number): number {
  if (typeof option === "number" && Number.isFinite(option) && option > 0) {
    return option;
  }
  return Math.max(refreshTimeoutMs, DEFAULT_DIAGNOSTIC_TIMEOUT_MS);
}

function omitProviderOverrides(
  overrides: Record<string, ProviderOverride> | undefined,
  providers: readonly string[],
): Record<string, ProviderOverride> | undefined {
  if (!overrides || providers.length === 0) return overrides;
  const nextOverrides = { ...overrides };
  for (const provider of providers) delete nextOverrides[provider];
  return Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined;
}

/** Published values are shared read-only; provider-owned data is detached at publication. */
export interface ProviderSnapshotRecord {
  readonly entry: ProviderSnapshotEntry;
  readonly contentHash: string;
}

export interface ProviderSnapshot {
  readonly cwd: string;
  readonly records: readonly ProviderSnapshotRecord[];
}

export interface ProviderSnapshotTransition {
  readonly previous: ProviderSnapshot;
  readonly current: ProviderSnapshot;
}

type ProviderSnapshotChangeListener = (transition: ProviderSnapshotTransition) => void;

export interface ProviderSnapshotManagerOptions {
  logger: Logger;
  runtimeSettings?: AgentProviderRuntimeSettingsMap;
  providerOverrides?: Record<string, ProviderOverride>;
  workspaceGitService?: Pick<WorkspaceGitService, "resolveRepoRoot">;
  managedProcesses?: ManagedProcessRegistry;
  isDev?: boolean;
  extraClients?: Partial<Record<AgentProvider, AgentClient>>;
  refreshTimeoutMs?: number;
  diagnosticTimeoutMs?: number;
  openCodeBridge?: OpenCodeBridge;
  /** Routes eligible sessions through the durable session host. */
  sessionHost?: HostedSessionRouting;
  resolveFactoryManagedCodexAccount?: ResolveFactoryManagedCodexAccount;
  /**
   * Whether this daemon belongs to an installation, read at each check. There a provider's own
   * sign-in that nobody switched on or off is found-only: used while it is ready, and otherwise
   * published as unavailable and off, never as an error. Standalone daemons keep their defaults.
   */
  isInstallation?: () => boolean;
  /** The daemon's one host key store, for model gateway accounts. */
  hostKeys?: HostKeyStore;
  /** Where gateway accounts' models come from. */
  gatewaySource?: GatewaySource;
  /** Where gateway accounts' own Claude folders live. */
  gatewayAccountsRoot?: string;
  /** The daemon's home folder, which holds the host key store a gateway's key helper reads and the Claude memory pools. */
  paseoHome?: string;
}

/** How a provider's own sign-in stands with the owner: never chosen, or chosen. */
type FoundKind = "found-only" | "chosen";

interface ProviderSnapshotRefreshOptions {
  cwd: string;
  providers?: AgentProvider[];
}

interface ProviderSnapshotWarmUpOptions {
  cwd?: string | null;
  providers?: AgentProvider[];
}

interface ProviderSnapshotReadOptions {
  cwd?: string | null;
  providers?: AgentProvider[];
  wait?: boolean;
}

interface ApplyMutableProviderConfigOptions {
  removeProviders?: readonly string[];
  replace?: boolean;
}

export interface PreparedMutableProviderConfig {
  agentManagerState: AgentManagerProviderState;
  commit(): void;
}

interface ProviderSnapshotProviderOptions {
  cwd?: string | null;
  provider: AgentProvider;
  wait?: boolean;
}

export interface ResolveProviderCreateConfigOptions {
  cwd?: string | null;
  provider: AgentProvider;
  requestedMode: string | undefined;
  featureValues: Record<string, unknown> | undefined;
  parent: ManagedAgent | null;
  unattended: boolean;
}

export interface ResolvedProviderCreateConfig {
  modeId: string | undefined;
  featureValues: Record<string, unknown> | undefined;
}

interface ResolveDefaultModelOptions {
  provider: AgentProvider;
  requestedModel?: string | null;
  cwd?: string;
}

export interface ProviderDiagnosticResult {
  provider: AgentProvider;
  diagnostic: string;
}

export interface AgentManagerProviderState {
  providerDefinitions: Partial<
    Record<
      AgentProvider,
      Pick<ProviderDefinition, "enabled" | "derivedFromProviderId" | "applyToolPolicy"> & {
        configuredEnv?: Record<string, string>;
      }
    >
  >;
  clients: Partial<Record<AgentProvider, AgentClient>>;
  retiredProviders?: readonly AgentProvider[];
}

interface ProviderLoadOptions {
  snapshotCwd: string;
  providers: AgentProvider[];
  catalogScope: ProviderCatalogScope;
  force: boolean;
}
interface CatalogBinding {
  key?: string;
  failure?: ProviderSnapshotRecord;
  /** Refresh intent survives reads that supersede an unfinished key lookup. */
  force: boolean;
  promise: Promise<void>;
}

interface ProviderCatalog {
  result?: ProviderSnapshotRecord;
  stale?: boolean;
  load?: Promise<void>;
}

interface RegistryGeneration {
  definitions: Record<AgentProvider, ProviderDefinition>;
  order: readonly AgentProvider[];
  providerStates: ReadonlyMap<
    AgentProvider,
    { initial: ProviderSnapshotRecord; discoveryLimit: LimitFunction; foundOnly: boolean }
  >;
}

interface Target {
  bindings: Map<AgentProvider, CatalogBinding>;
  snapshot: ProviderSnapshot;
}

type ProviderCatalogScope = { scope: "global" } | { scope: "workspace"; cwd: string };

interface ProviderSnapshotTarget {
  snapshotCwd: string;
  catalogScope: ProviderCatalogScope;
}

export class ProviderSnapshotManager {
  private readonly activeProviderLoads = new Map<AgentProvider, number>();
  private readonly catalogs = new Map<string, Map<AgentProvider, ProviderCatalog>>();
  private readonly targets = new Map<string, Target>();
  private readonly events = new EventEmitter();
  private destroyed = false;
  private readonly cliUpdateChecks = new AbortController();
  private refreshTimeoutMs: number;
  private diagnosticTimeoutMs: number;
  private readonly logger: Logger;
  private readonly workspaceGitService?: Pick<WorkspaceGitService, "resolveRepoRoot">;
  private readonly managedProcesses?: ManagedProcessRegistry;
  private readonly openCodeBridge?: OpenCodeBridge;
  private readonly sessionHost?: HostedSessionRouting;
  private readonly resolveFactoryManagedCodexAccount?: ResolveFactoryManagedCodexAccount;
  private readonly hostKeys?: HostKeyStore;
  private readonly gatewaySource?: GatewaySource;
  private readonly gatewayAccountsRoot?: string;
  private readonly paseoHome?: string;
  private readonly isDev: boolean;
  private readonly isInstallation: () => boolean;
  /** Availability-only answers for found sign-ins, used by usage paths; see foundAvailability. */
  private readonly availabilityChecks = new Map<
    AgentProvider,
    Promise<void> | boolean | { retryAt: number; failures: number }
  >();
  /** Found sign-ins whose settled check failed: attempts so far, and when to check again. */
  private readonly failedSignInRechecks = new Map<
    AgentProvider,
    { retryAt: number; attempts: number; running: boolean }
  >();
  private readonly extraClients: Partial<Record<AgentProvider, AgentClient>>;
  private runtimeSettings: AgentProviderRuntimeSettingsMap | undefined;
  private providerOverrides: Record<string, ProviderOverride> | undefined;
  private baseProviderOverrides: Record<string, ProviderOverride> | undefined;
  private generation: RegistryGeneration;
  private providerClients: Record<AgentProvider, AgentClient>;
  private readonly ownedClients = new Set<AgentClient>();
  private readonly pluginProviders: PluginAgentClientRegistry;
  private pluginProvidersSettled = false;

  constructor(options: ProviderSnapshotManagerOptions) {
    this.logger = options.logger;
    this.pluginProviders = new PluginAgentClientRegistry(
      options.logger.child({ module: "plugin-providers" }),
    );
    this.workspaceGitService = options.workspaceGitService;
    this.managedProcesses = options.managedProcesses;
    this.openCodeBridge = options.openCodeBridge;
    this.sessionHost = options.sessionHost;
    this.resolveFactoryManagedCodexAccount = options.resolveFactoryManagedCodexAccount;
    this.hostKeys = options.hostKeys;
    this.gatewaySource = options.gatewaySource;
    this.gatewayAccountsRoot = options.gatewayAccountsRoot;
    this.paseoHome = options.paseoHome;
    if (this.sessionHost && this.resolveFactoryManagedCodexAccount) {
      this.sessionHost.resolveFactoryManagedCodexAccount = this.resolveFactoryManagedCodexAccount;
    }
    this.isDev = options.isDev === true;
    this.isInstallation = options.isInstallation ?? (() => false);
    this.extraClients = options.extraClients ?? {};
    this.runtimeSettings = options.runtimeSettings;
    this.providerOverrides = options.providerOverrides;
    this.baseProviderOverrides = options.providerOverrides;
    this.refreshTimeoutMs = providerRefreshDeadline(options.refreshTimeoutMs);
    this.diagnosticTimeoutMs = resolveDiagnosticTimeoutMs(
      options.diagnosticTimeoutMs,
      this.refreshTimeoutMs,
    );
    this.generation = this.createGeneration(
      this.buildRegistry(this.runtimeSettings, this.providerOverrides, {
        allowUnresolvedPluginExtends: true,
      }),
      this.providerOverrides,
    );
    this.providerClients = {
      ...this.extraClients,
    } as Record<AgentProvider, AgentClient>;
    for (const client of Object.values(this.providerClients)) this.ownedClients.add(client);
  }

  isProviderRefreshing(provider: AgentProvider): boolean {
    return (this.activeProviderLoads.get(provider) ?? 0) > 0;
  }

  getSnapshot(cwd?: string): ProviderSnapshot {
    const target = resolveProviderSnapshotTarget(cwd);
    return this.getSnapshotForTarget(target);
  }

  getCachedGlobalSnapshot(): ProviderSnapshot | undefined {
    return this.targets.get(GLOBAL_PROVIDER_SNAPSHOT_KEY)?.snapshot;
  }

  async refreshSnapshotForCwd(options: ProviderSnapshotRefreshOptions): Promise<void> {
    const snapshotCwd = resolveSnapshotCwd(options.cwd);
    const target = createWorkspaceSnapshotTarget(snapshotCwd);
    const providers = this.resolveRefreshProviders(options.providers);
    const providersToRefresh = providers ?? this.getProviderIds();
    await this.refreshProviders(target, providersToRefresh);
  }

  /**
   * The owner's Test succeeded with this key: gateway accounts latched on rejecting it ask their
   * gateway again now, so their status follows the Test instead of waiting for a restart.
   */
  gatewayKeyAccepted(test: { key: string; address: string; plainHttp: boolean }): void {
    this.refreshReopenedGateways(this.gatewaySource?.keyAccepted(test) ?? []);
  }

  /** The coordinator delivered this gateway account's key again: a cached rejection may retry. */
  gatewayKeyDelivered(accountId: string): void {
    if (this.gatewaySource?.keyDelivered(accountId)) this.refreshReopenedGateways([accountId]);
  }

  private refreshReopenedGateways(reopened: string[]): void {
    if (!reopened.length) return;
    void this.refreshSettingsSnapshot({ providers: reopened }).catch((error: unknown) => {
      this.logger.warn({ err: error }, "Failed to refresh gateway accounts after an accepted key");
    });
  }

  async refreshSettingsSnapshot(
    options: Omit<ProviderSnapshotRefreshOptions, "cwd"> = {},
  ): Promise<void> {
    const target = createGlobalSnapshotTarget();
    const homeCwd = target.snapshotCwd;
    const providers = this.resolveRefreshProviders(options.providers);
    const providersToRefresh = providers ?? this.getProviderIds();

    this.getOrCreateTarget(homeCwd);
    for (const catalogs of this.catalogs.values()) {
      for (const provider of providersToRefresh) {
        const catalog = catalogs.get(provider);
        if (catalog) catalogs.set(provider, { result: catalog.result, stale: true });
      }
    }
    // Refresh each known target: provider keys coalesce reads, while target-scoped
    // providers must discover again in their own execution context.
    await this.refreshProviders(target, providersToRefresh);
    await withFreshExecutableProbes(() =>
      Promise.all(
        [...this.targets.keys()]
          .filter((cwd) => cwd !== homeCwd)
          .map((cwd) => this.warmUp(createWorkspaceSnapshotTarget(cwd), providersToRefresh)),
      ),
    );
  }

  async warmUpSnapshotForCwd(options: ProviderSnapshotWarmUpOptions): Promise<void> {
    const target = resolveProviderSnapshotTarget(options.cwd);
    const snapshotCwd = target.snapshotCwd;
    const providers = this.resolveRefreshProviders(options.providers);
    if (options.providers && providers?.length === 0) {
      return;
    }

    const providersToWarm = this.resolveProvidersToWarm(snapshotCwd, providers);
    if (providersToWarm.length === 0) {
      return;
    }
    await this.warmUp(target, providersToWarm);
  }

  async refresh(options: ProviderSnapshotRefreshOptions): Promise<void> {
    await this.refreshSnapshotForCwd(options);
  }

  listRegisteredProviderIds(options?: { enabledOnly?: boolean }): AgentProvider[] {
    return this.getProviderIds().filter(
      (provider) => !options?.enabledOnly || this.generation.definitions[provider]?.enabled,
    );
  }

  hasProvider(provider: AgentProvider): boolean {
    return Object.prototype.hasOwnProperty.call(this.generation.definitions, provider);
  }

  isPluginProvider(provider: AgentProvider): boolean {
    return this.pluginProviders.has(provider);
  }

  supportsConfigRequiredProvider(provider: AgentProvider): boolean {
    return this.pluginProviders.definitions()[provider]?.requiresConfiguration === true;
  }

  getProviderLabel(provider: AgentProvider): string {
    return this.generation.definitions[provider]?.label ?? provider;
  }

  getProviderDefinition(provider: AgentProvider): ProviderDefinition | undefined {
    return this.generation.definitions[provider];
  }

  deviceLoginProviders(): string[] {
    return this.pluginProviders.deviceLoginProviders();
  }

  getAgentManagerProviderState(): AgentManagerProviderState {
    return this.createAgentManagerState(this.generation.definitions, this.providerClients);
  }

  private createAgentManagerState(
    definitions: Record<AgentProvider, ProviderDefinition>,
    providerClients: Record<AgentProvider, AgentClient>,
  ): AgentManagerProviderState {
    const providerDefinitions: AgentManagerProviderState["providerDefinitions"] = {};
    const clients: AgentManagerProviderState["clients"] = {};
    for (const [provider, definition] of Object.entries(definitions)) {
      providerDefinitions[provider] = {
        enabled: definition.enabled,
        configuredEnv: definition.configuration?.runtimeSettings?.env,
        derivedFromProviderId: definition.derivedFromProviderId,
        applyToolPolicy: definition.applyToolPolicy,
      };
      if (definition.enabled) {
        clients[provider] = this.ensureClient(provider, definition, providerClients);
      }
    }
    for (const [provider, client] of Object.entries(this.extraClients)) {
      if (client) {
        clients[provider] = client;
      }
    }
    return { providerDefinitions, clients };
  }

  /** Called after built-in and configured plugin startup has completed, including disabled plugins. */
  settlePluginProviders(): void {
    if (this.pluginProvidersSettled) return;
    this.pluginProvidersSettled = true;
    this.warnUnknownProviderOverrides();
  }

  private warnUnknownProviderOverrides(): void {
    if (!this.pluginProvidersSettled) return;
    for (const [provider, override] of Object.entries(this.providerOverrides ?? {})) {
      const unmatched = !override.removed && !this.generation.definitions[provider];
      if (unmatched) {
        this.logger.warn(
          { provider, ...(override.extends ? { extends: override.extends } : {}) },
          override.extends
            ? "Derived provider extends no registered provider"
            : "Provider override matches no registered provider",
        );
      }
    }
  }

  replacePluginProviders(
    registrations: readonly ProviderRegistration[],
  ): AgentManagerProviderState {
    for (const registration of registrations) {
      if (BUILTIN_PROVIDER_IDS.includes(registration.id) || this.extraClients[registration.id]) {
        throw new Error(`Plugin provider '${registration.id}' conflicts with a built-in provider`);
      }
    }
    const previousPlugins = this.pluginProviders.definitions();
    const clients = { ...this.providerClients };
    // Materialize fallible installed clients before retiring any plugin runtime.
    this.createAgentManagerState(this.generation.definitions, clients);
    this.pluginProviders.replace(registrations);
    const plugins = this.pluginProviders.definitions();
    const retiredProviders = Object.keys(previousPlugins).filter(
      (provider) =>
        previousPlugins[provider] !== plugins[provider] &&
        !this.providerOverrides?.[provider]?.extends,
    );
    const definitions = this.buildRegistry(this.runtimeSettings, this.providerOverrides, {
      allowUnresolvedPluginExtends: true,
    });
    const changed = new Set<AgentProvider>();
    for (const provider of new Set([...this.generation.order, ...Object.keys(definitions)])) {
      const before = this.generation.definitions[provider];
      const after = definitions[provider];
      const baseProviderId = after?.derivedFromProviderId;
      const registrationChanged =
        (previousPlugins[provider] !== plugins[provider] &&
          !this.providerOverrides?.[provider]?.extends) ||
        Boolean(baseProviderId && previousPlugins[baseProviderId] !== plugins[baseProviderId]);
      if (
        registrationChanged ||
        !before ||
        !after ||
        !isDeepStrictEqual(before.configuration, after.configuration)
      ) {
        changed.add(provider);
        delete clients[provider];
      } else {
        definitions[provider] = before;
      }
    }
    for (const client of Object.values(clients)) this.ownedClients.add(client);
    const generation = this.createGeneration(definitions, this.providerOverrides);
    const state = this.createAgentManagerState(definitions, clients);
    this.installGeneration(generation, clients, changed);
    return { ...state, retiredProviders };
  }

  private ensureClient(
    provider: AgentProvider,
    definition: ProviderDefinition,
    clients = this.providerClients,
  ): AgentClient {
    const existing = clients[provider];
    if (existing) {
      return existing;
    }
    const client = definition.createClient(this.logger);
    clients[provider] = client;
    this.ownedClients.add(client);
    return client;
  }

  /** Reads the original account's saved transcript even after it was disabled or removed. */
  async *readSessionHistory(
    handle: AgentPersistenceHandle,
    config: AgentSessionConfig,
  ): AsyncGenerator<AgentStreamEvent> {
    const override = this.providerOverrides?.[handle.provider];
    const overrides = { ...this.providerOverrides };
    if (override) overrides[handle.provider] = { ...override, removed: false };
    const registry = this.buildRegistry(this.runtimeSettings, overrides, {
      allowUnresolvedPluginExtends: true,
    });
    const definition = registry[handle.provider];
    if (!definition)
      throw new Error(
        "The original account configuration is missing. Restore it to recover this thread's history.",
      );
    // OpenCode resume applies permissions and close aborts the native session.
    // Refuse before creating a client until it has a passive history reader.
    let baseProvider = handle.provider;
    while (registry[baseProvider]?.derivedFromProviderId)
      baseProvider = registry[baseProvider]!.derivedFromProviderId!;
    if (baseProvider === "opencode")
      throw new Error(
        "Saved OpenCode history cannot be read safely while its provider is unavailable.",
      );
    const client = definition.createClient(this.logger);
    this.ownedClients.add(client);
    try {
      const session = await client.resumeSession(handle, config, undefined, { purpose: "history" });
      try {
        yield* session.streamHistory();
      } finally {
        await session.close();
      }
    } finally {
      await shutdownAgentClients([client], this.logger);
      this.ownedClients.delete(client);
    }
  }

  async listProviders(input: ProviderSnapshotReadOptions = {}): Promise<ProviderSnapshotEntry[]> {
    const target = resolveProviderSnapshotTarget(input.cwd);
    if (input.wait) {
      await this.warmUpSnapshotForCwd({ cwd: input.cwd, providers: input.providers });
    }
    const providerFilter = input.providers ? new Set(input.providers) : null;
    const snapshot = input.wait
      ? this.getOrCreateTarget(target.snapshotCwd).snapshot
      : this.getSnapshotForTarget(target, input.providers);
    const entries = snapshot.records.map(({ entry }) => entry);
    return providerFilter ? entries.filter((entry) => providerFilter.has(entry.provider)) : entries;
  }

  async getProvider(input: ProviderSnapshotProviderOptions): Promise<ProviderSnapshotEntry> {
    const entry = (await this.listProviders({ ...input, providers: [input.provider] })).find(
      (candidate) => candidate.provider === input.provider,
    );
    if (!entry) {
      throw new Error(`Provider ${input.provider} is not configured`);
    }
    return entry;
  }

  async validateAgentConfiguration(
    input: AgentConfigurationValidationInput,
  ): Promise<HubExecutionAgentValidationIssue[]> {
    if (!this.hasProvider(input.provider)) {
      return [
        {
          path: ["provider"],
          message: `Provider '${input.provider}' is not configured`,
        },
      ];
    }

    const provider = await this.getProvider({
      provider: input.provider,
      wait: true,
    });
    if (!provider.enabled) {
      return [{ path: ["provider"], message: `Provider '${input.provider}' is disabled` }];
    }
    if (provider.status !== "ready") {
      return [
        {
          path: ["provider"],
          message:
            provider.status === "error" && provider.error
              ? provider.error
              : `Provider '${input.provider}' is not available`,
        },
      ];
    }

    return validateAgentConfigurationAgainstProvider({
      input,
      provider,
    });
  }

  async listModels(input: ProviderSnapshotProviderOptions): Promise<AgentModelDefinition[]> {
    const entry = await this.getReadyProvider(input);
    return filterSelectableAgentModels(entry.models);
  }

  async listModes(input: ProviderSnapshotProviderOptions): Promise<AgentMode[]> {
    const entry = await this.getReadyProvider(input);
    return entry.modes ?? [];
  }

  async resolveDefaultModel(input: ResolveDefaultModelOptions): Promise<string | undefined> {
    try {
      const trimmed = input.requestedModel?.trim();
      if (trimmed) {
        return trimmed;
      }
      const models = await this.listModels({
        provider: input.provider,
        cwd: input.cwd ? expandTilde(input.cwd) : undefined,
        wait: true,
      });
      const preferred = models.find((model) => model.isDefault) ?? models[0];
      return preferred?.id;
    } catch (error) {
      this.logger.warn({ err: error, provider: input.provider }, "Failed to resolve default model");
      return undefined;
    }
  }

  async resolveCreateConfig(
    input: ResolveProviderCreateConfigOptions,
  ): Promise<ResolvedProviderCreateConfig> {
    const entry = await this.getReadyProvider({
      cwd: input.cwd,
      provider: input.provider,
      wait: true,
    });
    const definition = this.requireProvider(input.provider);
    const parent = input.parent
      ? this.parentForTarget(this.resolveParent(input.parent), input.provider, entry.modes)
      : null;
    return definition.resolveCreateConfig({
      provider: input.provider,
      requestedMode: input.requestedMode,
      featureValues: input.featureValues,
      parent,
      unattended: input.unattended || parent?.isUnattended === true,
      availableModes: entry.modes ?? [],
    });
  }

  async getProviderDiagnostic(provider: AgentProvider): Promise<ProviderDiagnosticResult> {
    const definition = this.generation.definitions[provider];
    if (!definition) {
      return {
        provider,
        diagnostic: formatProviderDiagnostic(provider, [
          { label: "Error", value: `Provider ${provider} is not configured` },
        ]),
      };
    }

    const baseDiagnosticPromise = withFreshExecutableProbes(() =>
      this.getBaseProviderDiagnostic(provider, definition),
    );
    const snapshotEntryPromise = this.refreshDiagnosticSnapshotEntry(provider);
    const [baseDiagnostic, entry] = await Promise.all([
      baseDiagnosticPromise,
      snapshotEntryPromise,
    ]);

    const modelCount = entry.status === "ready" ? String(entry.models?.length ?? 0) : "—";
    const status = formatProviderStatus(entry);
    const diagnostic = `${baseDiagnostic}\n  Models: ${modelCount}\n  Status: ${status}`;
    return { provider, diagnostic };
  }

  applyMutableProviderConfig(
    mutableProviders: MutableDaemonConfig["providers"] | undefined,
    options: ApplyMutableProviderConfigOptions = {},
  ): AgentManagerProviderState {
    const prepared = this.prepareMutableProviderConfig(mutableProviders, options);
    prepared.commit();
    return prepared.agentManagerState;
  }

  prepareMutableProviderConfig(
    mutableProviders: MutableDaemonConfig["providers"] | undefined,
    options: ApplyMutableProviderConfigOptions = {},
  ): PreparedMutableProviderConfig {
    const baseProviderOverrides = options.replace
      ? undefined
      : omitProviderOverrides(this.baseProviderOverrides, options.removeProviders ?? []);
    const runtimeSettings = options.replace ? undefined : this.runtimeSettings;
    const providerOverrides = applyMutableProviderConfigToOverrides(
      baseProviderOverrides,
      mutableProviders,
    );
    const preservedUnresolvedPluginExtends = new Set<string>();
    for (const [providerId, override] of Object.entries(providerOverrides ?? {})) {
      const existing = this.providerOverrides?.[providerId];
      if (
        override.extends &&
        existing?.extends === override.extends &&
        !this.generation.definitions[providerId]
      ) {
        preservedUnresolvedPluginExtends.add(providerId);
      }
    }
    const definitions = this.buildRegistry(runtimeSettings, providerOverrides, {
      allowUnresolvedPluginExtends: preservedUnresolvedPluginExtends,
    });
    const changed = new Set<AgentProvider>();
    const clients = { ...this.providerClients };
    for (const provider of new Set([...this.generation.order, ...Object.keys(definitions)])) {
      const before = this.generation.definitions[provider];
      const after = definitions[provider];
      if (!before || !after || !isDeepStrictEqual(before.configuration, after.configuration)) {
        changed.add(provider);
        delete clients[provider];
      } else {
        definitions[provider] = before;
        // Switching a found sign-in on or off from no choice keeps its configuration but changes
        // how its check is published, so it is checked again.
        if (
          this.signInKind(provider, this.providerOverrides) !==
          this.signInKind(provider, providerOverrides)
        )
          changed.add(provider);
      }
    }
    Object.assign(clients, this.extraClients);
    const generation = this.createGeneration(definitions, providerOverrides);
    const agentManagerState = this.createAgentManagerState(definitions, clients);
    return {
      agentManagerState,
      commit: () => {
        this.baseProviderOverrides = baseProviderOverrides;
        this.runtimeSettings = runtimeSettings;
        this.providerOverrides = providerOverrides;
        this.installGeneration(generation, clients, changed);
      },
    };
  }

  private installGeneration(
    generation: RegistryGeneration,
    clients: Record<AgentProvider, AgentClient>,
    changed: ReadonlySet<AgentProvider>,
  ): void {
    for (const provider of changed) {
      this.generation.providerStates.get(provider)?.discoveryLimit.clearQueue();
      this.availabilityChecks.delete(provider);
      this.failedSignInRechecks.delete(provider);
    }
    this.generation = generation;
    this.providerClients = clients;
    this.warnUnknownProviderOverrides();
    for (const [key, catalogs] of this.catalogs) {
      for (const provider of changed) catalogs.delete(provider);
      if (catalogs.size === 0) this.catalogs.delete(key);
    }
    for (const target of this.targets.values()) {
      for (const provider of changed) target.bindings.delete(provider);
    }
    this.publishTargets(this.targets.keys());
    const providers = [...changed].filter((provider) => generation.definitions[provider]);
    if (providers.length === 0) return;
    for (const cwd of this.targets.keys()) {
      void this.warmUp(
        resolveProviderSnapshotTarget(cwd === GLOBAL_PROVIDER_SNAPSHOT_KEY ? undefined : cwd),
        providers,
      );
    }
  }

  setRefreshTimeoutMs(refreshTimeoutMs: number | undefined): void {
    this.refreshTimeoutMs = providerRefreshDeadline(refreshTimeoutMs);
    this.diagnosticTimeoutMs = resolveDiagnosticTimeoutMs(undefined, this.refreshTimeoutMs);
  }

  on(event: "change", listener: ProviderSnapshotChangeListener): this {
    this.events.on(event, listener);
    return this;
  }

  off(event: "change", listener: ProviderSnapshotChangeListener): this {
    this.events.off(event, listener);
    return this;
  }

  async shutdown(): Promise<void> {
    this.destroyed = true;
    this.cliUpdateChecks.abort();
    for (const state of this.generation.providerStates.values()) state.discoveryLimit.clearQueue();
    // Materialize a client per enabled provider so provider-owned resources
    // (background processes, sockets, etc.) get a chance to release even when
    // a given provider hasn't been touched yet during this daemon's lifetime.
    this.getAgentManagerProviderState();
    await shutdownAgentClients(this.ownedClients, this.logger);
  }

  destroy(): void {
    this.destroyed = true;
    this.cliUpdateChecks.abort();
    for (const state of this.generation.providerStates.values()) state.discoveryLimit.clearQueue();
    this.catalogs.clear();
    this.targets.clear();
    this.events.removeAllListeners();
  }

  private buildRegistry(
    runtimeSettings: AgentProviderRuntimeSettingsMap | undefined,
    providerOverrides: Record<string, ProviderOverride> | undefined,
    options?: { allowUnresolvedPluginExtends?: boolean | ReadonlySet<string> },
  ): Record<AgentProvider, ProviderDefinition> {
    const registry = buildProviderRegistry(this.logger, {
      runtimeSettings,
      providerOverrides,
      pluginProviders: this.pluginProviders.definitions(),
      ...(options?.allowUnresolvedPluginExtends !== undefined
        ? { allowUnresolvedPluginExtends: options.allowUnresolvedPluginExtends }
        : {}),
      workspaceGitService: this.workspaceGitService,
      managedProcesses: this.managedProcesses,
      openCodeBridge: this.openCodeBridge,
      sessionHost: this.sessionHost,
      resolveFactoryManagedCodexAccount: this.resolveFactoryManagedCodexAccount,
      hostKeys: this.hostKeys,
      gatewayAccountsRoot: this.gatewayAccountsRoot,
      gatewaySource: this.gatewaySource,
      paseoHome: this.paseoHome,
      isDev: this.isDev,
    });

    for (const [provider, client] of Object.entries(this.extraClients) as Array<
      [AgentProvider, AgentClient]
    >) {
      const definition = registry[provider];
      if (!definition) continue;
      registry[provider] = {
        ...definition,
        createClient: () => client,
        resolveCreateConfig:
          client.resolveCreateConfig?.bind(client) ?? definition.resolveCreateConfig,
        isCreateConfigUnattended:
          client.isCreateConfigUnattended?.bind(client) ?? definition.isCreateConfigUnattended,
        fetchCatalog: (fetchOptions, _client, context) =>
          client.fetchCatalog(fetchOptions, context),
      };
    }

    return registry;
  }

  /** Follows derived providers to the one they are built on: an account's provider type. */
  private baseProviderOf(provider: AgentProvider): AgentProvider {
    const { definitions } = this.generation;
    const visited = new Set<AgentProvider>();
    let current = provider;
    while (definitions[current]?.derivedFromProviderId && !visited.has(current)) {
      visited.add(current);
      current = definitions[current]!.derivedFromProviderId!;
    }
    return current;
  }

  /**
   * Two accounts of one provider type share its permission modes, so a new thread on another
   * account inherits its parent's mode as it would on the parent's own account. A mode the
   * target account does not offer is not carried over.
   */
  private parentForTarget(
    parent: AgentCreateConfigParent,
    target: AgentProvider,
    modes: readonly AgentMode[] | undefined,
  ): AgentCreateConfigParent {
    if (parent.provider === target) return parent;
    if (this.baseProviderOf(parent.provider) !== this.baseProviderOf(target)) return parent;
    // No reported modes says nothing about this one: inherit it rather than fall to the
    // provider's default, which can be looser than the parent's mode.
    if (modes?.length && !modes.some((mode) => mode.id === parent.modeId)) return parent;
    return { ...parent, provider: target };
  }

  private resolveParent(parent: ManagedAgent): AgentCreateConfigParent {
    const definition = this.requireProvider(parent.provider);
    return {
      provider: parent.provider,
      modeId: parent.currentModeId,
      isUnattended: definition.isCreateConfigUnattended({
        modeId: parent.currentModeId,
        config: parent.config,
        features: parent.features,
        availableModes: parent.availableModes ?? definition.modes ?? [],
      }),
    };
  }

  private getSnapshotForTarget(
    target: ProviderSnapshotTarget,
    providers?: AgentProvider[],
  ): ProviderSnapshot {
    const providersToWarm = this.resolveProvidersToWarm(target.snapshotCwd, providers);
    if (providersToWarm.length > 0) {
      void this.warmUp(target, providersToWarm);
    }
    return this.getOrCreateTarget(target.snapshotCwd).snapshot;
  }

  private async getReadyProvider(
    input: ProviderSnapshotProviderOptions,
  ): Promise<ProviderSnapshotEntry> {
    const entry = await this.getProvider(input);
    if (!entry.enabled) {
      throw new Error(`Provider '${entry.provider}' is disabled`);
    }
    if (entry.status === "ready") {
      return entry;
    }
    if (entry.status === "error") {
      throw new Error(entry.error ?? `Failed to load provider '${entry.provider}'`);
    }
    throw new Error(`Provider '${entry.provider}' is not available`);
  }

  /**
   * Providers nothing may read or use: switched off in the daemon's config, or a provider's own
   * sign-in nobody chose that this daemon does not report ready. Usage readers and plugin usage
   * sources consult this one list.
   */
  providersOutOfUse(): AgentProvider[] {
    const off = new Set(
      Object.entries(this.providerOverrides ?? {}).flatMap(([provider, override]) =>
        override.enabled === false ? [provider] : [],
      ),
    );
    const global = this.targets.get(GLOBAL_PROVIDER_SNAPSHOT_KEY)?.snapshot.records;
    for (const provider of this.generation.order) {
      const entry = global?.find((record) => record.entry.provider === provider)?.entry;
      const settled = entry && entry.status !== "loading";
      if (settled) this.recheckFailedFoundSignIn(provider, entry);
      const state = accountState({
        choice: this.providerOverrides?.[provider]?.enabled,
        kind: this.foundKind(provider) ? "found" : "added",
        signedIn: settled
          ? entry.status === "ready" && entry.enabled
          : this.foundAvailability(provider),
      });
      if (state !== "on") off.add(provider);
    }
    return [...off].sort();
  }

  /**
   * A found sign-in nobody chose whose settled check failed (a timeout, or a Host that could not
   * read the credential) has no answer yet. Its catalogue is checked again 1, 5, then every 15
   * minutes after the failure was seen, each delay counted from when the last attempt finished,
   * for as long as the checks keep failing. A definite sign-out stays settled.
   */
  private recheckFailedFoundSignIn(provider: AgentProvider, entry: ProviderSnapshotEntry): void {
    if (entry.detected !== "check-failed" || this.foundKind(provider) !== "found-only") {
      this.failedSignInRechecks.delete(provider);
      return;
    }
    const known = this.failedSignInRechecks.get(provider);
    if (!known) {
      this.failedSignInRechecks.set(provider, {
        retryAt: Date.now() + retryDelay(0),
        attempts: 0,
        running: false,
      });
      return;
    }
    if (known.running || this.destroyed || Date.now() < known.retryAt) return;
    known.running = true;
    known.attempts += 1;
    void this.refreshSettingsSnapshot({ providers: [provider] })
      .catch((error: unknown) => {
        this.logger.warn({ err: error, provider }, "Found sign-in recheck failed");
      })
      .finally(() => {
        // Scheduled whatever the attempt published: a repeated failure may leave the same entry.
        known.running = false;
        known.retryAt = Date.now() + retryDelay(known.attempts);
      });
  }

  /**
   * For usage paths that never ask for a catalogue (the background sampler with no client open):
   * whether a found sign-in nobody chose answers its availability check, which for Claude asks
   * whether it is signed in. Only that check runs, once per provider and configuration, never a
   * catalogue. Undefined until it has answered; a settled snapshot entry takes precedence.
   */
  private foundAvailability(provider: AgentProvider): boolean | undefined {
    if (this.foundKind(provider) !== "found-only") return undefined;
    const known = this.availabilityChecks.get(provider);
    if (typeof known === "boolean") return known;
    // A check that could not finish is unknown, and is retried after 1, 5, then every 15 minutes.
    if (known && !("retryAt" in known)) return undefined;
    if (known && Date.now() < known.retryAt) return undefined;
    const failures = known?.failures ?? 0;
    const definition = this.generation.definitions[provider];
    if (!definition?.enabled) return undefined;
    const client = this.ensureClient(provider, definition);
    const run = async (): Promise<void> => {
      let answer: boolean | { retryAt: number; failures: number };
      try {
        answer = await withTimeout(
          client.isAvailable(undefined, createFetchCatalogOptions({ scope: "global" }, false)),
          this.refreshTimeoutMs,
          `Timed out checking ${provider}`,
        );
      } catch (error) {
        // Signed out is an answer; a timeout or failed check is not, so it is tried again later.
        const delay = retryDelay(failures);
        answer =
          detectionOf(error) === "signed-out"
            ? false
            : { retryAt: Date.now() + delay, failures: failures + 1 };
      }
      // A configuration change since the check began discards its answer.
      if (this.availabilityChecks.get(provider) === check)
        this.availabilityChecks.set(provider, answer);
    };
    // Registered before the provider is asked, so even an immediate throw lands in run's catch.
    const check = Promise.resolve().then(run);
    this.availabilityChecks.set(provider, check);
    return undefined;
  }

  // Only an explicit sign-in requirement establishes that a plugin CLI is installed.
  // Missing executables and ordinary plugin failures keep their existing behavior.
  private foundKind(
    provider: AgentProvider,
    overrides: Record<string, ProviderOverride> | undefined = this.providerOverrides,
    detection?: ProviderDetection,
  ): FoundKind | null {
    if (this.pluginProviders.has(provider) && detection !== "signed-out") return null;
    return this.signInKind(provider, overrides);
  }

  /** A provider's own sign-in on an installation daemon, and whether the owner chose it. */
  private signInKind(
    provider: AgentProvider,
    overrides: Record<string, ProviderOverride> | undefined,
  ): FoundKind | null {
    const override = overrides?.[provider];
    if (
      !this.isInstallation() ||
      !(BUILTIN_PROVIDER_IDS.includes(provider) || this.pluginProviders.has(provider)) ||
      !isFoundAccount(provider, override)
    )
      return null;
    return override?.enabled === undefined ? "found-only" : "chosen";
  }

  private requireProvider(provider: AgentProvider): ProviderDefinition {
    const definition = this.generation.definitions[provider];
    if (!definition) {
      throw new Error(`Provider ${provider} is not configured`);
    }
    return definition;
  }

  private async refreshDiagnosticSnapshotEntry(
    provider: AgentProvider,
  ): Promise<ProviderSnapshotEntry> {
    try {
      const target = createGlobalSnapshotTarget();
      await this.refreshProviders(target, [provider]);
      return await this.getProvider({ provider, wait: false });
    } catch (error) {
      return {
        ...this.generation.providerStates.get(provider)!.initial.entry,
        status: "error",
        error: toErrorMessage(error),
      };
    }
  }

  private async getBaseProviderDiagnostic(
    provider: AgentProvider,
    definition: ProviderDefinition,
  ): Promise<string> {
    try {
      const client = this.ensureClient(provider, definition);
      if (client.getDiagnostic) {
        return (
          await withTimeout(
            client.getDiagnostic(),
            this.diagnosticTimeoutMs,
            `Timed out collecting ${definition.label ?? provider} diagnostic after ${
              this.diagnosticTimeoutMs
            }ms`,
          )
        ).diagnostic;
      }
      return formatProviderDiagnostic(definition.label ?? provider, [
        { label: "Diagnostic", value: "No diagnostic available" },
      ]);
    } catch (error) {
      return formatProviderDiagnosticError(definition.label ?? provider, error);
    }
  }

  private resolveAccountsMetadata(
    definition: ProviderDefinition,
    definitions: Record<AgentProvider, ProviderDefinition>,
  ) {
    const raw =
      definition.accounts ??
      (definition.derivedFromProviderId
        ? definitions[definition.derivedFromProviderId]?.accounts
        : undefined);
    return toProviderAccountMetadata(raw);
  }

  private createGeneration(
    definitions: Record<AgentProvider, ProviderDefinition>,
    overrides: Record<string, ProviderOverride> | undefined,
  ): RegistryGeneration {
    const order = Object.keys(definitions).sort(
      (left, right) =>
        (overrides?.[left]?.order ?? Number.MAX_SAFE_INTEGER) -
        (overrides?.[right]?.order ?? Number.MAX_SAFE_INTEGER),
    );
    const providerStates = new Map<
      AgentProvider,
      { initial: ProviderSnapshotRecord; discoveryLimit: LimitFunction; foundOnly: boolean }
    >();
    for (const provider of order) {
      const definition = definitions[provider]!;
      const previous = this.generation?.providerStates.get(provider);
      // A found sign-in nobody chose is off until its first check says it is ready.
      const foundOnly = this.foundKind(provider, overrides) === "found-only";
      if (
        this.generation?.definitions[provider] === definition &&
        previous?.foundOnly === foundOnly
      ) {
        providerStates.set(provider, previous);
        continue;
      }
      const custom =
        this.pluginProviders.has(provider) ||
        (!BUILTIN_PROVIDER_IDS.includes(provider) && !!overrides?.[provider]?.extends);
      const accounts = this.resolveAccountsMetadata(definition, definitions);
      providerStates.set(provider, {
        discoveryLimit: previous?.discoveryLimit ?? pLimit({ concurrency: 4, rejectOnClear: true }),
        initial: identifyEntry({
          provider,
          status: definition.enabled ? "loading" : "unavailable",
          enabled: definition.enabled && !foundOnly,
          source: custom ? "custom" : "builtin",
          label: definition.label,
          description: definition.description,
          iconSvg: definition.iconSvg,
          defaultModeId: definition.defaultModeId ?? null,
          ...(accounts ? { accounts } : {}),
        }),
        foundOnly,
      });
    }
    return { definitions, order, providerStates };
  }

  private async warmUp(target: ProviderSnapshotTarget, providers?: AgentProvider[]): Promise<void> {
    const providersToRefresh = providers ?? this.getProviderIds();

    await this.loadProviders({
      snapshotCwd: target.snapshotCwd,
      catalogScope: target.catalogScope,
      providers: providersToRefresh,
      force: false,
    });
  }

  private async refreshProviders(
    target: ProviderSnapshotTarget,
    providers: AgentProvider[],
  ): Promise<void> {
    await this.loadProviders({
      snapshotCwd: target.snapshotCwd,
      catalogScope: target.catalogScope,
      providers,
      force: true,
    });
  }

  private resolveProvidersToWarm(cwd: string, providers?: AgentProvider[]): AgentProvider[] {
    this.getOrCreateTarget(cwd);
    // Identity is provider-owned and may change without a daemon config reload.
    return providers ?? this.getProviderIds();
  }

  private async loadProviders(options: ProviderLoadOptions): Promise<void> {
    await Promise.allSettled(
      options.providers.map((provider) => this.loadProvider({ ...options, provider })),
    );
  }

  private loadProvider(options: ProviderLoadOptions & { provider: AgentProvider }): Promise<void> {
    if (this.destroyed || !this.generation.definitions[options.provider]) return Promise.resolve();
    const { bindings } = this.getOrCreateTarget(options.snapshotCwd);
    const binding: CatalogBinding = {
      key: bindings.get(options.provider)?.key,
      failure: bindings.get(options.provider)?.failure,
      force: options.force || bindings.get(options.provider)?.force === true,
      promise: Promise.resolve(),
    };
    bindings.set(options.provider, binding);
    this.activeProviderLoads.set(
      options.provider,
      (this.activeProviderLoads.get(options.provider) ?? 0) + 1,
    );
    const discover = () => this.resolveCatalog({ ...options, force: binding.force }, binding);
    binding.promise = (binding.force ? withFreshExecutableProbes(discover) : discover()).finally(
      () => {
        const remaining = (this.activeProviderLoads.get(options.provider) ?? 1) - 1;
        if (remaining > 0) this.activeProviderLoads.set(options.provider, remaining);
        else this.activeProviderLoads.delete(options.provider);
      },
    );
    return binding.promise;
  }

  private async resolveCatalog(
    options: ProviderLoadOptions & { provider: AgentProvider },
    binding: CatalogBinding,
  ): Promise<void> {
    const { provider, snapshotCwd, force } = options;
    const definition = this.generation.definitions[provider]!;
    const initial = this.generation.providerStates.get(provider)!.initial.entry;
    this.getOrCreateTarget(snapshotCwd);
    if (!definition.enabled) return;
    const currentBinding = () => this.targets.get(snapshotCwd)?.bindings.get(provider);
    const client = this.ensureClient(provider, definition);
    const catalogOptions = createFetchCatalogOptions(options.catalogScope, force);
    let key: string;
    try {
      const sharedKey = client.getCatalogCacheKey
        ? await withTimeout(
            client.getCatalogCacheKey(catalogOptions),
            this.refreshTimeoutMs,
            `Timed out resolving ${provider} catalogue key`,
          )
        : await Promise.resolve(undefined);
      key = JSON.stringify(
        sharedKey === undefined ? ["target", snapshotCwd] : ["provider", sharedKey],
      );
    } catch (error) {
      if (currentBinding() !== binding) return currentBinding()?.promise;
      binding.force = false;
      binding.key = undefined;
      binding.failure = identifyEntry(
        keyFailureEntry(
          this.generation.providerStates.get(provider)!.initial.entry,
          this.foundKind(provider, this.providerOverrides, detectionOf(error)),
          error,
        ),
      );
      this.publishTargets([snapshotCwd]);
      return;
    }
    // Only the latest key resolution for this target may bind it to a catalogue.
    if (currentBinding() !== binding) return currentBinding()?.promise;
    binding.force = false;
    binding.key = key;
    binding.failure = undefined;
    let catalogs = this.catalogs.get(key);
    if (!catalogs) {
      catalogs = new Map();
      this.catalogs.set(key, catalogs);
    }
    let catalog = catalogs.get(provider);
    if (!catalog) {
      catalog = {};
      catalogs.set(provider, catalog);
    }
    this.publishTargets([snapshotCwd]);
    const cachedEntry = catalog.result?.entry;
    const hostGrantExpired =
      cachedEntry?.hostCredentialUnavailable &&
      cachedEntry.hostGrantExpiresAt !== undefined &&
      cachedEntry.hostGrantExpiresAt <= Date.now();
    if (!force && (catalog.load || (cachedEntry && !catalog.stale && !hostGrantExpired)))
      return catalog.load;
    catalog.stale = false;

    const current = catalog;
    const isCurrent = (): boolean =>
      !this.destroyed && this.catalogs.get(key)?.get(provider) === current && current.load === load;
    const show = (entry: ProviderSnapshotEntry): ProviderSnapshotRecord => {
      const record = identifyEntry(structuredClone(entry));
      current.result = record;
      const boundTargets = [...this.targets].flatMap(([cwd, target]) =>
        target.bindings.get(provider)?.key === key ? [cwd] : [],
      );
      this.publishTargets(boundTargets);
      return record;
    };
    let shown: ProviderSnapshotRecord | undefined;
    const load = this.generation.providerStates
      .get(provider)!
      .discoveryLimit(() => {
        if (!isCurrent()) return;
        return this.refreshProvider({
          catalogOptions,
          provider,
          definition,
          initial,
          client,
          publish: (entry) => {
            if (!isCurrent()) return false;
            shown = show(entry);
            return true;
          },
          // The load has ended by now, so only a result nothing has replaced may still change.
          addCliUpdate: (cliUpdate) => {
            if (shown && current.result === shown) shown = show({ ...shown.entry, cliUpdate });
          },
        });
      })
      .finally(() => {
        if (current.load === load) current.load = undefined;
      });
    current.load = load;
    return load;
  }

  private async refreshProvider(options: {
    catalogOptions: FetchCatalogOptions;
    provider: AgentProvider;
    definition: ProviderDefinition;
    initial: ProviderSnapshotEntry;
    client: AgentClient;
    publish: (entry: ProviderSnapshotEntry) => boolean;
    addCliUpdate: (cliUpdate: NonNullable<ProviderSnapshotEntry["cliUpdate"]>) => void;
  }): Promise<void> {
    const {
      catalogOptions,
      provider,
      definition,
      initial: base,
      client,
      publish: setEntry,
      addCliUpdate,
    } = options;

    const found = this.foundKind(provider);
    // A found sign-in nobody chose that cannot be used is not there: off, and never an error.
    const notThere = (detected: ProviderDetection, host: Partial<ProviderSnapshotEntry> = {}) =>
      setEntry({ ...base, status: "unavailable", enabled: false, detected, ...host });
    try {
      const catalog = await runProviderRefreshWithDeadline({
        label: definition.label,
        timeoutMs: this.refreshTimeoutMs,
        operation: async (context) => {
          const available = await context.runActivity("availability", () =>
            raceProviderRefreshAbort(
              context.signal,
              client.isAvailable(context.signal, catalogOptions),
            ),
          );
          if (!available) {
            // A reason with a code (a gateway key missing on this host) is the entry's error.
            const reason = await client.unavailableReason?.();
            if (reason) throw reason;
            return null;
          }

          return await definition.fetchCatalog(catalogOptions, client, context);
        },
      });
      if (!catalog) {
        if (found === "found-only") notThere("missing");
        else
          setEntry({
            ...base,
            status: "unavailable",
            enabled: true,
            ...(found ? { detected: "missing" as const } : {}),
          });
        return;
      }

      const models = normalizeAgentModelCatalog(catalog.models);
      if (models.length !== catalog.models.length) {
        this.logger.warn(
          { provider, discardedRows: catalog.models.length - models.length },
          "Provider catalog contains repeated model IDs; retaining the first definition",
        );
      }
      // The account works without this answer, so a slow or hanging CLI may delay it only briefly.
      const updateCheck = this.resolveHarnessUpdate(
        provider,
        definition.label,
        catalog.cliUpdate,
        catalogOptions.force,
      ).catch((error: unknown) => {
        this.logger.debug({ err: error, provider }, "Failed to check for a newer provider CLI");
        return undefined;
      });
      const checked = await settledWithin(updateCheck, CLI_UPDATE_GRACE_MS);
      setEntry({
        ...base,
        defaultModeId:
          catalog.defaultModeId === undefined ? base.defaultModeId : catalog.defaultModeId,
        status: "ready",
        enabled: true,
        models,
        modes: catalog.modes,
        cliUpdate: checked?.value,
        fetchedAt: new Date().toISOString(),
      });
      if (!checked) {
        void updateCheck.then((cliUpdate) => cliUpdate && addCliUpdate(cliUpdate));
      }
    } catch (error) {
      // Kept on a found sign-in too, so the grant's expiry rechecks it (resolveCatalog).
      const host = hostCredentialFields(error);
      const detected = detectionOf(error);
      const signIn = this.foundKind(provider, this.providerOverrides, detected);
      if (signIn === "found-only") {
        notThere(detected, host);
        return;
      }
      const emitted = setEntry({
        ...base,
        status: "error",
        enabled: true,
        error: toErrorMessage(error),
        ...(signIn ? { detected } : {}),
        ...providerFailureDetail(error),
        ...host,
      });
      if (emitted) {
        this.logger.warn(
          { err: error, provider, target: catalogOptions },
          "Failed to refresh provider snapshot",
        );
      }
    }
  }

  private async resolveHarnessUpdate(
    provider: AgentProvider,
    cliLabel: string,
    existing: ProviderSnapshotEntry["cliUpdate"],
    force?: boolean,
  ): Promise<ProviderSnapshotEntry["cliUpdate"]> {
    if (existing) return existing;
    const providerOverride = this.providerOverrides?.[provider];
    const providerType = providerOverride?.extends ?? provider;
    const runtimeForHarness =
      this.runtimeSettings?.[provider] ?? this.runtimeSettings?.[providerType];
    const rawCommand = runtimeForHarness?.command ?? providerOverride?.command;
    const env = runtimeForHarness?.env ?? providerOverride?.env;
    let commandOverride: string | undefined;
    let commandArgs: string[] | undefined;
    if (Array.isArray(rawCommand)) {
      commandOverride = rawCommand[0];
      commandArgs = rawCommand.slice(1);
    } else if (rawCommand?.mode === "replace") {
      commandOverride = rawCommand.argv[0];
      commandArgs = rawCommand.argv.slice(1);
    }
    return checkProviderHarnessUpdate({
      providerType,
      cliLabel,
      commandOverride,
      commandArgs,
      env,
      force,
      signal: this.cliUpdateChecks.signal,
    });
  }

  private publishTargets(cwds: Iterable<string>): void {
    if (this.destroyed) return;
    const transitions: ProviderSnapshotTransition[] = [];
    for (const cwd of cwds) {
      const target = this.targets.get(cwd)!;
      const records = this.generation.order.map((provider) => {
        const binding = target.bindings.get(provider);
        const result = binding?.key
          ? this.catalogs.get(binding.key)?.get(provider)?.result
          : undefined;
        return binding?.failure ?? result ?? this.generation.providerStates.get(provider)!.initial;
      });
      const previous = target.snapshot;
      if (sameSnapshotRecords(previous.records, records)) continue;
      const current = { cwd, records };
      target.snapshot = current;
      transitions.push({ previous, current });
    }
    for (const transition of transitions) {
      for (const listener of this.events.listeners("change")) {
        try {
          listener(transition);
        } catch (error) {
          this.logger.error(
            { err: error, cwd: transition.current.cwd },
            "Provider snapshot subscriber failed",
          );
        }
      }
    }
  }

  private getOrCreateTarget(cwd: string): Target {
    let target = this.targets.get(cwd);
    if (!target) {
      target = {
        bindings: new Map(),
        snapshot: {
          cwd,
          records: this.generation.order.map(
            (provider) => this.generation.providerStates.get(provider)!.initial,
          ),
        },
      };
      this.targets.set(cwd, target);
    }
    return target;
  }

  private getProviderIds(): AgentProvider[] {
    return [...this.generation.order];
  }

  private resolveRefreshProviders(providers?: AgentProvider[]): AgentProvider[] | undefined {
    if (!providers || providers.length === 0) {
      return undefined;
    }

    const providerIds = new Set(this.getProviderIds());
    return Array.from(new Set(providers)).filter((provider) => providerIds.has(provider));
  }
}

export function resolveSnapshotCwd(cwd?: string | null): string {
  const trimmed = cwd?.trim();
  if (!trimmed) {
    return homedir();
  }
  let expanded =
    trimmed === "~" || trimmed.startsWith("~/") ? `${homedir()}${trimmed.slice(1)}` : trimmed;
  if (process.platform === "win32" && /^[A-Za-z]:$/.test(expanded)) {
    expanded = `${expanded}\\`;
  }
  let resolved = resolve(expanded);
  if (process.platform === "win32" && /^[A-Za-z]:$/.test(resolved)) {
    resolved = `${resolved}\\`;
  }
  return resolved;
}

function resolveProviderSnapshotTarget(cwd?: string | null): ProviderSnapshotTarget {
  const trimmed = cwd?.trim();
  if (!trimmed) {
    return createGlobalSnapshotTarget();
  }
  return createWorkspaceSnapshotTarget(resolveSnapshotCwd(trimmed));
}

function createGlobalSnapshotTarget(): ProviderSnapshotTarget {
  return {
    snapshotCwd: GLOBAL_PROVIDER_SNAPSHOT_KEY,
    catalogScope: { scope: "global" },
  };
}

function createWorkspaceSnapshotTarget(cwd: string): ProviderSnapshotTarget {
  const snapshotCwd = resolveSnapshotCwd(cwd);
  return {
    snapshotCwd,
    catalogScope: { scope: "workspace", cwd: snapshotCwd },
  };
}

function createFetchCatalogOptions(
  scope: ProviderCatalogScope,
  force: boolean,
): FetchCatalogOptions {
  return scope.scope === "global"
    ? { scope: "global", force }
    : { scope: "workspace", cwd: scope.cwd, force };
}

export function isGlobalProviderSnapshotKey(cwd: string): boolean {
  return cwd === GLOBAL_PROVIDER_SNAPSHOT_KEY;
}

function identifyEntry(entry: ProviderSnapshotEntry): ProviderSnapshotRecord {
  const { fetchedAt: _fetchedAt, ...content } = entry;
  const contentHash = createHash("sha256")
    .update(JSON.stringify(["paseo.provider-result/1", content]))
    .digest("base64url");
  return { entry, contentHash };
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === "string" && error) {
    return error;
  }
  return "Unknown error";
}

function formatProviderStatus(entry: ProviderSnapshotEntry): string {
  if (entry.status === "ready") return "Ready";
  if (entry.status === "error") return `Error: ${entry.error ?? "Unknown error"}`;
  if (entry.status === "unavailable") return "Unavailable";
  return "Loading";
}

export function sameSnapshotRecords(
  previous: readonly ProviderSnapshotRecord[],
  current: readonly ProviderSnapshotRecord[],
): boolean {
  return (
    previous.length === current.length &&
    previous.every((before, index) => {
      const after = current[index]!;
      return (
        before === after ||
        (before.entry.provider === after.entry.provider &&
          before.contentHash === after.contentHash &&
          before.entry.fetchedAt === after.entry.fetchedAt)
      );
    })
  );
}

/** The Host credential diagnosis a failed Claude check carries, if any. */
function hostCredentialFields(error: unknown): Partial<ProviderSnapshotEntry> {
  if (!(error instanceof ClaudeAuthenticationError) || error.code !== "HOST_CREDENTIAL_UNAVAILABLE")
    return {};
  const hostGrantExpiresAt = error.hostGrantExpiresAt;
  if (hostGrantExpiresAt === undefined) return {};
  return {
    hostCredentialUnavailable: true,
    hostGrantExpiresAt,
    fetchedAt: new Date().toISOString(),
  };
}

/** A failed key resolution follows the found-sign-in rule like any other failed check. */
function keyFailureEntry(
  initial: ProviderSnapshotEntry,
  found: FoundKind | null,
  error: unknown,
): ProviderSnapshotEntry {
  return found === "found-only"
    ? { ...initial, status: "unavailable", enabled: false, detected: detectionOf(error) }
    : {
        ...initial,
        status: "error",
        error: toErrorMessage(error),
        ...(found ? { detected: detectionOf(error) } : {}),
      };
}

/** A provider check that says "sign in" carries the code SIGN_IN_REQUIRED (Claude does). */
function detectionOf(error: unknown): ProviderDetection {
  const code =
    typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return code === "SIGN_IN_REQUIRED" ? "signed-out" : "check-failed";
}

/**
 * A built-in provider's own sign-in that nobody chose, while its first check runs: published as
 * loading and off so nothing uses it yet. A provider switched off is published as unavailable,
 * never as loading, so this shape means "wait for the check", not "refuse".
 */
export function isFoundSignInAwaitingCheck(
  entry: Pick<ProviderSnapshotEntry, "status" | "enabled" | "source">,
): boolean {
  return entry.status === "loading" && !entry.enabled && entry.source === "builtin";
}
