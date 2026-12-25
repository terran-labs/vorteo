import { bypassApprovalSetting } from "./bypass-approvals.js";
import path from "node:path";
import { getProviderProbeCwd } from "../../utils/provider-probe-cwd.js";
import type { Logger } from "pino";
import type { ProviderOptions, ToolPolicy } from "@getpaseo/protocol/agent-types";

import type {
  AgentClient,
  AgentCreateConfigUnattendedInput,
  AgentMode,
  AgentModelDefinition,
  AgentPersistenceHandle,
  AgentProvider,
  AgentRuntimeInfo,
  AgentSession,
  AgentStreamEvent,
  FetchCatalogOptions,
  ProviderRefreshContext,
  ProviderCatalog,
  ResolveAgentCreateConfigInput,
  ResolveAgentCreateConfigResult,
  ResolveAgentDefaultModeInput,
  AgentSessionConfig,
} from "./agent-sdk-types.js";
import {
  isDefaultAgentCreateConfigUnattended,
  resolveDefaultAgentCreateConfig,
} from "./create-agent-mode.js";
import { normalizeAgentModelDefinition } from "./agent-sdk-types.js";
import { runProviderRefreshActivity } from "./provider-refresh-deadline.js";
import type { WorkspaceGitService } from "../workspace-git-service.js";
import { hostKeyFile, type HostKeyStore } from "../host-keys/host-key-store.js";
import type { GatewaySource } from "../gateway/gateway-source.js";
import type { ManagedProcessRegistry } from "../managed-processes/managed-processes.js";
import type {
  AgentProviderRuntimeSettingsMap,
  ProviderOverride,
  ProviderProfileModel,
  ProviderRuntimeSettings,
} from "./provider-launch-config.js";
import { ClaudeAgentClient } from "./providers/claude/agent.js";
import {
  claudeManagedAccountEnvironment,
  isManagedClaudeAccount,
} from "./providers/claude/sign-in-mode.js";
import {
  createHostedAgentClient,
  type HostedSessionRouting,
} from "../session-host/hosted-agent-client.js";
import { CodexAppServerAgentClient } from "./providers/codex-app-server-agent.js";
import type {
  FactoryBuilderSession,
  FactoryManagedCodexAccount,
} from "./providers/codex/factory-boundary.js";
import { CopilotACPAgentClient } from "./providers/copilot-acp-agent.js";
import { CursorACPAgentClient } from "./providers/cursor-acp-agent.js";
import { GenericACPAgentClient } from "./providers/generic-acp-agent.js";
import { KimiACPAgentClient } from "./providers/kimi-acp-agent.js";
import { KiroACPAgentClient } from "./providers/kiro-acp-agent.js";
import { OpenCodeRuntimeClient } from "./providers/opencode/runtime-client.js";
import type { OpenCodeBridge } from "./providers/opencode/bridge.js";
import { OmpAgentClient } from "./providers/omp/agent.js";
import type { OmpRuntime } from "./providers/omp/runtime.js";
import { PiRpcAgentClient } from "./providers/pi/agent.js";
import { TraeACPAgentClient } from "./providers/trae-acp-agent.js";
import { MockLoadTestAgentClient } from "./providers/mock-load-test-agent.js";
import { MockSlowProviderClient } from "./providers/mock-slow-provider.js";
import { ToolPolicyUnsupportedError, mergeProviderOptions } from "./provider-options.js";
import {
  AGENT_PROVIDER_DEFINITIONS,
  BUILTIN_PROVIDER_IDS,
  DEV_AGENT_PROVIDER_DEFINITIONS,
  getAgentProviderDefinition,
  type AgentProviderDefinition,
} from "@getpaseo/protocol/provider-manifest";
import type { ProviderAccountSupport } from "@getpaseo/plugin/server/provider";
import type { ProviderAccountMetadata } from "@getpaseo/protocol/provider-login";

function isNonEmptyStringArray(value: string[]): value is [string, ...string[]] {
  return value.length > 0;
}

export type { AgentProviderDefinition };

export { AGENT_PROVIDER_DEFINITIONS, getAgentProviderDefinition };

export function toProviderAccountMetadata(
  accounts: ProviderAccountMetadata | ProviderAccountSupport | undefined,
): ProviderAccountMetadata | undefined {
  if (!accounts) return undefined;
  return {
    loginMode: accounts.loginMode,
    ...(accounts.fields !== undefined
      ? { fields: accounts.fields.map((field) => ({ ...field })) }
      : {}),
    ...(accounts.signInButtonLabel !== undefined
      ? { signInButtonLabel: accounts.signInButtonLabel }
      : {}),
    ...(accounts.codeInputPrompt !== undefined
      ? { codeInputPrompt: accounts.codeInputPrompt }
      : {}),
    ...(accounts.startFailureMessage !== undefined
      ? { startFailureMessage: accounts.startFailureMessage }
      : {}),
  };
}

export interface ProviderDefinition extends AgentProviderDefinition {
  /** Effective inputs after overrides and inheritance; plugin registrations are owned separately. */
  configuration: Omit<
    ResolvedProvider,
    "createBaseClient" | "createConfiguredClient" | "contract" | "accountSupport"
  > | null;
  iconSvg?: string;
  enabled: boolean;
  /**
   * The id of another *registered* provider this one extends (e.g. a Z.AI
   * profile that extends "claude"). null for built-in providers and for
   * generic ACP providers (which only extend the literal "acp" sentinel).
   */
  derivedFromProviderId: string | null;
  supportsExactMcpPreapproval: boolean;
  defaultCommand?: readonly [string, ...string[]];
  accounts?: ProviderAccountMetadata;
  accountSupport?: ProviderAccountSupport;
  applyToolPolicy: (
    config: AgentSessionConfig,
    toolPolicy: ToolPolicy | undefined,
  ) => AgentSessionConfig;
  createClient: (logger: Logger) => AgentClient;
  resolveCreateConfig: (input: ResolveAgentCreateConfigInput) => ResolveAgentCreateConfigResult;
  isCreateConfigUnattended: (input: AgentCreateConfigUnattendedInput) => boolean;
  /**
   * Single catalog discovery call used by ProviderSnapshotManager. Should spawn
   * at most one provider runtime process and return both models and modes.
   */
  fetchCatalog: (
    options: FetchCatalogOptions,
    client?: AgentClient,
    context?: ProviderRefreshContext,
  ) => Promise<ProviderCatalog>;
}

/** Provider metadata and an unconfigured factory; the registry owns override application. */
export interface RegisteredProviderDefinition extends AgentProviderDefinition {
  requiresConfiguration?: boolean;
  iconSvg?: string;
  supportsExactMcpPreapproval: boolean;
  defaultCommand?: readonly [string, ...string[]];
  accounts?: ProviderAccountSupport;
  createClient: (logger: Logger, runtimeSettings?: ProviderRuntimeSettings) => AgentClient;
}

