import {
  assertAccountOrderMovesProjection,
  changesAccountOrderMoves,
} from "./execution-installation/settings/account-order-moves-admission.js";
import {
  assertPaidUsageProjection,
  changesPaidUsage,
} from "./execution-installation/settings/paid-usage-admission.js";
import { assertClientGatewayEdits } from "./gateway/gateway-entry.js";
import { type SpeechSecretSite } from "@getpaseo/protocol/provider-secrets";
import { writeAccountOrderMovesFile } from "./agent/account-order/moves-file.js";
import { writePaidUsageFile } from "./agent/account-order/paid-usage-file.js";
import { writeUsageRolloverFile } from "./agent/account-order/usage-rollover-file.js";
import { writeQuestionExtractionFile } from "./agent/questions/extraction-file.js";
import { writeBypassApprovalsFile } from "./agent/bypass-approvals.js";
import { writeQuestionReminderFile } from "./agent/questions/reminder.js";
import {
  UNSET_ACCOUNT_ORDER_MOVES,
  UNSET_PAID_USAGE,
  UNSET_USAGE_ROLLOVER,
  type UsageRolloverPatch,
} from "@getpaseo/protocol/installation-settings";
import type { InstallationProvider } from "@getpaseo/protocol/installation-provider";
import {
  changesInstallationProviders,
  assertInstallationProviderProjection,
} from "./execution-installation/settings/provider-admission.js";
import {
  projectInstallationProviders,
  persistInstallationProviders,
  requireInstallationProviders,
} from "./execution-installation/settings/providers.js";
import {
  assertInstallationSettingsProjection,
  changesInstallationSettings,
  createInstallationSettingsReader,
  InstallationSettingsAdmissionError,
  type InstallationSettingsReader,
  type InstallationSettingsAdmission,
} from "./execution-installation/settings/admission.js";
import { installationResourceRevision } from "./execution-installation/settings/resource-bindings.js";
import {
  assertProjectPoliciesProjection,
  changesProjectPolicies,
} from "./execution-installation/settings/project-policies.js";
import {
  assertPrimaryConnectionProjection,
  changesPrimaryConnectionCopy,
  localPrimaryConnection,
  reconciledAutomaticMarker,
  reconciledSupportMarker,
} from "./execution-installation/settings/primary-connection.js";
import {
  assertTimeZoneProjection,
  changesTimeZone,
  pickTimeZonePatch,
} from "./execution-installation/settings/time-zone.js";

import {
  loadPersistedConfig,
  withPersistedConfigWriter,
  type PersistedConfigWriter,
  loadPersistedConfigAsync,
  type PersistedConfig,
} from "./persisted-config.js";
import { ProviderOverrideSchema } from "./agent/provider-launch-config.js";
import {
  MutableDaemonConfigSchema,
  MutableDaemonConfigPatchSchema,
  DaemonOriginAdmissionInputSchema,
  type DaemonOriginAdmissionState,
} from "@getpaseo/protocol/messages";
import type { AgentSkillSelection } from "@getpaseo/protocol/messages";
import { parseQuotaReservePolicy } from "@getpaseo/protocol/quota-reserve";
import {
  parseAccountQuotaPolicyPatch,
  type AccountQuotaPolicy,
} from "@getpaseo/protocol/account-quota-policy";
import {
  assertProviderConfigRemoval,
  defaultProviderAccountHomes,
} from "../services/provider-login/removal.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { ConfigWriterError } from "./config-writer.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { validateProviderPreferences } from "./agent/provider-preferences/validation.js";
import { planProviderPreferencesMigration } from "./agent/provider-preferences/migration.js";
import type { SpeechSettingsPatch } from "@getpaseo/protocol/speech/rpc-schemas";
import {
  readSpeechSecretSettings,
  readPersistedSpeechSecrets,
  releaseSpeechCredentials,
  mergeSpeechSettingsPatch,
  type SpeechSettingsOwner,
} from "./speech/speech-settings.js";

export type { MutableDaemonConfig, MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";

type MutableDaemonConfig = import("@getpaseo/protocol/messages").MutableDaemonConfig;
type MutableDaemonConfigPatch = import("@getpaseo/protocol/messages").MutableDaemonConfigPatch;
type ProviderOverride = import("./agent/provider-launch-config.js").ProviderOverride;

interface SupportedMutableConfigPatch {
  replaceProviders?: MutableDaemonConfig["providers"];
  /** Providers whose `env` in `providers` replaces, rather than merges into, the current env. */
  replaceProviderEnv?: string[];
  relay?: { enabled?: boolean; requireProtectedSecurity?: boolean };
  mcp?: { injectIntoAgents?: boolean };
  usage?: { enabled: boolean };
  /** Kept in memory and in its own file (questions/extraction-file.ts); never in config.json. */
  questionExtraction?: MutableDaemonConfig["questionExtraction"];
  /** Kept in memory and in its own file (agent/bypass-approvals.ts). */
  bypassApprovals?: MutableDaemonConfig["bypassApprovals"];
  /** Kept in memory and in its own file (questions/reminder.ts); never in config.json. */
  questionReminder?: MutableDaemonConfig["questionReminder"];
  browserTools?: { enabled?: boolean };
  providers?: MutableDaemonConfig["providers"];
  removeProviders?: string[];
  metadataGeneration?: MutableDaemonConfig["metadataGeneration"];
  autoArchiveAfterMerge?: boolean;
  enableTerminalAgentHooks?: boolean;
  idleRuntimeCleanup?: boolean;
  blockedWorkReview?: boolean;
  resumeOnStartup?: boolean;
  resumePrompt?: string;
  appendSystemPrompt?: string;
  terminalProfiles?: MutableDaemonConfig["terminalProfiles"];
  installationResourceBindings?: MutableDaemonConfig["installationResourceBindings"];
  installationProjectPolicies?: MutableDaemonConfig["installationProjectPolicies"];
  primaryConnection?: MutableDaemonConfig["primaryConnection"];
  installationPrimaryConnection?: MutableDaemonConfig["installationPrimaryConnection"];
  installationPrimaryConnectionSupported?: boolean;
  installationPrimaryConnectionAutomatic?: boolean;
  timeZone?: MutableDaemonConfig["timeZone"];
  /** Kept in memory and in its own file; never merged into config.json. */
  accountOrderMoves?: MutableDaemonConfig["accountOrderMoves"];
  /** Kept in memory and in its own file (paid-usage-file.ts); never merged into config.json. */
  paidUsage?: MutableDaemonConfig["paidUsage"];
  /** Only the controls changed; merged into the current choice (pickUsageRolloverPatch). */
  usageRollover?: UsageRolloverPatch;
  agentProfiles?: MutableDaemonConfig["agentProfiles"];
  sharedProviderPreferences?: MutableDaemonConfig["sharedProviderPreferences"];
  skills?: MutableDaemonConfig["skills"];
  pluginsEnabled?: boolean;
  plugins?: MutableDaemonConfig["plugins"];
  features?: SpeechSettingsPatch;
  /** Replaces the stored policy whole; null clears it. */
  accountQuotaPolicy?: AccountQuotaPolicy | null;
}

function replacementProviderPreferences(patch: SupportedMutableConfigPatch) {
  return patch.sharedProviderPreferences === undefined
    ? {}
    : { sharedProviderPreferences: patch.sharedProviderPreferences };
}

export class ProviderPreferencesConflictError extends Error {
  constructor(readonly currentRevision: number | null) {
    super("Provider preferences changed on another device. Reload the editor before saving.");
    this.name = "ProviderPreferencesConflictError";
  }
}
/** Concurrent local writes during an authority read repeat it this many times in total. */
const INSTALLATION_AUTHORITY_READ_ATTEMPTS = 3;

const SPEECH_PERSISTED_PATHS = ["features.dictation", "features.voiceMode"];

interface LoggerLike {
  child(bindings: Record<string, unknown>): LoggerLike;
  info(...args: unknown[]): void;
}

export interface DaemonConfigChangeDetails {
  removedProviders: readonly string[];
}

const OriginAdmissionSchema = DaemonOriginAdmissionInputSchema.extend({
  origin: z.string().refine((value) => {
    try {
      const url = new URL(value);
      const supported = url.protocol === "https:" || url.protocol === "http:";
      return supported && url.origin === value && !url.username && !url.password;
    } catch {
      return false;
    }
  }, "Expected a canonical HTTP or HTTPS origin without credentials, path or query"),
}).strict();

export type OriginAdmissionInput = z.infer<typeof OriginAdmissionSchema>;

export interface OriginAdmissionResult {
  addedToPersisted: boolean;
  addedToActive: boolean;
  persistedOrigins: string[];
  activeOrigins: string[];
}

export class OriginAdmissionUnavailableError extends Error {
  constructor() {
    super("Origin admission requires an active field owner and no launch override.");
    this.name = "OriginAdmissionUnavailableError";
  }
}

export interface DaemonConfigReloadResult {
  appliedPaths: string[];
  restartRequiredPaths: string[];
  overrideControlledPaths: string[];
}

export interface DaemonConfigReloadSource {
  resolve(persisted: PersistedConfig): {
    mutable: MutableDaemonConfig;
    overrideControlledPaths: readonly string[];
  };
}

type ConfigListener = (config: MutableDaemonConfig, details: DaemonConfigChangeDetails) => void;
type ConfigApplyRollback = () => void;
type ConfigApplyListener = (
  config: MutableDaemonConfig,
  previous: MutableDaemonConfig,
  details: DaemonConfigChangeDetails,
) => ConfigApplyRollback;
type FieldChangeHandler = (value: unknown) => void;

interface AppliedFieldChange {
  handler: FieldChangeHandler;
  previousValue: unknown;
}

function getLogger(logger: LoggerLike | undefined): LoggerLike | undefined {
  return logger?.child({ module: "daemon-config-store" });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge<T extends Record<string, unknown>>(
  current: T,
  patch: Record<string, unknown>,
): T {
  const next: Record<string, unknown> = { ...current };

  for (const [key, patchValue] of Object.entries(patch)) {
    if (patchValue === undefined) {
      continue;
    }
    const currentValue = next[key];
    if (isRecord(currentValue) && isRecord(patchValue)) {
      next[key] = deepMerge(currentValue, patchValue);
      continue;
    }
    next[key] = patchValue;
  }

  return next as T;
}

/** deepMerge adds env names; a replacement must also drop names absent from the patch. */
function replaceMergedProviderEnv(
  merged: MutableDaemonConfig,
  providers: MutableDaemonConfig["providers"] | undefined,
  ids: readonly string[],
): void {
  for (const id of ids) {
    const env = providers?.[id]?.env;
    const provider = merged.providers[id];
    if (env && provider) provider.env = structuredClone(env);
  }
}

function omitProvidersFromConfig<T extends { providers?: Record<string, unknown> }>(
  config: T,
  providers: readonly string[],
): T {
  if (providers.length === 0 || !config.providers) {
    return config;
  }

  let changed = false;
  const nextProviders = { ...config.providers };
  for (const provider of providers) {
    if (provider in nextProviders) {
      delete nextProviders[provider];
      changed = true;
    }
  }

  return changed ? ({ ...config, providers: nextProviders } as T) : config;
}

function omitMetadataGenerationProvidersFromConfig<
  T extends { metadataGeneration?: { providers?: Array<{ provider?: unknown }> } },
>(config: T, providers: readonly string[]): T {
  if (providers.length === 0 || !config.metadataGeneration?.providers) {
    return config;
  }

  const removedProviderIds = new Set(providers);
  const nextProviders = config.metadataGeneration.providers.filter((entry) => {
    return typeof entry.provider !== "string" || !removedProviderIds.has(entry.provider);
  });
  if (nextProviders.length === config.metadataGeneration.providers.length) {
    return config;
  }

  return {
    ...config,
    metadataGeneration: {
      ...config.metadataGeneration,
      providers: nextProviders,
    },
  } as T;
}

function omitProvidersFromOverrides(
  overrides: Record<string, ProviderOverride> | undefined,
  providers: readonly string[],
): Record<string, ProviderOverride> | undefined {
  if (!overrides) {
    return undefined;
  }

  const nextOverrides = { ...overrides };
  for (const provider of providers) {
    delete nextOverrides[provider];
  }

  return Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined;
}

function getValueAtPath(config: MutableDaemonConfig, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>((value, segment) => (isRecord(value) ? value[segment] : undefined), config);
}

/** JSON equality that ignores object key order, so a reordered provider map is not a change. */
function isEqualValue(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function canonicalJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.entries(entry).sort(([left], [right]) => compareKeys(left, right)),
        )
      : entry,
  );
}