export type ResolveFactoryManagedCodexAccount = (
  providerId: string,
  builder?: FactoryBuilderSession,
) => Promise<FactoryManagedCodexAccount | null>;

export interface BuildProviderRegistryOptions {
  resolveFactoryManagedCodexAccount?: ResolveFactoryManagedCodexAccount;
  pluginProviders?: Record<string, RegisteredProviderDefinition>;
  /**
   * When true, derived entries whose `extends` targets a non-built-in plugin provider not yet
   * registered are skipped instead of throwing so startup survives before plugins load.
   * When a set of provider IDs is given, only those existing derived entries are skipped while
   * newly introduced unknown `extends` targets still throw.
   */
  allowUnresolvedPluginExtends?: boolean | ReadonlySet<string>;
  runtimeSettings?: AgentProviderRuntimeSettingsMap;
  providerOverrides?: Record<string, ProviderOverride>;
  workspaceGitService?: Pick<WorkspaceGitService, "resolveRepoRoot">;
  managedProcesses?: ManagedProcessRegistry;
  isDev?: boolean;
  ompRuntime?: OmpRuntime;
  openCodeBridge?: OpenCodeBridge;
  /** Routes eligible Claude sessions through the durable session host. */
  sessionHost?: HostedSessionRouting;
  /** The daemon's one host key store, for model gateway accounts. */
  hostKeys?: HostKeyStore;
  /** Where gateway accounts' own Claude folders live, one per account id. */
  gatewayAccountsRoot?: string;
  /** Where gateway accounts' models come from. */
  gatewaySource?: GatewaySource;
  /** The daemon's home folder, which holds the host key store a gateway's key helper reads and the Claude memory pools. */
  paseoHome?: string;
}

interface ProviderClientFactoryOptions extends Pick<
  BuildProviderRegistryOptions,
  | "workspaceGitService"
  | "managedProcesses"
  | "ompRuntime"
  | "sessionHost"
  | "resolveFactoryManagedCodexAccount"
  | "hostKeys"
  | "gatewayAccountsRoot"
  | "gatewaySource"
  | "paseoHome"
> {
  openCodeBridge?: OpenCodeBridge;
  customProvider?: {
    id: string;
    label: string;
    extends: string;
    /** A model gateway account: its key comes from the host key store. */
    gateway?: { plainHttp: boolean; hiddenModels?: string[] };
  };
}

type ProviderClientFactory = (
  logger: Logger,
  runtimeSettings?: ProviderRuntimeSettings,
  options?: ProviderClientFactoryOptions,
) => AgentClient;

interface ResolvedProvider {
  definition: AgentProviderDefinition;
  runtimeSettings?: ProviderRuntimeSettings;
  profileModels: ProviderProfileModel[];
  additionalModels: ProviderProfileModel[];
  profileModelsAreAdditive: boolean;
  gateway?: ProviderOverride["gateway"];
  enabled: boolean;
  derivedFromProviderId: string | null;
  providerOptions?: ProviderOptions;
  createBaseClient: (logger: Logger) => AgentClient;
  createConfiguredClient?: (
    logger: Logger,
    runtimeSettings?: ProviderRuntimeSettings,
  ) => AgentClient;
  contract: ProviderContract;
  defaultCommand?: readonly [string, ...string[]];
  accounts?: ProviderAccountMetadata;
  accountSupport?: ProviderAccountSupport;
}

interface ProviderContract {
  supportsExactMcpPreapproval: boolean;
  applyToolPolicy?: (provider: string, toolPolicy: ToolPolicy) => ToolPolicy;
}

const PROVIDER_CONTRACTS: Record<string, ProviderContract> = {
  claude: { supportsExactMcpPreapproval: true },
  codex: { supportsExactMcpPreapproval: true },
  opencode: { supportsExactMcpPreapproval: true },
};

const UNSUPPORTED_PROVIDER_CONTRACT: ProviderContract = {
  supportsExactMcpPreapproval: false,
};

const HUB_E2E_PROVIDER_ID = "hub-e2e";
const HUB_E2E_MCP_SERVER = "hub";
const HUB_E2E_TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u;
// The cross-repository Hub harness owns this synthetic provider ID. It exercises the production
// registry path without extending exact-preapproval support to user-defined ACP providers.
const HUB_E2E_PROVIDER_CONTRACT: ProviderContract = {
  supportsExactMcpPreapproval: true,
  applyToolPolicy: (provider, toolPolicy) => {
    for (const grant of toolPolicy.preapproved) {
      if (
        grant.kind !== "mcp" ||
        grant.server !== HUB_E2E_MCP_SERVER ||
        !HUB_E2E_TOOL_NAME.test(grant.tool)
      ) {
        throw new ToolPolicyUnsupportedError(
          provider,
          `Provider '${provider}' accepts only exact MCP tool grants for the injected '${HUB_E2E_MCP_SERVER}' server`,
        );
      }
    }
    return {
      preapproved: toolPolicy.preapproved.map((grant) => ({ ...grant })),
    };
  },
};

const PROVIDER_CLIENT_FACTORIES: Record<string, ProviderClientFactory> = {
  claude: (logger, runtimeSettings, options) => {
    const custom = options?.customProvider;
    const root = options?.gatewayAccountsRoot;
    const gateway = custom?.gateway
      ? {
          accountId: custom.id,
          keys: options?.hostKeys,
          plainHttp: custom.gateway.plainHttp,
          folder: root ? path.join(root, custom.id) : undefined,
          keyFile: options?.paseoHome ? hostKeyFile(options.paseoHome, custom.id) : undefined,
          source: options?.gatewaySource,
          hiddenModels: custom.gateway.hiddenModels,
        }
      : undefined;
    const client = new ClaudeAgentClient({
      logger,
      runtimeSettings,
      ...(gateway ? { gateway } : {}),
      paseoHome: options?.paseoHome,
      autoAnswerSetting: bypassApprovalSetting(options?.paseoHome),
    });
    // Durable sessions phase 1 hosts Claude only; the wrapper defers to the setting per session.
    // KNOWN-LIMITATION(gateway-no-session-host): gateway threads run in the daemon process, so they do not survive a daemon restart; accepted because an older session host would launch them without their key and the credential guard; to close: teach the session host the gateway launch and its guard, behind a capability.
    // A gateway account always runs in the daemon: an older session host would launch it
    // without its key and without the credential guard.
    return options?.sessionHost && !gateway
      ? createHostedAgentClient({
          inner: client,
          runtimeSettings,
          routing: options.sessionHost,
          // The account only: a custom provider in the request would change how the host builds
          // Claude.
          accountId: options?.customProvider?.id,
        })
      : client;
  },
  codex: (logger, runtimeSettings, options) => {
    const resolver = options?.resolveFactoryManagedCodexAccount;
    const factoryManagedAccount = resolver
      ? (builder?: FactoryBuilderSession) =>
          resolver(options?.customProvider?.id ?? "codex", builder)
      : undefined;
    const client = new CodexAppServerAgentClient(logger, runtimeSettings, {
      workspaceGitService: options?.workspaceGitService,
      customProvider: options?.customProvider,
      factoryManagedAccount,
    });
    // Durable sessions phase 2: Codex sessions run in the host too; the setting decides per session.
    return options?.sessionHost
      ? createHostedAgentClient({
          inner: client,
          runtimeSettings,
          routing: options.sessionHost,
          customProvider: options?.customProvider,
          factoryManagedAccount,
        })
      : client;
  },
  copilot: (logger, runtimeSettings) =>
    new CopilotACPAgentClient({
      logger,
      runtimeSettings,
    }),
  cursor: (logger, runtimeSettings) =>
    new CursorACPAgentClient({
      logger,
      command: getCursorACPCommand(runtimeSettings),
      env: runtimeSettings?.env,
    }),
  opencode: (logger, runtimeSettings, options) =>
    new OpenCodeRuntimeClient(logger, runtimeSettings, {
      managedProcesses: options?.managedProcesses,
      bridge: options?.openCodeBridge,
    }),
  pi: (logger, runtimeSettings) =>
    new PiRpcAgentClient({
      logger,
      runtimeSettings,
    }),
  omp: (logger, runtimeSettings, options) =>
    new OmpAgentClient({
      logger,
      runtimeSettings,
      runtime: options?.ompRuntime,
    }),
  mock: (logger) => new MockLoadTestAgentClient(logger),
  "mock-slow": () => new MockSlowProviderClient(),
};