function compareKeys(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

const RELOADABLE_PATHS = [
  "daemon.relay.enabled",
  "daemon.relay.requireProtectedSecurity",
  "daemon.mcp.enabled",
  "daemon.mcp.injectIntoAgents",
  "daemon.usage.enabled",
  "daemon.browserTools.enabled",
  "daemon.hostnames",
  "daemon.cors.allowedOrigins",
  "daemon.trustedProxies",
  "daemon.git.maxProcessesPerSecond",
  "daemon.git.maxProcessConcurrency",
  "daemon.autoArchiveAfterMerge",
  "daemon.enableTerminalAgentHooks",
  "daemon.appendSystemPrompt",
  "daemon.terminalProfiles",
  "daemon.installationResourceBindings",
  "daemon.installationProjectPolicies",
  "daemon.primaryConnection",
  "daemon.installationPrimaryConnection",
  "daemon.installationPrimaryConnectionSupported",
  "daemon.installationPrimaryConnectionAutomatic",
  "daemon.timeZone",
  "daemon.agentProfiles",
  "daemon.sharedProviderPreferences",
  "daemon.accountQuotaPolicy",
  "app.baseUrl",
  "agents.idleRuntimeCleanup",
  "agents.blockedWorkReview",
  "agents.resumeOnStartup",
  "agents.resumePrompt",
  "agents.providers",
  "agents.catalogRefreshTimeoutMs",
  "agents.metadataGeneration",
  "agents.skills.selection",
  "pluginsEnabled",
] as const;

const PERSISTED_TO_MUTABLE_PATH = new Map<string, string>([
  ["daemon.relay.enabled", "relay.enabled"],
  ["daemon.relay.requireProtectedSecurity", "relay.requireProtectedSecurity"],
  ["daemon.mcp.enabled", "mcp.enabled"],
  ["daemon.mcp.injectIntoAgents", "mcp.injectIntoAgents"],
  ["daemon.usage.enabled", "usage.enabled"],
  ["daemon.browserTools.enabled", "browserTools.enabled"],
  ["daemon.hostnames", "hostnames"],
  ["daemon.cors.allowedOrigins", "cors.allowedOrigins"],
  ["daemon.trustedProxies", "trustedProxies"],
  ["daemon.git.maxProcessesPerSecond", "git.maxProcessesPerSecond"],
  ["daemon.git.maxProcessConcurrency", "git.maxProcessConcurrency"],
  ["daemon.autoArchiveAfterMerge", "autoArchiveAfterMerge"],
  ["daemon.enableTerminalAgentHooks", "enableTerminalAgentHooks"],
  ["daemon.appendSystemPrompt", "appendSystemPrompt"],
  ["daemon.terminalProfiles", "terminalProfiles"],
  ["daemon.installationResourceBindings", "installationResourceBindings"],
  ["daemon.installationProjectPolicies", "installationProjectPolicies"],
  ["daemon.primaryConnection", "primaryConnection"],
  ["daemon.installationPrimaryConnection", "installationPrimaryConnection"],
  ["daemon.installationPrimaryConnectionSupported", "installationPrimaryConnectionSupported"],
  ["daemon.installationPrimaryConnectionAutomatic", "installationPrimaryConnectionAutomatic"],
  ["daemon.timeZone", "timeZone"],
  ["daemon.agentProfiles", "agentProfiles"],
  ["daemon.sharedProviderPreferences", "sharedProviderPreferences"],
  ["daemon.accountQuotaPolicy", "accountQuotaPolicy"],
  ["app.baseUrl", "app.baseUrl"],
  ["agents.idleRuntimeCleanup", "idleRuntimeCleanup"],
  ["agents.blockedWorkReview", "blockedWorkReview"],
  ["agents.resumeOnStartup", "resumeOnStartup"],
  ["agents.resumePrompt", "resumePrompt"],
  ["agents.providers", "providers"],
  ["agents.catalogRefreshTimeoutMs", "catalogRefreshTimeoutMs"],
  ["agents.metadataGeneration", "metadataGeneration"],
  ["agents.skills.selection", "skills.selection"],
  ["pluginsEnabled", "pluginsEnabled"],
]);

function pathBelongsTo(path: string, owner: string): boolean {
  return path === owner || path.startsWith(`${owner}.`);
}

function diffPaths(previous: unknown, next: unknown, prefix = ""): string[] {
  if (isEqualValue(previous, next)) return [];
  if (!isRecord(previous) || !isRecord(next)) {
    if (isRecord(previous)) return leafPaths(previous, prefix);
    if (isRecord(next)) return leafPaths(next, prefix);
    return prefix ? [prefix] : [];
  }

  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  return Array.from(keys).flatMap((key) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return diffPaths(previous[key], next[key], path);
  });
}

function leafPaths(record: Record<string, unknown>, prefix: string): string[] {
  return Object.entries(record).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return isRecord(value) ? leafPaths(value, path) : [path];
  });
}

function compactOwnedPaths(paths: readonly string[], owners: readonly string[]): string[] {
  const compacted = new Set<string>();
  for (const path of paths) {
    const owner = owners.find((candidate) => pathBelongsTo(path, candidate));
    compacted.add(owner ?? path);
  }
  return Array.from(compacted).sort();
}

/** Whether a patch changes a daemon's read-only copy of a coordinator-owned setting. */
function changesInstallationCopies(
  current: MutableDaemonConfig,
  patch: MutableDaemonConfigPatch,
): boolean {
  return (
    changesProjectPolicies(current, patch) ||
    changesPrimaryConnectionCopy(current, patch) ||
    changesTimeZone(current, patch) ||
    changesAccountOrderMoves(current, patch) ||
    changesPaidUsage(current, patch)
  );
}

/** Only the two documented fields, replaced whole. */
function pickAccountOrderMovesPatch(patch: {
  accountOrderMoves?: MutableDaemonConfig["accountOrderMoves"];
}): SupportedMutableConfigPatch {
  const moves = patch.accountOrderMoves;
  return moves === undefined
    ? {}
    : { accountOrderMoves: { enabled: moves.enabled, afterLast: moves.afterLast } };
}

/** The mode and the per-account choices, replaced whole. */
function pickPaidUsagePatch(patch: {
  paidUsage?: MutableDaemonConfig["paidUsage"];
}): SupportedMutableConfigPatch {
  const paid = patch.paidUsage;
  return paid === undefined
    ? {}
    : { paidUsage: { mode: paid.mode, accounts: { ...paid.accounts } } };
}

/** The rollover change as sent; it is merged into the current choice when it is applied. */
function passUsageRolloverPatch(patch: {
  usageRollover?: UsageRolloverPatch;
}): SupportedMutableConfigPatch {
  return patch.usageRollover === undefined ? {} : { usageRollover: { ...patch.usageRollover } };
}

/**
 * "When a thread runs out of usage": only the controls the patch names change; the rest keep the
 * value in force at this write, so two screens never overwrite each other's choice.
 */
function pickUsageRolloverPatch(
  patch: { usageRollover?: UsageRolloverPatch },
  current: MutableDaemonConfig["usageRollover"],
): SupportedMutableConfigPatch {
  const change = patch.usageRollover;
  if (change === undefined) return {};
  const base = current ?? UNSET_USAGE_ROLLOVER;
  return {
    usageRollover: {
      nextModel: change.nextModel ?? base.nextModel,
      gateways: change.gateways ?? base.gateways,
      extraUsageMustBeOff: change.extraUsageMustBeOff ?? base.extraUsageMustBeOff ?? false,
    },
  };
}

interface OwnFileChange {
  save: () => void;
  undo: () => void;
}

/** How to save a changed choice kept in its own file, and how to put the earlier one back. */
function ownFileChange<K extends "questionExtraction" | "bypassApprovals" | "questionReminder">(
  key: K,
  write: (paseoHome: string, choice: NonNullable<MutableDaemonConfig[K]>) => void,
  paseoHome: string,
  { [key]: previous }: MutableDaemonConfig,
  { [key]: next }: MutableDaemonConfig,
): OwnFileChange[] {
  if (!next || isEqualValue(next, previous)) return [];
  return [
    {
      save: () => write(paseoHome, next),
      undo: () => {
        if (previous) write(paseoHome, previous);
      },
    },
  ];
}

function ownFileChanges(
  paseoHome: string,
  current: MutableDaemonConfig,
  next: MutableDaemonConfig,
): OwnFileChange[] {
  return [
    ...ownFileChange("questionExtraction", writeQuestionExtractionFile, paseoHome, current, next),
    ...ownFileChange("bypassApprovals", writeBypassApprovalsFile, paseoHome, current, next),
    // Putting back "on" starts its wait again, which only delays reminders already due.
    ...ownFileChange(
      "questionReminder",
      (home, choice) => writeQuestionReminderFile(home, choice, Date.now()),
      paseoHome,
      current,
      next,
    ),
  ];
}

function pickProjectPolicies(patch: MutableDaemonConfigPatch): SupportedMutableConfigPatch {
  return patch.installationProjectPolicies === undefined
    ? {}
    : { installationProjectPolicies: patch.installationProjectPolicies };
}

/** Both values are replaced whole, so a choice without a profile drops the previous profile. */
function pickPrimaryConnection(
  patch: Pick<
    SupportedMutableConfigPatch,
    | "primaryConnection"
    | "installationPrimaryConnection"
    | "installationPrimaryConnectionSupported"
    | "installationPrimaryConnectionAutomatic"
  >,
): SupportedMutableConfigPatch {
  const picked: SupportedMutableConfigPatch = {};
  if (patch.primaryConnection !== undefined) picked.primaryConnection = patch.primaryConnection;
  if (patch.installationPrimaryConnection !== undefined)
    picked.installationPrimaryConnection = patch.installationPrimaryConnection;
  if (patch.installationPrimaryConnectionSupported !== undefined)
    picked.installationPrimaryConnectionSupported = patch.installationPrimaryConnectionSupported;
  if (patch.installationPrimaryConnectionAutomatic !== undefined)
    picked.installationPrimaryConnectionAutomatic = patch.installationPrimaryConnectionAutomatic;
  return picked;
}

function pickRelayPatch(
  relay: MutableDaemonConfigPatch["relay"],
): Pick<SupportedMutableConfigPatch, "relay"> {
  const picked: NonNullable<SupportedMutableConfigPatch["relay"]> = {
    ...(relay?.enabled !== undefined ? { enabled: relay.enabled } : {}),
    ...(relay?.requireProtectedSecurity !== undefined
      ? { requireProtectedSecurity: relay.requireProtectedSecurity }
      : {}),
  };
  return Object.keys(picked).length > 0 ? { relay: picked } : {};
}

function pickPluginPatch(patch: MutableDaemonConfigPatch) {
  return {
    ...(patch.pluginsEnabled !== undefined ? { pluginsEnabled: patch.pluginsEnabled } : {}),
    ...(patch.plugins !== undefined ? { plugins: patch.plugins } : {}),
    ...(patch.features !== undefined ? { features: patch.features } : {}),
  };
}

function pickSupportedPatchFields(patch: MutableDaemonConfigPatch): SupportedMutableConfigPatch {
  return {
    ...pickRelayPatch(patch.relay),
    usage: patch.usage,
    questionExtraction: patch.questionExtraction,
    bypassApprovals: patch.bypassApprovals,
    questionReminder: patch.questionReminder,
    ...(patch.mcp?.injectIntoAgents !== undefined
      ? { mcp: { injectIntoAgents: patch.mcp.injectIntoAgents } }
      : {}),
    ...(patch.browserTools?.enabled !== undefined
      ? { browserTools: { enabled: patch.browserTools.enabled } }
      : {}),
    ...(patch.providers !== undefined ? { providers: patch.providers } : {}),
    skills: patch.skills,
    ...(patch.removeProviders !== undefined ? { removeProviders: patch.removeProviders } : {}),
    ...(patch.metadataGeneration?.providers !== undefined
      ? { metadataGeneration: { providers: patch.metadataGeneration.providers } }
      : {}),
    ...(patch.autoArchiveAfterMerge !== undefined
      ? { autoArchiveAfterMerge: patch.autoArchiveAfterMerge }
      : {}),
    ...(patch.enableTerminalAgentHooks !== undefined
      ? { enableTerminalAgentHooks: patch.enableTerminalAgentHooks }
      : {}),
    ...(patch.resumeOnStartup !== undefined ? { resumeOnStartup: patch.resumeOnStartup } : {}),
    ...(patch.resumePrompt !== undefined ? { resumePrompt: patch.resumePrompt } : {}),
    ...(patch.idleRuntimeCleanup !== undefined
      ? { idleRuntimeCleanup: patch.idleRuntimeCleanup }
      : {}),
    ...(patch.blockedWorkReview !== undefined
      ? { blockedWorkReview: patch.blockedWorkReview }
      : {}),
    ...(patch.appendSystemPrompt !== undefined
      ? { appendSystemPrompt: patch.appendSystemPrompt }
      : {}),
    ...(patch.terminalProfiles !== undefined ? { terminalProfiles: patch.terminalProfiles } : {}),
    ...(patch.installationResourceBindings !== undefined
      ? { installationResourceBindings: patch.installationResourceBindings }
      : {}),
    ...pickProjectPolicies(patch),
    ...pickPrimaryConnection(patch),
    ...pickTimeZonePatch(patch),
    ...pickAccountOrderMovesPatch(patch),
    ...pickPaidUsagePatch(patch),
    ...(patch.agentProfiles !== undefined ? { agentProfiles: patch.agentProfiles } : {}),
    ...(patch.sharedProviderPreferences !== undefined
      ? { sharedProviderPreferences: patch.sharedProviderPreferences }
      : {}),
    ...passUsageRolloverPatch(patch),
    ...pickPluginPatch(patch),
    ...pickAccountQuotaPolicyPatch(patch),
  };
}

/** A stored policy is replaced whole, never merged; null removes it. */
function replaceAccountQuotaPolicy(
  target: { accountQuotaPolicy?: MutableDaemonConfig["accountQuotaPolicy"] },
  patch: Pick<SupportedMutableConfigPatch, "accountQuotaPolicy">,
): void {
  if (patch.accountQuotaPolicy === null) delete target.accountQuotaPolicy;
  else if (patch.accountQuotaPolicy) target.accountQuotaPolicy = patch.accountQuotaPolicy;
}

/**
 * Account quota policy is stored, not enforced (#518). Patches are parsed into the strict,
 * bounded version 1 shape here, before anything is merged or written, so a refused policy
 * leaves both the file and the live config unchanged.
 */
function pickAccountQuotaPolicyPatch(patch: MutableDaemonConfigPatch): SupportedMutableConfigPatch {
  const value = patch.accountQuotaPolicy;
  if (value === undefined) return {};
  return { accountQuotaPolicy: value === null ? null : parseAccountQuotaPolicyPatch(value) };
}

export function applyMutableProviderConfigToOverrides(
  baseOverrides: Record<string, ProviderOverride> | undefined,
  mutableProviders: MutableDaemonConfig["providers"] | undefined,
): Record<string, ProviderOverride> | undefined {
  if (!baseOverrides && (!mutableProviders || Object.keys(mutableProviders).length === 0)) {
    return undefined;
  }

  const nextOverrides: Record<string, ProviderOverride> = { ...baseOverrides };
  for (const [providerId, providerConfig] of Object.entries(mutableProviders ?? {})) {
    const previousOverride = nextOverrides[providerId];
    const parsedOverride = ProviderOverrideSchema.strip().parse(providerConfig);
    nextOverrides[providerId] = {
      ...previousOverride,
      ...parsedOverride,
      ...(parsedOverride.paseoTools
        ? {
            paseoTools: {
              ...previousOverride?.paseoTools,
              ...parsedOverride.paseoTools,
            },
          }
        : {}),
    };
  }

  return nextOverrides;
}