function getCursorACPCommand(
  runtimeSettings: ProviderRuntimeSettings | undefined,
): [string, ...string[]] {
  if (
    runtimeSettings?.command?.mode === "replace" &&
    isNonEmptyStringArray(runtimeSettings.command.argv)
  ) {
    return runtimeSettings.command.argv;
  }

  return ["cursor-agent", "acp"];
}

function getProviderClientFactory(provider: string): ProviderClientFactory {
  const factory = PROVIDER_CLIENT_FACTORIES[provider];
  if (!factory) {
    throw new Error(`No provider client factory registered for '${provider}'`);
  }
  return factory;
}

function toRuntimeSettings(override?: ProviderOverride): ProviderRuntimeSettings | undefined {
  if (!override?.command && !override?.env && !override?.disallowedTools) {
    return undefined;
  }

  return {
    command: override.command
      ? {
          mode: "replace",
          argv: override.command,
        }
      : undefined,
    env: override.env,
    disallowedTools: override.disallowedTools,
  };
}

function mergeRuntimeSettings(
  base: ProviderRuntimeSettings | undefined,
  override: ProviderRuntimeSettings | undefined,
): ProviderRuntimeSettings | undefined {
  if (!base && !override) {
    return undefined;
  }

  return {
    command: override?.command ?? base?.command,
    env:
      base?.env || override?.env
        ? {
            ...base?.env,
            ...override?.env,
          }
        : undefined,
    disallowedTools:
      base?.disallowedTools || override?.disallowedTools
        ? [...(base?.disallowedTools ?? []), ...(override?.disallowedTools ?? [])]
        : undefined,
  };
}

/**
 * A provider shares memory only when its own definition names a pool: an account that extends
 * `claude` never inherits the built-in entry's pool, which merging leaves behind.
 */
function withOwnMemoryPool(
  settings: ProviderRuntimeSettings | undefined,
  override: ProviderOverride | undefined,
): ProviderRuntimeSettings | undefined {
  return override?.memoryPool ? { ...settings, memoryPool: override.memoryPool } : settings;
}

function applyOverrideToDefinition(
  definition: AgentProviderDefinition,
  override?: ProviderOverride,
): AgentProviderDefinition {
  if (!override) {
    return definition;
  }

  return {
    ...definition,
    label: override.label ?? definition.label,
    description: override.description ?? definition.description,
  };
}

function createDerivedDefinition(
  providerId: string,
  baseDefinition: AgentProviderDefinition,
  override: ProviderOverride,
): AgentProviderDefinition {
  if (!override.label) {
    throw new Error(`Custom provider '${providerId}' requires a label`);
  }

  return {
    ...baseDefinition,
    id: providerId,
    label: override.label,
    description: override.description ?? baseDefinition.description,
  };
}

function mapPersistenceHandle(
  provider: AgentProvider,
  handle: AgentPersistenceHandle | null,
): AgentPersistenceHandle | null {
  if (!handle) {
    return null;
  }

  return {
    ...handle,
    provider,
  };
}

function mapRuntimeInfo(provider: AgentProvider, runtimeInfo: AgentRuntimeInfo): AgentRuntimeInfo {
  return {
    ...runtimeInfo,
    provider,
  };
}

function mapStreamEvent(provider: AgentProvider, event: AgentStreamEvent): AgentStreamEvent {
  return {
    ...event,
    provider,
  };
}

function mapModel(
  provider: AgentProvider,
  model: AgentModelDefinition | ProviderProfileModel,
): AgentModelDefinition {
  return normalizeAgentModelDefinition({ ...model, provider });
}

function resolveConfiguredModels(
  provider: AgentProvider,
  client: AgentClient,
  models: ProviderProfileModel[],
): AgentModelDefinition[] {
  return models.map((model) => {
    const mapped = mapModel(provider, model);
    return client.resolveConfiguredModel?.(mapped) ?? mapped;
  });
}

function mergeModels(
  provider: AgentProvider,
  profileModels: ProviderProfileModel[],
  additionalModels: ProviderProfileModel[],
  runtimeModels: AgentModelDefinition[],
  policy: Pick<ResolvedProvider, "profileModelsAreAdditive" | "gateway">,
): AgentModelDefinition[] {
  const baseModels = runtimeModels.map((model) => mapModel(provider, model));
  if (policy.gateway) {
    const advertised = new Set(baseModels.map((model) => model.id));
    return mergeModelAdditions(
      provider,
      baseModels,
      [...profileModels, ...additionalModels].filter((model) => advertised.has(model.id)),
    );
  }
  if (profileModels.length > 0 && !policy.profileModelsAreAdditive) {
    return mergeModelAdditions(
      provider,
      profileModels.map((model) => mapModel(provider, model)),
      additionalModels,
    );
  }

  return mergeModelAdditions(provider, baseModels, [...profileModels, ...additionalModels]);
}