function assertGatewayBindingMatchesDefinition(
  provider: MutableDaemonConfig["providers"][string],
  definition: InstallationProvider,
) {
  const setup = definition.accountSetup;
  if (provider.gateway === undefined && setup?.provider !== "gateway") return;
  const binding = ProviderOverrideSchema.parse(provider);
  if (
    setup?.provider !== "gateway" ||
    !binding.gateway ||
    binding.env?.ANTHROPIC_BASE_URL !== setup.address ||
    Boolean(binding.gateway.plainHttp) !== Boolean(setup.plainHttp)
  )
    throw new InstallationSettingsAdmissionError(
      "This gateway binding must match its shared definition.",
    );
}

export class DaemonConfigStore {
  private mutations: Promise<unknown> = Promise.resolve();
  private current: MutableDaemonConfig;
  private registeredProviderDefaults: MutableDaemonConfig["providers"] = {};
  private installationSettingsReader: InstallationSettingsReader | undefined;
  private readonly paseoHome: string;
  private readonly logger: LoggerLike | undefined;
  private readonly changeListeners = new Set<ConfigListener>();
  private readonly applyListeners = new Set<ConfigApplyListener>();
  private readonly fieldChangeHandlers = new Map<string, Set<FieldChangeHandler>>();
  private originOwnerRevision = 0;
  private readonly relayEnabledMutable: boolean;
  private readonly reloadSource: DaemonConfigReloadSource | undefined;
  private readonly startupPersisted: PersistedConfig;
  private readonly speechOwner: SpeechSettingsOwner | undefined;
  private lastKnownPersisted: PersistedConfig;

  constructor(
    paseoHome: string,
    initial: MutableDaemonConfig,
    logger?: LoggerLike,
    options: {
      installationSettingsReader?: InstallationSettingsReader;
      relayEnabledMutable?: boolean;
      reloadSource?: DaemonConfigReloadSource;
      startupPersisted?: PersistedConfig;
      speech?: SpeechSettingsOwner;
    } = {},
  ) {
    this.paseoHome = paseoHome;
    this.installationSettingsReader = options.installationSettingsReader;
    this.logger = getLogger(logger);
    this.relayEnabledMutable = options.relayEnabledMutable ?? true;
    this.reloadSource = options.reloadSource;
    this.speechOwner = options.speech;
    this.startupPersisted = options.startupPersisted ?? loadPersistedConfig(paseoHome, this.logger);
    this.lastKnownPersisted = this.startupPersisted;
    if (!this.startupPersisted.daemon?.sharedProviderPreferences?.installation) {
      const released = releaseSpeechCredentials(this.startupPersisted);
      if (!isEqualValue(released, this.startupPersisted)) {
        withPersistedConfigWriter(
          this.paseoHome,
          (writer) => {
            // Startup may have an injected snapshot. Never replace unrelated pending disk edits.
            if (isEqualValue(writer.read(), this.startupPersisted)) writer.save(released);
          },
          this.logger,
        );
        this.lastKnownPersisted = released;
      }
    }
    const managedByCoordinator = Boolean(
      this.lastKnownPersisted.daemon?.sharedProviderPreferences?.installation ||
      initial.sharedProviderPreferences?.installation,
    );
    this.current = MutableDaemonConfigSchema.parse({
      ...initial,
      // Always present, so the coordinator sees this daemon follows the setting. Startup reads
      // the daemon's own file into `initial`; see moves-file.ts.
      accountOrderMoves: initial.accountOrderMoves ?? { ...UNSET_ACCOUNT_ORDER_MOVES },
      // Always present, so the coordinator sends an account's floor (`moveOnAtPct`) only to a
      // daemon that reads it. Never stored: it says what this build understands.
      accountOrderFloor: true,
      // Same: always present, read at startup from paid-usage.json (paid-usage-file.ts).
      // A daemon under a coordinator fails closed to Wait until the coordinator projects it.
      paidUsage:
        initial.paidUsage ??
        (managedByCoordinator ? { mode: "wait", accounts: {} } : structuredClone(UNSET_PAID_USAGE)),
      // Always present, so clients see this daemon follows the setting. Read at startup from
      // usage-rollover.json (usage-rollover-file.ts); the daemon's own, under a coordinator too.
      // `extraUsageMustBeOff` is always reported, so clients see this daemon follows it.
      usageRollover: {
        ...(initial.usageRollover ?? UNSET_USAGE_ROLLOVER),
        extraUsageMustBeOff: initial.usageRollover?.extraUsageMustBeOff ?? false,
      },
      relay: initial.relay ?? { enabled: true },
      ...this.readSpeech(this.lastKnownPersisted),
    });
  }

  public registerProviderDefaults(providerIds: readonly string[]): void {
    const defaults = Object.fromEntries(
      providerIds.filter((id) => !Object.hasOwn(this.current.providers, id)).map((id) => [id, {}]),
    );
    this.registeredProviderDefaults = { ...this.registeredProviderDefaults, ...defaults };
    this.current = { ...this.current, providers: { ...defaults, ...this.current.providers } };
  }

  public get(): MutableDaemonConfig {
    return this.current;
  }

  public hasOriginAdmissionOwner(): boolean {
    return Boolean(this.reloadSource && this.fieldChangeHandlers.get("cors.allowedOrigins")?.size);
  }

  public inspectOriginAdmission(): DaemonOriginAdmissionState {
    return withPersistedConfigWriter(
      this.paseoHome,
      (writer) => {
        const persisted = writer.read();
        const active = structuredClone(this.current);
        let state: DaemonOriginAdmissionState["state"] = "ready";
        let reason: string | null = null;
        try {
          this.captureOriginAdmissionOwner(persisted)();
        } catch (error) {
          if (!(error instanceof OriginAdmissionUnavailableError)) throw error;
          state = "unavailable";
          reason = error.message;
        }
        if (!active.cors) {
          state = "unavailable";
          reason = "Active origin configuration is unavailable.";
        }
        const activeMatches = isEqualValue(this.current, active);
        const diskMatches = isEqualValue(writer.read(), persisted);
        if (!activeMatches || !diskMatches) throw new ConfigWriterError("stale_input", false);
        return {
          state,
          reason,
          persistedOrigins: [...(persisted.daemon?.cors?.allowedOrigins ?? [])],
          activeOrigins: active.cors ? [...active.cors.allowedOrigins] : null,
        };
      },
      this.logger,
    );
  }

  /** Change only the origin field; pending disk settings must not become active. */
  public admitOrigin(input: OriginAdmissionInput): OriginAdmissionResult {
    const captured = OriginAdmissionSchema.parse(input);
    let activeAttempted = false;
    try {
      return withPersistedConfigWriter(
        this.paseoHome,
        (writer) => {
          const persisted = writer.read();
          const previous = structuredClone(this.current);
          const persistedOrigins = persisted.daemon?.cors?.allowedOrigins ?? [];
          if (!previous.cors) throw new OriginAdmissionUnavailableError();
          const activeOrigins = previous.cors.allowedOrigins;
          const persistedMatches = isEqualValue(
            persistedOrigins,
            captured.expectedPersistedOrigins,
          );
          const activeMatches = isEqualValue(activeOrigins, captured.expectedActiveOrigins);
          if (!persistedMatches || !activeMatches)
            throw new ConfigWriterError("stale_input", false);
          const assertOwner = this.captureOriginAdmissionOwner(persisted);
          if (!isEqualValue(this.current, previous))
            throw new ConfigWriterError("stale_input", false);

          const addedToPersisted = !persistedOrigins.includes(captured.origin);
          const addedToActive = !activeOrigins.includes(captured.origin);
          const nextPersistedOrigins = [...persistedOrigins];
          const nextActiveOrigins = [...activeOrigins];
          if (addedToPersisted) nextPersistedOrigins.push(captured.origin);
          if (addedToActive) nextActiveOrigins.push(captured.origin);
          const nextPersisted: PersistedConfig = {
            ...persisted,
            daemon: {
              ...persisted.daemon,
              cors: { ...persisted.daemon?.cors, allowedOrigins: nextPersistedOrigins },
            },
          };
          const nextActive = {
            ...previous,
            cors: { ...previous.cors, allowedOrigins: nextActiveOrigins },
          };
          assertOwner();
          if (addedToPersisted) writer.save(nextPersisted);
          assertOwner();
          if (addedToActive) {
            activeAttempted = true;
            this.applyReplacement(structuredClone(nextActive), { removedProviders: [] });
            assertOwner();
          }
          const expectedPersisted = addedToPersisted ? nextPersisted : persisted;
          const persistedVerified = isEqualValue(writer.read(), expectedPersisted);
          const activeVerified = isEqualValue(this.current, nextActive);
          if (!persistedVerified || !activeVerified)
            throw new ConfigWriterError("uncertain", addedToPersisted);
          assertOwner();
          this.lastKnownPersisted = {
            ...this.lastKnownPersisted,
            daemon: {
              ...this.lastKnownPersisted.daemon,
              cors: {
                ...this.lastKnownPersisted.daemon?.cors,
                allowedOrigins: [...nextPersistedOrigins],
              },
            },
          };
          return {
            addedToPersisted,
            addedToActive,
            persistedOrigins: [...nextPersistedOrigins],
            activeOrigins: [...nextActiveOrigins],
          };
        },
        this.logger,
      );
    } catch (cause) {
      if (!activeAttempted) throw cause;
      if (cause instanceof ConfigWriterError && cause.code === "uncertain") throw cause;
      const writeAttempted = cause instanceof ConfigWriterError && cause.writeAttempted;
      throw new ConfigWriterError("uncertain", writeAttempted, { cause });
    }
  }