function mergeModelAdditions(
  provider: AgentProvider,
  baseModels: AgentModelDefinition[],
  modelAdditions: Array<ProviderProfileModel | AgentModelDefinition>,
): AgentModelDefinition[] {
  if (modelAdditions.length === 0) {
    return baseModels;
  }

  const mergedModels = [...baseModels];
  let hasAdditionalDefault = false;

  for (const model of modelAdditions) {
    const additionalModel = mapModel(provider, model);
    hasAdditionalDefault ||= additionalModel.isDefault === true;

    const existingIndex = mergedModels.findIndex((candidate) => candidate.id === model.id);
    if (existingIndex === -1) {
      mergedModels.push(additionalModel);
      continue;
    }

    const existingModel = mergedModels[existingIndex];
    const explicitlyEnablesCompatibilityModel =
      existingModel?.isSelectable === false && additionalModel.isSelectable === undefined;
    mergedModels[existingIndex] = {
      ...existingModel,
      ...additionalModel,
      ...(explicitlyEnablesCompatibilityModel ? { isSelectable: true } : {}),
    };
  }

  if (!hasAdditionalDefault) {
    return mergedModels;
  }

  const additionalDefaultIds = new Set(
    modelAdditions.filter((model) => model.isDefault === true).map((model) => model.id),
  );

  return mergedModels.map((model) =>
    additionalDefaultIds.has(model.id) ? model : Object.assign({}, model, { isDefault: false }),
  );
}

function forwardRuntimeChecks(inner: AgentSession) {
  return {
    canStopRuntime: inner.canStopRuntime?.bind(inner),
    getBackgroundWork: inner.getBackgroundWork?.bind(inner),
    isProviderSettling: inner.isProviderSettling?.bind(inner),
  };
}

function forwardPromptFits(inner: AgentSession): AgentSession["assertPromptFits"] {
  return inner.assertPromptFits?.bind(inner);
}

function forwardSkillRefresh(inner: AgentSession): AgentSession["refreshSkills"] {
  return inner.refreshSkills?.bind(inner);
}

/** What only the owner sets on a thread. */
function forwardOwnerMarks(
  inner: AgentSession,
): Pick<ForwardedAgentSession, "liftImportHold" | "setDeleteCheckOff"> {
  return {
    liftImportHold: inner.liftImportHold?.bind(inner),
    setDeleteCheckOff: inner.setDeleteCheckOff?.bind(inner),
  };
}

// Every session member must cross this boundary, including optional capabilities.
type ForwardedAgentSession = { [K in keyof Required<AgentSession>]: AgentSession[K] };

export function wrapSessionProvider(provider: AgentProvider, inner: AgentSession): AgentSession {
  return {
    provider,
    get id() {
      return inner.id;
    },
    get capabilities() {
      return inner.capabilities;
    },
    get initialTimeline() {
      return inner.initialTimeline;
    },
    goals: inner.goals,
    get features() {
      return inner.features;
    },
    usageSession: inner.usageSession?.bind(inner),
    getContextBreakdown: inner.getContextBreakdown?.bind(inner),
    run: (prompt, options) => inner.run(prompt, options),
    startTurn: (prompt, options) => inner.startTurn(prompt, options),
    steerActiveTurn: inner.steerActiveTurn?.bind(inner),
    readQuotaObservation: inner.readQuotaObservation?.bind(inner),
    setQuotaAdmissionGuard: inner.setQuotaAdmissionGuard?.bind(inner),
    subscribe: (callback) => inner.subscribe((event) => callback(mapStreamEvent(provider, event))),
    async *streamHistory() {
      for await (const event of inner.streamHistory()) {
        yield mapStreamEvent(provider, event);
      }
    },
    getRuntimeInfo: async () => mapRuntimeInfo(provider, await inner.getRuntimeInfo()),
    getAvailableModes: () => inner.getAvailableModes(),
    getCurrentMode: () => inner.getCurrentMode(),
    setMode: (modeId) => inner.setMode(modeId),
    getPendingPermissions: () => inner.getPendingPermissions(),
    respondToPermission: (requestId, response) => inner.respondToPermission(requestId, response),
    describePersistence: () => mapPersistenceHandle(provider, inner.describePersistence()),
    interrupt: () => inner.interrupt(),
    close: () => inner.close(),
    get supportsAutomaticRecoveryDispatch() {
      return inner.supportsAutomaticRecoveryDispatch;
    },
    get ambiguousSteerAcknowledgement() {
      return inner.ambiguousSteerAcknowledgement;
    },
    get reportsSteerSettlement() {
      return inner.reportsSteerSettlement;
    },
    closeIfIdle: inner.closeIfIdle?.bind(inner),
    isDurablyHosted: inner.isDurablyHosted?.bind(inner),
    get hostedStatus() {
      return inner.hostedStatus;
    },
    assertPromptFits: forwardPromptFits(inner),
    detach: inner.detach?.bind(inner),
    historyApplied: inner.historyApplied?.bind(inner),
    ...forwardRuntimeChecks(inner),
    listCommands: inner.listCommands?.bind(inner),
    listBuiltinSkills: inner.listBuiltinSkills?.bind(inner),
    setModel: inner.setModel?.bind(inner),
    setThinkingOption: inner.setThinkingOption?.bind(inner),
    setFeature: inner.setFeature?.bind(inner),
    ...forwardOwnerMarks(inner),
    revertConversation: inner.revertConversation?.bind(inner),
    revertFiles: inner.revertFiles?.bind(inner),
    revertBoth: inner.revertBoth?.bind(inner),
    refreshSkills: forwardSkillRefresh(inner),
    tryHandleOutOfBand: inner.tryHandleOutOfBand?.bind(inner),
  } satisfies ForwardedAgentSession;
}

/** What a draft asks of a client before any session exists, under the inner client's provider. */
function draftClientOperations(inner: AgentClient, providerOptions: ProviderOptions | undefined) {
  const listCommands = inner.listCommands?.bind(inner);
  const listFeatures = inner.listFeatures?.bind(inner);
  const forInner = (config: AgentSessionConfig): AgentSessionConfig => ({
    ...config,
    provider: inner.provider,
    providerOptions: mergeProviderOptions(providerOptions, config.providerOptions),
  });
  return {
    listCommands: listCommands
      ? async (config: AgentSessionConfig) => await listCommands(forInner(config))
      : undefined,
    listFeatures: listFeatures
      ? async (config: AgentSessionConfig) => await listFeatures(forInner(config))
      : undefined,
  };
}

function accountClientOperations(inner: AgentClient) {
  return {
    openResetCreditSession: inner.openResetCreditSession?.bind(inner),
    openQuotaObservationSession: inner.openQuotaObservationSession?.bind(inner),
    openAccountLoginSession: inner.openAccountLoginSession?.bind(inner),
  };
}