  private captureOriginAdmissionOwner(persisted: PersistedConfig): () => void {
    const handlers = this.fieldChangeHandlers.get("cors.allowedOrigins");
    if (!this.reloadSource || !handlers?.size) throw new OriginAdmissionUnavailableError();
    const revision = this.originOwnerRevision;
    const capturedHandlers = [...handlers];
    const assertOwner = () => {
      const current = this.fieldChangeHandlers.get("cors.allowedOrigins");
      if (!current) throw new OriginAdmissionUnavailableError();
      const identitiesMatch = capturedHandlers.every((handler) => current.has(handler));
      const registrationMatches = current === handlers && this.originOwnerRevision === revision;
      if (!registrationMatches || current.size !== capturedHandlers.length || !identitiesMatch)
        throw new OriginAdmissionUnavailableError();
    };
    const overrides = this.reloadSource.resolve(structuredClone(persisted)).overrideControlledPaths;
    assertOwner();
    const overridden = overrides.some((owner) =>
      pathBelongsTo("daemon.cors.allowedOrigins", owner),
    );
    if (overridden) throw new OriginAdmissionUnavailableError();
    return assertOwner;
  }

  public patch(
    partial:
      | MutableDaemonConfigPatch
      | ((current: MutableDaemonConfig) => MutableDaemonConfigPatch),
  ): MutableDaemonConfig {
    return this.applyPatch(
      typeof partial === "function" ? partial(structuredClone(this.current)) : partial,
    );
  }

  public async createProviderAccountBinding(
    providerId: string,
    provider: MutableDaemonConfig["providers"][string],
    /**
     * Refuses an existing binding that differs, or returns a repaired entry to write in its place
     * (see createGatewayAccount). Returning nothing keeps the existing entry.
     */
    assertExistingBinding?: (
      existing: Readonly<MutableDaemonConfig["providers"][string]>,
    ) => MutableDaemonConfig["providers"][string] | void,
  ): Promise<MutableDaemonConfig> {
    const admission = await this.readInstallationSettingsAuthority();
    let providers = { [providerId]: provider };
    if (admission) {
      const definitions = admission.settings.providerDefinitions?.filter(
        (definition) => definition.bindings[admission.serverId] === providerId,
      );
      if (!definitions || definitions.length !== 1 || definitions[0].accountId)
        throw new InstallationSettingsAdmissionError(
          "Create this account through the shared provider catalog first.",
        );
      const definition = definitions[0];
      assertGatewayBindingMatchesDefinition(provider, definition);
      if (definition.removed)
        throw new InstallationSettingsAdmissionError(
          "This account was removed from the shared provider catalog.",
        );
      const excluded = admission.settings.resourceExclusions[admission.serverId]?.providerIds ?? [];
      if (excluded.includes(definition.id))
        throw new InstallationSettingsAdmissionError(
          "This account is excluded from this environment.",
        );
      // A new binding must match its definition exactly; a mismatch refuses the creation.
      providers = requireInstallationProviders(
        definitions,
        admission.serverId,
        providers,
        excluded,
      );
    }
    // A competing request may have committed while this request awaited authority. Compare the
    // current binding and write (if absent) without yielding between the two.
    const existing = Object.hasOwn(this.current.providers, providerId)
      ? this.current.providers[providerId]
      : undefined;
    if (assertExistingBinding && existing) {
      const repaired = assertExistingBinding(existing);
      if (!repaired) return this.get();
      return this.applyPatch({ providers: { [providerId]: repaired } }, admission ?? undefined);
    }
    return this.applyPatch({ providers }, admission ?? undefined);
  }

  /**
   * Replace one provider's env, removing names absent from `env`. Persisted provider overrides
   * already replace env as a whole; this keeps the running configuration identical to them.
   * Env is local runtime configuration, never portable installation policy.
   */
  public replaceProviderEnv(providerId: string, env: Record<string, string>): MutableDaemonConfig {
    const provider = this.current.providers[providerId];
    if (!provider || provider.removed) throw new Error("The provider binding does not exist");
    return this.applySupportedPatch({
      providers: { [providerId]: { env: structuredClone(env) } },
      replaceProviderEnv: [providerId],
    });
  }

  /** Installation transport only. Ordinary config reads always redact speech keys. */
  public readSpeechSecrets(adopt = true): Record<string, Record<string, string>> {
    if (!adopt) return readPersistedSpeechSecrets(this.lastKnownPersisted);
    return (
      this.speechOwner?.readSecrets?.(this.lastKnownPersisted) ??
      readSpeechSecretSettings(this.lastKnownPersisted, {})
    );
  }

  public replaceSpeechSecrets(site: SpeechSecretSite, values: Record<string, string>): void {
    const fields = {
      apiKey: values.apiKey ?? null,
      baseUrl: values.baseUrl ?? null,
      credentialsManaged: true,
    };
    let features: SpeechSettingsPatch;
    if (site === "dictation.stt") features = { dictation: { stt: fields } };
    else if (site === "voiceMode.stt") features = { voiceMode: { stt: fields } };
    else features = { voiceMode: { tts: fields } };
    this.applySupportedPatch({ features });
  }

  public releaseSpeechSecretManagement(site: SpeechSecretSite): void {
    let features: SpeechSettingsPatch;
    const fields = { credentialsManaged: null };
    if (site === "dictation.stt") features = { dictation: { stt: fields } };
    else if (site === "voiceMode.stt") features = { voiceMode: { stt: fields } };
    else features = { voiceMode: { tts: fields } };
    this.applySupportedPatch({ features });
  }

  public async patchFromClient(partial: MutableDaemonConfigPatch): Promise<MutableDaemonConfig> {
    const parsed = MutableDaemonConfigPatchSchema.parse(partial);
    assertClientGatewayEdits(this.current.providers, parsed.providers);
    const before = this.current;
    const binding = before.sharedProviderPreferences?.installation;
    const speechSites = [
      parsed.features?.dictation?.stt,
      parsed.features?.voiceMode?.stt,
      parsed.features?.voiceMode?.tts,
    ];
    if (
      binding &&
      speechSites.some(
        (site) =>
          site &&
          (Object.hasOwn(site, "apiKey") ||
            Object.hasOwn(site, "baseUrl") ||
            Object.hasOwn(site, "credentialsManaged")),
      )
    )
      throw new InstallationSettingsAdmissionError(
        "Use the shared Voice settings to change API keys and base URLs.",
      );
    if (binding && parsed.plugins !== undefined && !isEqualValue(parsed.plugins, before.plugins))
      throw new InstallationSettingsAdmissionError(
        "Use the shared plugin controls and environment binding operations to change plugins.",
      );
    if (
      !binding ||
      (!changesInstallationSettings(before, parsed) &&
        !changesInstallationProviders(before, parsed) &&
        !changesInstallationCopies(before, parsed))
    )
      return this.patch(parsed);
    const admission = await this.readInstallationSettingsAuthority();
    if (this.current !== before)
      throw new InstallationSettingsAdmissionError(
        "Daemon settings changed while verifying installation authority. Read them again before retrying.",
      );
    return this.applyPatch(parsed, admission ?? undefined);
  }

  /**
   * Re-reads whether the coordinator owns the primary connection, so a daemon that moved back
   * to an older coordinator stops waiting for a choice it can never receive. A failed read keeps
   * the last known answer. Turning support on also takes the coordinator's choice from the same
   * answer, so the marker never pairs with a copy older than it. The Automatic marker follows the
   * same answer.
   */
  public async refreshPrimaryConnectionSupport(): Promise<void> {
    if (!this.current.sharedProviderPreferences?.installation) return;
    let admission: InstallationSettingsAdmission | null;
    try {
      admission = await this.readInstallationSettingsAuthority();
    } catch {
      return;
    }
    if (!admission) return;
    const marker = reconciledSupportMarker(this.current, {}, admission);
    const automatic = reconciledAutomaticMarker(this.current, {}, admission);
    if (marker === undefined && automatic === undefined) return;
    this.applyPatch(
      marker === true || automatic === true
        ? {
            installationPrimaryConnection: localPrimaryConnection(
              admission.settings,
              admission.serverId,
            ),
          }
        : {},
      admission,
    );
  }

  /**
   * Reads the installation's settings authority for the current local settings. Account sync
   * and provider refreshes write local settings while the read is in flight, which would make
   * the answer stale; the read then repeats against the new settings instead of failing a
   * sign-in the owner cannot retry meaningfully. Persistent churn still fails.
   */
  public async readInstallationSettingsAuthority(): Promise<InstallationSettingsAdmission | null> {
    for (let attempt = 1; ; attempt += 1) {
      const before = this.current;
      const binding = before.sharedProviderPreferences?.installation;
      if (!binding) return null;
      this.installationSettingsReader ??= createInstallationSettingsReader(
        process.env.VORTEO_INSTALLATION_CLIENT_CONFIG,
      );
      const admission = await this.installationSettingsReader.read(binding);
      if (this.current === before) return this.checkInstallationAdmission(admission, binding);
      if (attempt >= INSTALLATION_AUTHORITY_READ_ATTEMPTS)
        throw new InstallationSettingsAdmissionError(
          "Daemon settings changed while verifying installation authority. Read them again before retrying.",
        );
    }
  }

  private checkInstallationAdmission(
    admission: InstallationSettingsAdmission,
    binding: NonNullable<
      NonNullable<MutableDaemonConfig["sharedProviderPreferences"]>["installation"]
    >,
  ): InstallationSettingsAdmission {
    if (
      admission.installationId !== binding.installationId ||
      admission.serverId !== binding.serverId ||
      admission.environment !== binding.environment
    )
      throw new InstallationSettingsAdmissionError(
        "Settings authority returned a different installation or environment.",
      );
    return admission;
  }