function nativeSessionOperations(provider: AgentProvider, inner: AgentClient) {
  const archive = inner.archiveNativeSession?.bind(inner);
  const unarchive = inner.unarchiveNativeSession?.bind(inner);
  const fork = inner.forkNativeSession?.bind(inner);
  return {
    forkNativeSession: fork
      ? async (
          handle: AgentPersistenceHandle,
          options: { cwd: string; env?: Record<string, string> },
        ) => ({ ...(await fork({ ...handle, provider: inner.provider }, options)), provider })
      : undefined,
    readConversationSettings: inner.readConversationSettings?.bind(inner),
    assertPublicHistory: inner.assertPublicHistory?.bind(inner),
    // A goal kept inside a native session is read from the account's files, as an archive is.
    nativeGoalCommand: inner.nativeGoalCommand,
    readNativeGoal: inner.readNativeGoal
      ? (handle: AgentPersistenceHandle, launchEnv?: Record<string, string>) =>
          inner.readNativeGoal!({ ...handle, provider: inner.provider }, launchEnv)
      : undefined,
    archiveNativeSession: archive
      ? async (handle: AgentPersistenceHandle) => archive({ ...handle, provider: inner.provider })
      : undefined,
    unarchiveNativeSession: unarchive
      ? async (handle: AgentPersistenceHandle) => unarchive({ ...handle, provider: inner.provider })
      : undefined,
  };
}

function wrapClientProvider(
  provider: AgentProvider,
  inner: AgentClient,
  profileModels: ProviderProfileModel[],
  additionalModels: ProviderProfileModel[],
  catalogPolicy: Pick<ResolvedProvider, "profileModelsAreAdditive" | "gateway">,
  providerOptions: ProviderOptions | undefined,
): AgentClient {
  const listImportableSessions = inner.listImportableSessions?.bind(inner);
  const importSession = inner.importSession?.bind(inner);
  const configuredModelIds = [...profileModels, ...additionalModels].map((model) => model.id);

  return {
    provider,
    supportsHostedPrivateAcceptance: inner.supportsHostedPrivateAcceptance,
    get capabilities() {
      return inner.capabilities;
    },
    shutdown: inner.shutdown?.bind(inner),
    createSession: async (config, launchContext, options) =>
      wrapSessionProvider(
        provider,
        await inner.createSession(
          {
            ...config,
            provider: inner.provider,
            providerOptions: mergeProviderOptions(providerOptions, config.providerOptions),
          },
          launchContext,
          { ...options, configuredModelIds },
        ),
      ),
    attachFactoryDeliverySession: inner.attachFactoryDeliverySession
      ? async (config, launchContext) => {
          const session = await inner.attachFactoryDeliverySession!(
            { ...config, provider: inner.provider },
            launchContext,
          );
          return session ? wrapSessionProvider(provider, session) : null;
        }
      : undefined,
    resumeSession: async (handle, overrides, launchContext, options) =>
      wrapSessionProvider(
        provider,
        await inner.resumeSession(
          {
            ...handle,
            provider: inner.provider,
          },
          {
            ...overrides,
            provider: inner.provider,
            providerOptions: mergeProviderOptions(providerOptions, overrides?.providerOptions),
          },
          launchContext,
          { ...options, configuredModelIds },
        ),
      ),
    locateNativeSession: inner.locateNativeSession
      ? (handle, launchEnv) =>
          inner.locateNativeSession!({ ...handle, provider: inner.provider }, launchEnv)
      : undefined,
    describeServiceBackend: inner.describeServiceBackend?.bind(inner),
    resumeAppliesInstructions: inner.resumeAppliesInstructions,
    carryNativeSession: inner.carryNativeSession
      ? async (source, launchEnv) => {
          const carried = await inner.carryNativeSession!(
            { ...source, handle: { ...source.handle, provider: inner.provider } },
            launchEnv,
          );
          return carried ? { ...carried, provider } : null;
        }
      : undefined,
    fetchCatalog: async (options, context) => {
      const catalog = await inner.fetchCatalog({ ...options, providerOptions }, context);
      return {
        ...catalog,
        models: mergeModels(
          provider,
          profileModels,
          additionalModels,
          catalog.models,
          catalogPolicy,
        ),
        modes: catalog.modes,
      };
    },
    resolveDefaultModeId: inner.resolveDefaultModeId
      ? async ({ config, env, signal }: ResolveAgentDefaultModeInput) =>
          await inner.resolveDefaultModeId?.({
            config: {
              ...config,
              provider: inner.provider,
              providerOptions: mergeProviderOptions(providerOptions, config.providerOptions),
            },
            env,
            signal,
          })
      : undefined,
    resolveCreateConfig: inner.resolveCreateConfig?.bind(inner),
    ...accountClientOperations(inner),
    // An alias cannot start the default provider's login in another home.
    openDeviceLoginSession:
      provider === inner.provider ? inner.openDeviceLoginSession?.bind(inner) : undefined,
    openQuotaGovernedSession: inner.openQuotaGovernedSession
      ? async (input) =>
          wrapSessionProvider(
            provider,
            await inner.openQuotaGovernedSession!({
              ...input,
              config: { ...input.config, provider: inner.provider },
              resumeHandle: input.resumeHandle
                ? { ...input.resumeHandle, provider: inner.provider }
                : undefined,
            }),
          )
      : undefined,
    resolveConfiguredModel: inner.resolveConfiguredModel?.bind(inner),
    isCreateConfigUnattended: inner.isCreateConfigUnattended?.bind(inner),
    ...draftClientOperations(inner, providerOptions),
    listImportableSessions: listImportableSessions
      ? async (options) => await listImportableSessions({ ...options, providerOptions })
      : undefined,
    importSession: importSession
      ? async (input, context) => {
          const imported = await importSession(input, {
            ...context,
            config: {
              ...context.config,
              provider: inner.provider,
              providerOptions: mergeProviderOptions(
                providerOptions,
                context.config.providerOptions,
              ),
            },
            storedConfig: {
              ...context.storedConfig,
              provider: inner.provider,
            },
          });
          const persistence = mapPersistenceHandle(provider, imported.persistence);
          if (!persistence) {
            throw new Error(`Provider '${provider}' import did not return persistence`);
          }
          return {
            ...imported,
            session: wrapSessionProvider(provider, imported.session),
            config: {
              ...imported.config,
              provider,
              providerOptions: context.storedConfig.providerOptions,
            },
            persistence,
          };
        }
      : undefined,
    ...nativeSessionOperations(provider, inner),
    getCatalogCacheKey: inner.getCatalogCacheKey?.bind(inner),
    isAvailable: (signal, options) => inner.isAvailable(signal, options),
    unavailableReason: inner.unavailableReason?.bind(inner),
    getDiagnostic: inner.getDiagnostic?.bind(inner),
    // The daemon reaches every provider through this wrapper, so a client member it does not
    // name is lost. The check makes the compiler say so for any new member.
  } satisfies { [K in keyof Required<AgentClient>]: AgentClient[K] };
}

function createRegistryEntry(
  logger: Logger,
  provider: AgentProvider,
  resolved: ResolvedProvider,
): ProviderDefinition {
  const modelClient = createResolvedProviderClient(logger, provider, resolved);
  const profileModels = resolveConfiguredModels(provider, modelClient, resolved.profileModels);
  const additionalModels = resolveConfiguredModels(
    provider,
    modelClient,
    resolved.additionalModels,
  );
  const hasReplacementModels =
    profileModels.length > 0 && !resolved.profileModelsAreAdditive && !resolved.gateway;
  const replacementModels = hasReplacementModels
    ? profileModels.map((model) => mapModel(provider, model))
    : [];

  const decorateModes = (modes: AgentMode[]): AgentMode[] =>
    modes.map((mode) => {
      if (mode.icon && mode.colorTier) return mode;
      const definitionMode = resolved.definition.modes.find((d) => d.id === mode.id);
      if (!definitionMode) return mode;
      return Object.assign({}, mode, {
        icon: mode.icon ?? definitionMode.icon,
        colorTier: mode.colorTier ?? definitionMode.colorTier,
      });
    });

  const hasStaticModes = resolved.definition.modes.length > 0;

  const {
    createBaseClient: _createBaseClient,
    createConfiguredClient: _createConfiguredClient,
    contract: _contract,
    accountSupport: _accountSupport,
    ...configuration
  } = resolved;
  return {
    ...resolved.definition,
    configuration,
    enabled: resolved.enabled,
    derivedFromProviderId: resolved.derivedFromProviderId,
    supportsExactMcpPreapproval: resolved.contract.supportsExactMcpPreapproval,
    ...(resolved.defaultCommand ? { defaultCommand: resolved.defaultCommand } : {}),
    ...(resolved.accounts ? { accounts: resolved.accounts } : {}),
    ...(resolved.accountSupport ? { accountSupport: resolved.accountSupport } : {}),
    applyToolPolicy: (config, toolPolicy) => {
      if (toolPolicy && !resolved.contract.supportsExactMcpPreapproval) {
        throw new ToolPolicyUnsupportedError(provider);
      }
      return {
        ...config,
        toolPolicy: toolPolicy
          ? (resolved.contract.applyToolPolicy?.(provider, toolPolicy) ?? toolPolicy)
          : undefined,
      };
    },
    createClient: (providerLogger: Logger) =>
      createResolvedProviderClient(providerLogger, provider, resolved),
    resolveCreateConfig: modelClient.resolveCreateConfig ?? resolveDefaultAgentCreateConfig,
    isCreateConfigUnattended:
      modelClient.isCreateConfigUnattended ?? isDefaultAgentCreateConfigUnattended,
    fetchCatalog: async (
      options: FetchCatalogOptions,
      client?: AgentClient,
      context?: ProviderRefreshContext,
    ) => {
      const catalogClient = client ?? modelClient;
      if (hasReplacementModels) {
        // Replacement models skip runtime model discovery, but additionalModels
        // must still be merged on top. If modes are dynamic, probe for modes via
        // the single catalog API; otherwise use static/empty modes with no runtime.
        const models = mergeModelAdditions(provider, replacementModels, additionalModels);
        if (hasStaticModes) {
          const defaultModeId = await runProviderRefreshActivity(
            context,
            "default-mode",
            async () =>
              await catalogClient.resolveDefaultModeId?.({
                config: {
                  provider,
                  cwd: options.scope === "workspace" ? options.cwd : await getProviderProbeCwd(),
                },
                signal: context?.signal,
              }),
          );
          return {
            models,
            modes: decorateModes(resolved.definition.modes),
            defaultModeId,
          };
        }
        const catalog = await catalogClient.fetchCatalog(options, context);
        return { ...catalog, models, modes: decorateModes(catalog.modes) };
      }

      const catalog = await catalogClient.fetchCatalog(options, context);
      return {
        ...catalog,
        models: mergeModels(provider, profileModels, additionalModels, catalog.models, resolved),
        modes: decorateModes(catalog.modes),
      };
    },
  };
}

function createResolvedProviderClient(
  logger: Logger,
  provider: AgentProvider,
  resolved: ResolvedProvider,
): AgentClient {
  const inner = resolved.createBaseClient(logger);
  const profileModels = resolveConfiguredModels(provider, inner, resolved.profileModels);
  const additionalModels = resolveConfiguredModels(provider, inner, resolved.additionalModels);
  return wrapClientProvider(
    provider,
    inner,
    profileModels,
    additionalModels,
    resolved,
    resolved.providerOptions,
  );
}

interface RegisteredProvider {
  definition: AgentProviderDefinition;
  createClient: ProviderClientFactory;
  createConfiguredClient?: (
    logger: Logger,
    runtimeSettings?: ProviderRuntimeSettings,
  ) => AgentClient;
  contract: ProviderContract;
  runtimeSettings?: ProviderRuntimeSettings;
  override?: ProviderOverride;
  defaultCommand?: readonly [string, ...string[]];
  accounts?: ProviderAccountSupport;
}

function resolveRegisteredProvider(input: RegisteredProvider): ResolvedProvider {
  const { definition, override, contract } = input;
  const runtimeSettings = withOwnMemoryPool(
    mergeRuntimeSettings(input.runtimeSettings, toRuntimeSettings(override)),
    override,
  );
  const accounts = toProviderAccountMetadata(input.accounts);
  return {
    definition: applyOverrideToDefinition(definition, override),
    runtimeSettings,
    profileModels: override?.models ?? [],
    additionalModels: override?.additionalModels ?? [],
    profileModelsAreAdditive: false,
    enabled: override?.enabled ?? definition.enabledByDefault ?? true,
    derivedFromProviderId: null,
    providerOptions: configuredProviderOptions(override),
    createBaseClient: (logger) => input.createClient(logger, runtimeSettings),
    ...(input.createConfiguredClient
      ? { createConfiguredClient: input.createConfiguredClient }
      : {}),
    contract,
    ...(input.defaultCommand ? { defaultCommand: input.defaultCommand } : {}),
    ...(accounts ? { accounts, accountSupport: input.accounts } : {}),
  };
}

function buildResolvedBuiltinProviders(
  providerOverrides: Record<string, ProviderOverride>,
  runtimeSettings: AgentProviderRuntimeSettingsMap | undefined,
  options: Pick<
    BuildProviderRegistryOptions,
    | "workspaceGitService"
    | "managedProcesses"
    | "ompRuntime"
    | "openCodeBridge"
    | "sessionHost"
    | "resolveFactoryManagedCodexAccount"
    | "hostKeys"
    | "paseoHome"
  >,
  isDev: boolean,
): Map<string, ResolvedProvider> {
  const resolvedProviders = new Map<string, ResolvedProvider>();

  const definitions = isDev
    ? [...AGENT_PROVIDER_DEFINITIONS, ...DEV_AGENT_PROVIDER_DEFINITIONS]
    : AGENT_PROVIDER_DEFINITIONS;

  for (const definition of definitions) {
    const override = providerOverrides[definition.id];
    const factory = getProviderClientFactory(definition.id);
    resolvedProviders.set(
      definition.id,
      resolveRegisteredProvider({
        definition,
        override,
        runtimeSettings: runtimeSettings?.[definition.id],
        createClient: (logger, settings) =>
          factory(logger, settings, {
            workspaceGitService: options.workspaceGitService,
            managedProcesses: options.managedProcesses,
            ompRuntime: options.ompRuntime,
            openCodeBridge: options.openCodeBridge,
            sessionHost: options.sessionHost,
            resolveFactoryManagedCodexAccount: options.resolveFactoryManagedCodexAccount,
            hostKeys: options.hostKeys,
            paseoHome: options.paseoHome,
          }),
        contract: PROVIDER_CONTRACTS[definition.id] ?? UNSUPPORTED_PROVIDER_CONTRACT,
      }),
    );
  }

  return resolvedProviders;
}