  private applyPatch(
    partial: MutableDaemonConfigPatch,
    admission?: InstallationSettingsAdmission,
  ): MutableDaemonConfig {
    const parsed = MutableDaemonConfigPatchSchema.parse(partial);
    if (
      parsed.installationResourceBindings !== undefined &&
      parsed.expectedInstallationResourceRevision !== installationResourceRevision(this.current)
    ) {
      throw new Error(
        "Environment resource bindings changed. Read them again before projecting settings.",
      );
    }
    assertInstallationProviderProjection(this.current, parsed, admission);
    assertInstallationSettingsProjection({ current: this.current, patch: parsed, admission });
    assertProjectPoliciesProjection({ current: this.current, patch: parsed, admission });
    assertPrimaryConnectionProjection({ current: this.current, patch: parsed, admission });
    assertTimeZoneProjection({ current: this.current, patch: parsed, admission });
    assertAccountOrderMovesProjection({ current: this.current, patch: parsed, admission });
    assertPaidUsageProjection({ current: this.current, patch: parsed, admission });
    const marker = reconciledSupportMarker(this.current, parsed, admission);
    if (marker !== undefined) parsed.installationPrimaryConnectionSupported = marker;
    const automatic = reconciledAutomaticMarker(this.current, parsed, admission);
    if (automatic !== undefined) parsed.installationPrimaryConnectionAutomatic = automatic;
    this.validateInstallationProjection(parsed);
    if (parsed.sharedProviderPreferences) {
      const revision = this.current.sharedProviderPreferences?.revision ?? null;
      if (parsed.expectedProviderPreferencesRevision !== revision) {
        throw new ProviderPreferencesConflictError(revision);
      }
      // COMPAT(workflowAliases): added in v0.9.0-beta.2.vorton.39, remove after 2027-04-03 once clients preserve aliases.
      if (
        parsed.sharedProviderPreferences.workflowAliases === undefined &&
        this.current.sharedProviderPreferences?.workflowAliases !== undefined
      ) {
        parsed.sharedProviderPreferences.workflowAliases = structuredClone(
          this.current.sharedProviderPreferences.workflowAliases,
        );
      }
      validateProviderPreferences({
        preferences: parsed.sharedProviderPreferences,
        providers: { ...this.current.providers, ...parsed.providers },
        legacyProfiles: parsed.agentProfiles ?? this.current.agentProfiles ?? [],
      });
      parsed.sharedProviderPreferences.revision = (revision ?? 0) + 1;
    }
    if (
      parsed.expectedAgentProfiles &&
      !isEqualValue(parsed.expectedAgentProfiles, this.current.agentProfiles ?? [])
    ) {
      throw new Error("Profiles changed on another device. Reload the editor before saving.");
    }
    // Old clients replace the list without knowing launch-only fields. Preserve
    // those fields when omitted; newer editors send empty strings to clear them.
    if (parsed.agentProfiles) {
      parsed.agentProfiles = parsed.agentProfiles.map((profile) => {
        if (profile.quotaReservePolicy) parseQuotaReservePolicy(profile.quotaReservePolicy);
        const previous = this.current.agentProfiles?.find((entry) => entry.id === profile.id);
        return {
          // COMPAT(quotaReserveProfile): added in v0.7.2, remove after 2027-03-10 once editors preserve reserve defaults.
          ...(previous?.quotaReservePolicy !== undefined
            ? { quotaReservePolicy: previous.quotaReservePolicy }
            : {}),
          ...(previous?.instructions !== undefined ? { instructions: previous.instructions } : {}),
          ...(previous?.workerProfileIds !== undefined
            ? { workerProfileIds: previous.workerProfileIds }
            : {}),
          ...(previous?.workerProfileId !== undefined
            ? { workerProfileId: previous.workerProfileId }
            : {}),
          ...(previous?.maxWorkers !== undefined ? { maxWorkers: previous.maxWorkers } : {}),
          ...(previous?.uncappedWorkers !== undefined
            ? { uncappedWorkers: previous.uncappedWorkers }
            : {}),
          ...(previous?.isDefault !== undefined ? { isDefault: previous.isDefault } : {}),
          ...profile,
        };
      });
    }
    this.preserveLegacyProfileEdits(parsed);
    const parsedPatch = pickSupportedPatchFields(parsed);
    if (parsed.installationProviderPolicy) {
      const policy = parsed.installationProviderPolicy;
      const serverId = this.current.sharedProviderPreferences!.installation!.serverId;
      parsedPatch.replaceProviders = projectInstallationProviders(
        policy.definitions,
        serverId,
        this.current.providers,
        policy.excludedIds,
      );
    }
    return this.applySupportedPatch(parsedPatch);
  }

  private validateInstallationProjection(patch: MutableDaemonConfigPatch): void {
    const installation = this.current.sharedProviderPreferences?.installation;
    if (installation) {
      if (patch.agentProfiles && !isEqualValue(patch.agentProfiles, this.current.agentProfiles))
        throw new Error(
          "Installation profiles must be edited through the installation coordinator.",
        );
      const target = patch.sharedProviderPreferences;
      if (target) {
        const binding = target.installation;
        if (
          !binding ||
          binding.installationId !== installation.installationId ||
          binding.serverId !== installation.serverId ||
          binding.environment !== installation.environment ||
          binding.revision < installation.revision
        )
          throw new Error("Installation profile cache identity cannot be replaced or downgraded.");
        if (
          binding.revision === installation.revision &&
          !isEqualValue(target.providers, this.current.sharedProviderPreferences?.providers)
        )
          throw new Error(
            "Installation profiles must be edited through the installation coordinator.",
          );
      }
    }
  }

  private preserveLegacyProfileEdits(patch: MutableDaemonConfigPatch): void {
    if (!patch.agentProfiles || patch.sharedProviderPreferences) return;
    const shared = this.current.sharedProviderPreferences;
    if (!shared) return;
    const next = structuredClone(shared);
    let changed = false;
    for (const profile of patch.agentProfiles) {
      const previous = this.current.agentProfiles?.find((entry) => entry.id === profile.id);
      if (!next.legacyProfiles[profile.id] || isEqualValue(profile, previous)) continue;
      // COMPAT(sharedProviderPreferences): added in v0.7.2, remove after 2027-04-01 once legacy editors are retired.
      // An older editor cannot knowingly change every account's workflow. Keep its edited record account-specific.
      delete next.legacyProfiles[profile.id];
      changed = true;
    }
    if (changed) patch.sharedProviderPreferences = { ...next, revision: shared.revision + 1 };
  }

  public initializeProviderPreferences(): MutableDaemonConfig {
    if (this.current.sharedProviderPreferences) return this.current;
    const plan = planProviderPreferencesMigration({
      profiles: this.current.agentProfiles ?? [],
      providers: this.current.providers,
    });
    const directory = join(this.paseoHome, "backups", "provider-preferences-v1");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const receipt = {
      persistedConfig: loadPersistedConfig(this.paseoHome, this.logger),
      profiles: this.current.agentProfiles ?? [],
      report: plan.report,
      proposed: plan.preferences,
    };
    // Write a private recovery receipt before touching configuration. A failed save can retry.
    writeFileSync(join(directory, `${randomUUID()}.json`), JSON.stringify(receipt, null, 2), {
      mode: 0o600,
      flag: "wx",
    });
    return this.patch({
      expectedProviderPreferencesRevision: null,
      sharedProviderPreferences: plan.preferences,
    });
  }

  public setAgentSkillSelection(selection: AgentSkillSelection): Promise<MutableDaemonConfig> {
    return this.patchFromClient({ skills: { selection } });
  }

  private applySupportedPatch(parsedPatch: SupportedMutableConfigPatch): MutableDaemonConfig {
    if (parsedPatch.relay?.enabled !== undefined && !this.relayEnabledMutable) {
      throw new Error(
        "Relay is controlled by a daemon launch override. Remove PASEO_RELAY_ENABLED or the relay CLI flag before changing it here.",
      );
    }
    const {
      removeProviders = [],
      replaceProviderEnv = [],
      features: speechPatch,
      ...configPatch
    } = parsedPatch;
    const removedProviders = Array.from(new Set(removeProviders));
    const installationOwned = Boolean(this.current.sharedProviderPreferences?.installation);
    if (
      installationOwned &&
      removedProviders.length > 0 &&
      configPatch.metadataGeneration === undefined
    )
      configPatch.metadataGeneration = this.current.metadataGeneration;
    assertProviderConfigRemoval({
      paseoHome: this.paseoHome,
      providers: this.current.providers,
      removeProviders: removedProviders,
      ...defaultProviderAccountHomes(),
    });
    const merged = deepMerge(this.current, configPatch);
    delete merged.replaceProviders;
    if (parsedPatch.replaceProviders) merged.providers = parsedPatch.replaceProviders;
    replaceMergedProviderEnv(merged, configPatch.providers, replaceProviderEnv);
    if (speechPatch !== undefined) Object.assign(merged, this.readPatchedSpeech(speechPatch));
    if (parsedPatch.skills?.selection !== undefined) {
      merged.skills = { selection: parsedPatch.skills.selection };
    }
    if (parsedPatch.plugins !== undefined) merged.plugins = parsedPatch.plugins;
    Object.assign(merged, pickPrimaryConnection(parsedPatch));
    Object.assign(merged, pickTimeZonePatch(parsedPatch));
    Object.assign(merged, pickAccountOrderMovesPatch(parsedPatch));
    Object.assign(merged, pickPaidUsagePatch(parsedPatch));
    Object.assign(merged, pickUsageRolloverPatch(parsedPatch, this.current.usageRollover));
    Object.assign(merged, replacementProviderPreferences(parsedPatch));
    replaceAccountQuotaPolicy(merged, parsedPatch);
    const next = MutableDaemonConfigSchema.parse(
      installationOwned
        ? omitProvidersFromConfig(merged, removedProviders)
        : omitMetadataGenerationProvidersFromConfig(
            omitProvidersFromConfig(merged, removedProviders),
            removedProviders,
          ),
    );

    const configChanged = !isEqualValue(this.current, next);

    // A replaced API key leaves the speech view unchanged, so a speech patch always persists.
    if (!configChanged && removedProviders.length === 0 && speechPatch === undefined) {
      return this.current;
    }

    return withPersistedConfigWriter(
      this.paseoHome,
      (writer) => {
        const { previous: persistedBeforePatch, knownNext } = this.persistConfig(
          writer,
          { ...configPatch, ...(speechPatch !== undefined ? { features: speechPatch } : {}) },
          removedProviders,
        );
        Object.assign(next, this.readSpeech(knownNext));
        const speechChanged = this.speechPersistedChanged(this.lastKnownPersisted, knownNext);
        const previousMoves = this.current.accountOrderMoves;
        const movesChanged =
          next.accountOrderMoves !== undefined &&
          !isEqualValue(next.accountOrderMoves, previousMoves);
        const previousPaidUsage = this.current.paidUsage;
        const paidUsageChanged =
          next.paidUsage !== undefined && !isEqualValue(next.paidUsage, previousPaidUsage);
        const previousRollover = this.current.usageRollover;
        const rolloverChanged =
          next.usageRollover !== undefined && !isEqualValue(next.usageRollover, previousRollover);
        let movesWritten = false;
        let paidUsageWritten = false;
        let rolloverWritten = false;
        const ownFiles = ownFileChanges(this.paseoHome, this.current, next);
        try {
          // Inside the rollback: a failed setting write restores config.json too.
          if (movesChanged) {
            movesWritten = true;
            writeAccountOrderMovesFile(this.paseoHome, next.accountOrderMoves!);
          }
          if (paidUsageChanged) {
            paidUsageWritten = true;
            writePaidUsageFile(this.paseoHome, next.paidUsage!);
          }
          if (rolloverChanged) {
            rolloverWritten = true;
            writeUsageRolloverFile(this.paseoHome, next.usageRollover!);
          }
          for (const change of ownFiles) change.save();
          this.applyReplacement(
            next,
            { removedProviders },
            speechChanged ? { previous: this.lastKnownPersisted, next: knownNext } : undefined,
          );
          this.lastKnownPersisted = knownNext;
        } catch (error) {
          try {
            writer.save(persistedBeforePatch);
            if (previousMoves && movesWritten)
              writeAccountOrderMovesFile(this.paseoHome, previousMoves);
            if (previousPaidUsage && paidUsageWritten)
              writePaidUsageFile(this.paseoHome, previousPaidUsage);
            if (previousRollover && rolloverWritten)
              writeUsageRolloverFile(this.paseoHome, previousRollover);
            for (const change of ownFiles) change.undo();
          } catch (rollbackError) {
            throw new ConfigWriterError("uncertain", true, {
              cause: new AggregateError([error, rollbackError], "Configuration rollback failed"),
            });
          }
          throw error;
        }

        return this.current;
      },
      this.logger,
    );
  }

  private readSpeech(
    persisted: PersistedConfig,
  ): Pick<MutableDaemonConfig, "features" | "envOverrides"> {
    return this.speechOwner ? this.speechOwner.read(persisted) : {};
  }

  private readPatchedSpeech(
    speechPatch: SpeechSettingsPatch,
  ): Pick<MutableDaemonConfig, "features" | "envOverrides"> {
    if (!this.speechOwner) {
      throw new Error("Speech settings are unavailable for this daemon instance");
    }
    return this.speechOwner.read(mergeSpeechSettingsPatch(this.lastKnownPersisted, speechPatch));
  }

  private speechPersistedChanged(previous: PersistedConfig, next: PersistedConfig): boolean {
    return diffPaths(previous, next).some((path) =>
      SPEECH_PERSISTED_PATHS.some((owner) => pathBelongsTo(path, owner)),
    );
  }

  public reload(): Promise<DaemonConfigReloadResult> {
    return this.enqueue(() => this.reloadPersisted());
  }

  private async reloadPersisted(): Promise<DaemonConfigReloadResult> {
    const reloadSource = this.reloadSource;
    if (!reloadSource) {
      throw new Error("Daemon config reload is unavailable for this daemon instance");
    }

    const observedCurrent = this.current;
    const persisted = await loadPersistedConfigAsync(this.paseoHome, this.logger);
    return withPersistedConfigWriter(
      this.paseoHome,
      (writer) => {
        if (this.current !== observedCurrent || !isEqualValue(writer.read(), persisted))
          throw new ConfigWriterError("stale_input", false);
        const resolved = reloadSource.resolve(persisted);
        // Plugin source changes require the plugin lifecycle operation or a daemon
        // restart. The global switch is independently reloadable.
        const desired = MutableDaemonConfigSchema.parse({
          ...resolved.mutable,
          providers: { ...this.registeredProviderDefaults, ...resolved.mutable.providers },
          usageRollover: this.current.usageRollover,
          questionExtraction: this.current.questionExtraction,
          bypassApprovals: this.current.bypassApprovals,
          questionReminder: this.current.questionReminder,
          plugins: this.current.plugins,
          accountOrderMoves: this.current.accountOrderMoves,
          accountOrderFloor: true,
          paidUsage: this.current.paidUsage,
          ...(this.current.sharedProviderPreferences?.installation
            ? {
                agentProfiles: this.current.agentProfiles,
                sharedProviderPreferences: this.current.sharedProviderPreferences,
              }
            : {}),
          ...this.readSpeech(persisted),
        });
        assertInstallationProviderProjection(this.current, {
          ...desired,
          removeProviders: Object.keys(this.current.providers).filter(
            (id) => !desired.providers[id],
          ),
        });
        assertInstallationSettingsProjection({ current: this.current, patch: desired });
        const changedSinceLastApply = diffPaths(this.lastKnownPersisted, persisted);
        const overrideControlledPaths = compactOwnedPaths(
          changedSinceLastApply.filter((path) =>
            resolved.overrideControlledPaths.some((owner) => pathBelongsTo(path, owner)),
          ),
          resolved.overrideControlledPaths,
        );
        const appliedPaths: string[] = RELOADABLE_PATHS.filter((persistedPath) => {
          if (
            resolved.overrideControlledPaths.some((owner) => pathBelongsTo(persistedPath, owner))
          ) {
            return false;
          }
          const mutablePath = PERSISTED_TO_MUTABLE_PATH.get(persistedPath);
          return (
            mutablePath !== undefined &&
            !isEqualValue(
              getValueAtPath(this.current, mutablePath),
              getValueAtPath(desired, mutablePath),
            )
          );
        });
        const restartRequiredPaths = compactOwnedPaths(
          diffPaths(this.startupPersisted, persisted).filter((path) => {
            if (path === "$schema" || path === "version") return false;
            if (RELOADABLE_PATHS.some((owner) => pathBelongsTo(path, owner))) return false;
            if (
              this.speechOwner &&
              SPEECH_PERSISTED_PATHS.some((owner) => pathBelongsTo(path, owner))
            )
              return false;
            return !resolved.overrideControlledPaths.some((owner) => pathBelongsTo(path, owner));
          }),
          [],
        );

        const removedProviders = Object.keys(this.current.providers).filter(
          (provider) => !(provider in desired.providers),
        );
        const speechChanged = this.speechPersistedChanged(this.lastKnownPersisted, persisted);
        this.applyReplacement(
          desired,
          { removedProviders },
          speechChanged ? { previous: this.lastKnownPersisted, next: persisted } : undefined,
        );
        this.lastKnownPersisted = persisted;
        if (speechChanged && this.speechOwner) {
          appliedPaths.push(
            ...SPEECH_PERSISTED_PATHS.filter((owner) =>
              changedSinceLastApply.some((path) => pathBelongsTo(path, owner)),
            ),
          );
        }

        return {
          appliedPaths: [...appliedPaths].sort(),
          restartRequiredPaths,
          overrideControlledPaths,
        };
      },
      this.logger,
    );
  }

  private applyReplacement(
    next: MutableDaemonConfig,
    changeDetails: DaemonConfigChangeDetails,
    speechChange?: { previous: PersistedConfig; next: PersistedConfig },
  ): void {
    const configChanged =
      !isEqualValue(this.current, next) || changeDetails.removedProviders.length > 0;
    const changedFieldPaths = Array.from(this.fieldChangeHandlers.keys()).filter((path) => {
      return !isEqualValue(getValueAtPath(this.current, path), getValueAtPath(next, path));
    });
    if (!configChanged && !speechChange) return;

    const previous = this.current;
    const appliedFieldChanges: AppliedFieldChange[] = [];
    const applyRollbacks: ConfigApplyRollback[] = [];
    this.current = next;
    try {
      for (const path of changedFieldPaths) {
        const handlers = this.fieldChangeHandlers.get(path);
        if (!handlers) {
          continue;
        }
        const value = getValueAtPath(next, path);
        const previousValue = getValueAtPath(previous, path);
        for (const handler of handlers) {
          appliedFieldChanges.push({ handler, previousValue });
          handler(value);
        }
      }
      if (configChanged) {
        for (const listener of this.applyListeners) {
          applyRollbacks.push(listener(next, previous, changeDetails));
        }
      }
      if (speechChange && this.speechOwner) {
        const owner = this.speechOwner;
        // Register before apply: a speech owner can change state and then throw.
        applyRollbacks.push(() => owner.apply(speechChange.previous));
        owner.apply(speechChange.next);
      }
    } catch (error) {
      this.current = previous;
      const rollbackErrors = rollbackLiveConfigChanges(applyRollbacks, appliedFieldChanges);
      if (rollbackErrors.length > 0) {
        const rollbackFailure = new Error(
          "Daemon config apply failed and one or more live owners could not roll back",
          { cause: error },
        );
        Object.assign(rollbackFailure, { rollbackErrors });
        throw rollbackFailure;
      }
      throw error;
    }

    // Credential-only changes have no new public config to announce.
    if (!configChanged) return;
    for (const listener of this.changeListeners) {
      try {
        listener(next, changeDetails);
      } catch (error) {
        this.logger?.info({ error }, "Daemon config change notification failed");
      }
    }
  }