/** A gateway account uses only its own provider options, never the built-in entry's. */
function derivedProviderOptions(
  base: ResolvedProvider,
  override: ProviderOverride,
  gateway: ProviderOverride["gateway"],
): ProviderOptions | undefined {
  const own = configuredProviderOptions(override);
  return gateway ? own : (own ?? base.providerOptions);
}

/**
 * A derived account's settings merged over its base's. A gateway account takes only the built-in
 * entry's command, never its environment, so no credential set for the built-in account reaches
 * the gateway.
 */
function derivedRuntimeSettings(
  providerId: string,
  baseProviderId: string,
  base: ResolvedProvider,
  override: ProviderOverride,
  gateway: ProviderOverride["gateway"],
): ProviderRuntimeSettings | undefined {
  const own = toRuntimeSettings(override);
  if (gateway) {
    const command = base.runtimeSettings?.command;
    return mergeRuntimeSettings(command ? { command } : undefined, own);
  }
  // A managed Claude account's stored defaults sit beneath only its own values, never beneath
  // the base provider's or the daemon's, so a lost default cannot let their key through.
  const isolated = isManagedClaudeAccount(providerId, baseProviderId, override.env)
    ? { ...own, env: { ...claudeManagedAccountEnvironment(), ...own?.env } }
    : own;
  return mergeRuntimeSettings(base.runtimeSettings, isolated);
}

function addAcpDerivedProvider(
  resolvedProviders: Map<string, ResolvedProvider>,
  providerId: string,
  override: ProviderOverride,
): void {
  if (!override.command || !isNonEmptyStringArray(override.command)) {
    throw new Error(`ACP provider '${providerId}' requires a command`);
  }
  // Capture command in const for closure - TypeScript can't track type refinement inside closures
  const command = override.command;

  resolvedProviders.set(providerId, {
    definition: createDerivedDefinition(
      providerId,
      {
        id: providerId,
        label: override.label ?? providerId,
        description: override.description ?? "Custom ACP provider",
        defaultModeId: null,
        modes: [],
      },
      override,
    ),
    runtimeSettings: toRuntimeSettings(override),
    profileModels: override.models ?? [],
    additionalModels: override.additionalModels ?? [],
    profileModelsAreAdditive: false,
    enabled: override.enabled !== false,
    derivedFromProviderId: null,
    providerOptions: configuredProviderOptions(override),
    createBaseClient: (logger) => {
      const acpOptions = {
        logger,
        command,
        env: override.env,
        providerId,
        label: override.label ?? providerId,
      };
      if (providerId === "cursor") {
        return new CursorACPAgentClient(acpOptions);
      }
      if (providerId === "kimi") {
        return new KimiACPAgentClient(acpOptions);
      }
      if (providerId === "kiro") {
        return new KiroACPAgentClient(acpOptions);
      }
      if (providerId === "traecli") {
        return new TraeACPAgentClient(acpOptions);
      }
      return new GenericACPAgentClient(acpOptions);
    },
    contract:
      providerId === HUB_E2E_PROVIDER_ID
        ? HUB_E2E_PROVIDER_CONTRACT
        : UNSUPPORTED_PROVIDER_CONTRACT,
  });
}

function addPluginDerivedProvider(
  resolvedProviders: Map<string, ResolvedProvider>,
  providerId: string,
  override: ProviderOverride,
  baseProviderId: string,
  baseProvider: ResolvedProvider,
): void {
  const baseCreateClient = baseProvider.createConfiguredClient;
  if (!baseCreateClient) {
    throw new Error(`No provider client factory registered for '${baseProviderId}'`);
  }
  const mergedRuntimeSettings = mergeRuntimeSettings(
    baseProvider.runtimeSettings,
    toRuntimeSettings(override),
  );
  const providerOptions = configuredProviderOptions(override) ?? baseProvider.providerOptions;

  resolvedProviders.set(providerId, {
    definition: createDerivedDefinition(providerId, baseProvider.definition, override),
    runtimeSettings: mergedRuntimeSettings,
    profileModels: override.models ?? [],
    additionalModels: override.additionalModels ?? [],
    profileModelsAreAdditive: false,
    enabled: override.enabled !== false,
    derivedFromProviderId: baseProviderId,
    providerOptions,
    createBaseClient: (logger) => baseCreateClient(logger, mergedRuntimeSettings),
    createConfiguredClient: baseCreateClient,
    contract: baseProvider.contract,
    ...(baseProvider.defaultCommand ? { defaultCommand: baseProvider.defaultCommand } : {}),
    ...(baseProvider.accounts ? { accounts: baseProvider.accounts } : {}),
    ...(baseProvider.accountSupport ? { accountSupport: baseProvider.accountSupport } : {}),
  });
}