  public onFieldChange(path: string, handler: FieldChangeHandler): () => void {
    const handlers = this.fieldChangeHandlers.get(path) ?? new Set<FieldChangeHandler>();
    handlers.add(handler);
    this.fieldChangeHandlers.set(path, handlers);
    if (path === "cors.allowedOrigins") this.originOwnerRevision += 1;

    return () => {
      const currentHandlers = this.fieldChangeHandlers.get(path);
      if (!currentHandlers) {
        return;
      }
      const removed = currentHandlers.delete(handler);
      if (removed && path === "cors.allowedOrigins") this.originOwnerRevision += 1;
      if (currentHandlers.size === 0) {
        this.fieldChangeHandlers.delete(path);
      }
    };
  }

  public onChange(listener: ConfigListener): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  public onApply(listener: ConfigApplyListener): () => void {
    // A live owner must either throw before changing its state or return a
    // rollback that restores the previous config. Notifications belong in
    // onChange so they run only after every live owner commits.
    this.applyListeners.add(listener);
    return () => {
      this.applyListeners.delete(listener);
    };
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutations.then(operation);
    this.mutations = result.catch(() => {});
    return result;
  }

  public readServicePorts(): Promise<NonNullable<PersistedConfig["worktrees"]>["servicePorts"]> {
    return this.enqueue(
      async () =>
        (await loadPersistedConfigAsync(this.paseoHome, this.logger)).worktrees?.servicePorts,
    );
  }

  private persistConfig(
    writer: PersistedConfigWriter,
    patch: Omit<SupportedMutableConfigPatch, "removeProviders">,
    removeProviders: readonly string[],
  ): { previous: PersistedConfig; knownNext: PersistedConfig } {
    const persisted = writer.read({ defaultsIfMissing: true });
    const merge = (source: PersistedConfig) =>
      mergeMutablePatchIntoPersistedConfig({
        persisted: source,
        patch,
        removeProviders,
        persistRelayEnabled: this.relayEnabledMutable,
      });
    const nextPersisted = merge(persisted);
    const knownNext = merge(this.lastKnownPersisted);
    writer.save(nextPersisted);
    return { previous: persisted, knownNext };
  }
}

function mergeMutablePatchIntoPersistedConfig(params: {
  persisted: PersistedConfig;
  patch: Omit<SupportedMutableConfigPatch, "removeProviders">;
  removeProviders: readonly string[];
  persistRelayEnabled: boolean;
}): PersistedConfig {
  const { persisted, patch, removeProviders, persistRelayEnabled } = params;
  const daemon = mergeMutableDaemonPatch(persisted.daemon, patch, persistRelayEnabled);
  const agents = mergeMutableAgentPatch(persisted.agents, patch, removeProviders);
  const withSpeech = patch.features
    ? mergeSpeechSettingsPatch(persisted, patch.features)
    : persisted;
  const result = {
    ...withSpeech,
    ...(patch.pluginsEnabled !== undefined ? { pluginsEnabled: patch.pluginsEnabled } : {}),
    ...(patch.plugins !== undefined ? { plugins: patch.plugins } : {}),
    ...(daemon ? { daemon } : { daemon: undefined }),
    ...(agents ? { agents } : { agents: undefined }),
  } as PersistedConfig;
  return daemon?.sharedProviderPreferences?.installation
    ? result
    : releaseSpeechCredentials(result);
}

function rollbackLiveConfigChanges(
  applyRollbacks: ConfigApplyRollback[],
  appliedFieldChanges: AppliedFieldChange[],
): unknown[] {
  const rollbackErrors: unknown[] = [];
  for (const rollback of applyRollbacks.toReversed()) {
    try {
      rollback();
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
  }
  for (const change of appliedFieldChanges.toReversed()) {
    try {
      change.handler(change.previousValue);
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
  }
  return rollbackErrors;
}

function isUnchangedAgentPatch(
  patch: Omit<SupportedMutableConfigPatch, "removeProviders">,
  removeProviders: readonly string[],
): boolean {
  return (
    patch.providers === undefined &&
    patch.replaceProviders === undefined &&
    patch.metadataGeneration === undefined &&
    patch.skills === undefined &&
    !hasRestartRecoveryPatch(patch) &&
    patch.idleRuntimeCleanup === undefined &&
    patch.blockedWorkReview === undefined &&
    removeProviders.length === 0
  );
}

function mergeMutableAgentPatch(
  persistedAgents: PersistedConfig["agents"],
  patch: Omit<SupportedMutableConfigPatch, "removeProviders">,
  removeProviders: readonly string[],
): PersistedConfig["agents"] {
  if (isUnchangedAgentPatch(patch, removeProviders)) return persistedAgents;

  const next = { ...persistedAgents } as Record<string, unknown>;
  const persistedProviderOverrides = omitProvidersFromOverrides(
    persistedAgents?.providers as Record<string, ProviderOverride> | undefined,
    removeProviders,
  );
  const providerOverrides =
    patch.replaceProviders === undefined
      ? applyMutableProviderConfigToOverrides(persistedProviderOverrides, patch.providers)
      : persistInstallationProviders(persistedProviderOverrides, patch.replaceProviders);
  if (providerOverrides) next["providers"] = providerOverrides;
  else delete next["providers"];

  if (patch.metadataGeneration?.providers !== undefined) {
    next["metadataGeneration"] = { providers: patch.metadataGeneration.providers };
  } else if (removeProviders.length > 0 && persistedAgents?.metadataGeneration?.providers) {
    const removed = new Set(removeProviders);
    next["metadataGeneration"] = {
      providers: persistedAgents.metadataGeneration.providers.filter(
        (entry) => !removed.has(entry.provider),
      ),
    };
  }

  if (patch.skills?.selection !== undefined) {
    next["skills"] = { selection: patch.skills.selection };
  }

  Object.assign(next, restartRecoveryPatch(patch));
  if (patch.idleRuntimeCleanup !== undefined) {
    next["idleRuntimeCleanup"] = patch.idleRuntimeCleanup;
  }
  if (patch.blockedWorkReview !== undefined) {
    next["blockedWorkReview"] = patch.blockedWorkReview;
  }

  return Object.keys(next).length > 0 ? (next as PersistedConfig["agents"]) : undefined;
}

function mergeMutableDaemonPatch(
  persistedDaemon: PersistedConfig["daemon"],
  patch: Omit<SupportedMutableConfigPatch, "removeProviders">,
  persistRelayEnabled: boolean,
): PersistedConfig["daemon"] {
  const next = { ...persistedDaemon } as NonNullable<PersistedConfig["daemon"]>;
  if (persistRelayEnabled && patch.relay?.enabled !== undefined) {
    next.relay = { ...next.relay, enabled: patch.relay.enabled };
  }
  if (patch.relay?.requireProtectedSecurity !== undefined) {
    next.relay = { ...next.relay, requireProtectedSecurity: patch.relay.requireProtectedSecurity };
  }
  if (patch.mcp?.injectIntoAgents !== undefined) {
    next.mcp = { ...next.mcp, injectIntoAgents: patch.mcp.injectIntoAgents };
  }
  if (patch.usage) next.usage = patch.usage;
  if (patch.browserTools?.enabled !== undefined) {
    next.browserTools = { ...next.browserTools, enabled: patch.browserTools.enabled };
  }
  if (patch.autoArchiveAfterMerge !== undefined) {
    next.autoArchiveAfterMerge = patch.autoArchiveAfterMerge;
  }
  if (patch.enableTerminalAgentHooks !== undefined) {
    next.enableTerminalAgentHooks = patch.enableTerminalAgentHooks;
  }
  if (patch.appendSystemPrompt !== undefined) next.appendSystemPrompt = patch.appendSystemPrompt;
  if (patch.terminalProfiles !== undefined) next.terminalProfiles = patch.terminalProfiles;
  if (patch.installationResourceBindings !== undefined)
    next.installationResourceBindings = patch.installationResourceBindings;
  if (patch.installationProjectPolicies !== undefined)
    next.installationProjectPolicies = patch.installationProjectPolicies;
  Object.assign(next, pickPrimaryConnection(patch));
  Object.assign(next, pickTimeZonePatch(patch));
  if (patch.agentProfiles !== undefined) next.agentProfiles = patch.agentProfiles;
  if (patch.sharedProviderPreferences !== undefined)
    next.sharedProviderPreferences = patch.sharedProviderPreferences;
  replaceAccountQuotaPolicy(next, patch);
  return Object.keys(next).length > 0 ? next : undefined;
}

function hasRestartRecoveryPatch(patch: SupportedMutableConfigPatch) {
  return patch.resumeOnStartup !== undefined || patch.resumePrompt !== undefined;
}
function restartRecoveryPatch(patch: SupportedMutableConfigPatch) {
  return {
    ...(patch.resumeOnStartup !== undefined ? { resumeOnStartup: patch.resumeOnStartup } : {}),
    ...(patch.resumePrompt !== undefined ? { resumePrompt: patch.resumePrompt } : {}),
  };
}