function addDerivedProviders(
  resolvedProviders: Map<string, ResolvedProvider>,
  providerOverrides: Record<string, ProviderOverride>,
  options: Pick<
    BuildProviderRegistryOptions,
    | "managedProcesses"
    | "openCodeBridge"
    | "sessionHost"
    | "resolveFactoryManagedCodexAccount"
    | "hostKeys"
    | "gatewayAccountsRoot"
    | "gatewaySource"
    | "paseoHome"
    | "allowUnresolvedPluginExtends"
  >,
): void {
  for (const [providerId, override] of Object.entries(providerOverrides)) {
    if (resolvedProviders.has(providerId) || BUILTIN_PROVIDER_IDS.includes(providerId)) {
      continue;
    }

    if (!override.extends || override.removed) {
      // Plugin overrides can precede registration (including disabled or removed plugins).
      continue;
    }

    if (override.extends === "acp") {
      addAcpDerivedProvider(resolvedProviders, providerId, override);
      continue;
    }

    const baseProviderId = override.extends;
    const baseProvider = resolvedProviders.get(baseProviderId);
    if (!baseProvider) {
      const allowUnresolved =
        options.allowUnresolvedPluginExtends === true ||
        (options.allowUnresolvedPluginExtends instanceof Set &&
          options.allowUnresolvedPluginExtends.has(providerId));
      if (
        allowUnresolved &&
        baseProviderId !== providerId &&
        baseProviderId !== "acp" &&
        !BUILTIN_PROVIDER_IDS.includes(baseProviderId)
      ) {
        continue;
      }
      throw new Error(
        `Custom provider '${providerId}' extends unknown provider '${baseProviderId}'`,
      );
    }

    const baseDefinition = baseProvider.definition;
    if (!Object.prototype.hasOwnProperty.call(PROVIDER_CLIENT_FACTORIES, baseProviderId)) {
      addPluginDerivedProvider(
        resolvedProviders,
        providerId,
        override,
        baseProviderId,
        baseProvider,
      );
      continue;
    }

    const gateway = baseProviderId === "claude" ? override.gateway : undefined;
    const mergedRuntimeSettings = withOwnMemoryPool(
      derivedRuntimeSettings(providerId, baseProviderId, baseProvider, override, gateway),
      override,
    );
    const baseFactory = getProviderClientFactory(baseProviderId);
    const providerOptions = derivedProviderOptions(baseProvider, override, gateway);

    resolvedProviders.set(providerId, {
      definition: createDerivedDefinition(providerId, baseDefinition, override),
      runtimeSettings: mergedRuntimeSettings,
      profileModels: override.models ?? [],
      additionalModels: override.additionalModels ?? [],
      profileModelsAreAdditive: false,
      gateway,
      enabled: override.enabled !== false,
      derivedFromProviderId: baseProviderId,
      providerOptions,
      createBaseClient: (logger) =>
        baseFactory(logger, mergedRuntimeSettings, {
          managedProcesses: options.managedProcesses,
          openCodeBridge: options.openCodeBridge,
          sessionHost: options.sessionHost,
          resolveFactoryManagedCodexAccount: options.resolveFactoryManagedCodexAccount,
          hostKeys: options.hostKeys,
          gatewayAccountsRoot: options.gatewayAccountsRoot,
          gatewaySource: options.gatewaySource,
          paseoHome: options.paseoHome,
          customProvider: {
            id: providerId,
            label: override.label ?? providerId,
            extends: baseProviderId,
            gateway: gateway
              ? {
                  plainHttp: gateway.plainHttp === true,
                  hiddenModels: gateway.hiddenModels,
                }
              : undefined,
          },
        }),
      contract: baseProvider.contract,
    });
  }
}

function addPluginProviders(
  logger: Logger,
  resolvedProviders: Map<string, ResolvedProvider>,
  providerOverrides: NonNullable<BuildProviderRegistryOptions["providerOverrides"]>,
  runtimeSettings: BuildProviderRegistryOptions["runtimeSettings"],
  pluginProviders: BuildProviderRegistryOptions["pluginProviders"],
): void {
  for (const [provider, definition] of Object.entries(pluginProviders ?? {})) {
    if (resolvedProviders.has(provider)) {
      throw new Error(`Plugin provider '${provider}' conflicts with a built-in provider`);
    }
    const override = providerOverrides[provider];
    if (override?.removed) continue;
    if (definition.requiresConfiguration && !override) continue;

    if (override?.extends) {
      logger.warn({ provider }, "Plugin provider shadowed by configured provider");
      continue;
    }
    const {
      defaultCommand,
      accounts,
      createClient,
      requiresConfiguration: _requiresConfiguration,
      supportsExactMcpPreapproval,
      ...baseDefinition
    } = definition;
    resolvedProviders.set(
      provider,
      resolveRegisteredProvider({
        definition: baseDefinition,
        override,
        runtimeSettings: runtimeSettings?.[provider],
        createClient,
        createConfiguredClient: createClient,
        contract: {
          supportsExactMcpPreapproval,
        },
        defaultCommand,
        accounts,
      }),
    );
  }
}

export function buildProviderRegistry(
  logger: Logger,
  options?: BuildProviderRegistryOptions,
): Record<AgentProvider, ProviderDefinition> {
  const runtimeSettings = options?.runtimeSettings;
  const providerOverrides = options?.providerOverrides ?? {};
  const sharedFactoryOptions = {
    managedProcesses: options?.managedProcesses,
    openCodeBridge: options?.openCodeBridge,
    sessionHost: options?.sessionHost,
    resolveFactoryManagedCodexAccount: options?.resolveFactoryManagedCodexAccount,
    hostKeys: options?.hostKeys,
    gatewayAccountsRoot: options?.gatewayAccountsRoot,
    gatewaySource: options?.gatewaySource,
    paseoHome: options?.paseoHome,
  };
  const resolvedProviders = buildResolvedBuiltinProviders(
    providerOverrides,
    runtimeSettings,
    {
      ...sharedFactoryOptions,
      workspaceGitService: options?.workspaceGitService,
      ompRuntime: options?.ompRuntime,
    },
    options?.isDev === true,
  );
  addPluginProviders(
    logger,
    resolvedProviders,
    providerOverrides,
    runtimeSettings,
    options?.pluginProviders,
  );
  addDerivedProviders(resolvedProviders, providerOverrides, {
    ...sharedFactoryOptions,
    allowUnresolvedPluginExtends: options?.allowUnresolvedPluginExtends,
  });

  return Object.fromEntries(
    [...resolvedProviders.entries()].map(([provider, resolved]) => [
      provider,
      createRegistryEntry(logger, provider, resolved),
    ]),
  ) as Record<AgentProvider, ProviderDefinition>;
}

export function getProviderIds(
  registry: Record<AgentProvider, ProviderDefinition>,
): AgentProvider[] {
  return Object.keys(registry);
}

// Deprecated: Use buildProviderRegistry instead
export const PROVIDER_REGISTRY: Record<AgentProvider, ProviderDefinition> =
  null as unknown as Record<AgentProvider, ProviderDefinition>;

export function createAllClients(
  logger: Logger,
  options?: BuildProviderRegistryOptions,
): Record<AgentProvider, AgentClient> {
  return createClientsFromRegistry(buildProviderRegistry(logger, options), logger);
}

export function createClientsFromRegistry(
  registry: Record<AgentProvider, ProviderDefinition>,
  logger: Logger,
): Record<AgentProvider, AgentClient> {
  return Object.fromEntries(
    Object.entries(registry).map(([provider, definition]) => [
      provider,
      definition.createClient(logger),
    ]),
  ) as Record<AgentProvider, AgentClient>;
}

export async function shutdownProviders(
  logger: Logger,
  options?: BuildProviderRegistryOptions,
): Promise<void> {
  const clients = createAllClients(logger, options);
  await shutdownAgentClients(Object.values(clients), logger);
}

export async function shutdownAgentClients(
  clients: Iterable<AgentClient>,
  logger: Logger,
): Promise<void> {
  await Promise.all(
    Array.from(clients).map(async (client) => {
      if (!client.shutdown) return;
      try {
        await client.shutdown();
      } catch (error) {
        logger.warn({ err: error, provider: client.provider }, "Provider client shutdown failed");
      }
    }),
  );
}

function configuredProviderOptions(
  override: ProviderOverride | undefined,
): ProviderOptions | undefined {
  // COMPAT(providerParams): added in v0.10.0, remove after 2027-03-30 once configs use options.
  // options wins as a whole record when both spellings are supplied.
  return override?.options ?? override?.params;
}
