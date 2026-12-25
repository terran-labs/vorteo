import {
  DaemonPrimaryConnectionSchema,
  DaemonTimeZoneSchema,
  InstallationProjectPolicySchema,
  InstallationResourceBindingsSchema,
} from "@getpaseo/protocol/installation-settings";
import { readFile } from "node:fs/promises";
import { PluginRegistriesSchema } from "@getpaseo/protocol/plugin-registry";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { ConfigWriterError, withConfigWriter } from "./config-writer.js";
import { z } from "zod";

import {
  AgentProviderRuntimeSettingsMapSchema,
  migrateProviderSettings,
  ProviderOverridesSchema,
} from "./agent/provider-launch-config.js";
import type { AgentProviderRuntimeSettingsMap } from "./agent/provider-launch-config.js";
import {
  ensurePrivateFile,
  ensurePrivateFileAsync,
  writePrivateFileAtomicSync,
} from "./private-files.js";
import { AgentProfileSchema, AgentSkillSelectionSchema } from "@getpaseo/protocol/agent-profile";
import { PluginIdSchema, PluginSourceSchema } from "@getpaseo/protocol/plugin-config";
import { TerminalProfileSchema } from "@getpaseo/protocol/terminal-profile";
import { SharedProviderPreferencesSchema } from "@getpaseo/protocol/provider-preferences";
import { AccountQuotaPolicyWireSchema } from "@getpaseo/protocol/account-quota-policy";
import { PaseoServicePortAllocationSchema } from "@getpaseo/protocol/paseo-config-schema";

const observedConfigBytes = new WeakMap<PersistedConfig, { home: string; bytes: string | null }>();

export const LogLevelSchema = z.enum(["trace", "debug", "info", "warn", "error", "fatal"]);
export const LogFormatSchema = z.enum(["pretty", "json"]);

const LogConfigSchema = z
  .object({
    // Legacy global log settings (kept for backwards compatibility).
    level: LogLevelSchema.optional(),
    format: LogFormatSchema.optional(),

    console: z
      .object({
        level: LogLevelSchema.optional(),
        format: LogFormatSchema.optional(),
      })
      .strict()
      .optional(),

    file: z
      .object({
        level: LogLevelSchema.optional(),
        path: z.string().min(1).optional(),
        rotate: z
          .object({
            maxSize: z.string().min(1).optional(),
            maxFiles: z.number().int().positive().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const LocalSpeechProviderSchema = z
  .object({
    modelsDir: z.string().min(1).optional(),
  })
  .strict();

const ProvidersSchema = z
  .object({
    local: LocalSpeechProviderSchema.optional(),
  })
  .strict();

const WorktreesConfigSchema = z
  .object({
    root: z.string().min(1).optional(),
    servicePorts: PaseoServicePortAllocationSchema.optional(),
  })
  .strict();

const BcryptHashSchema = z.string().regex(/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/, {
  message: "Expected a bcrypt hash",
});

const DaemonAuthSchema = z
  .object({
    password: BcryptHashSchema.optional(),
  })
  .strict();

const SpeechProviderIdSchema = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.enum(["openai", "local"]));

const SpeechModelSchema = z.string().min(1).optional();
const OpenAiConnectionFields = {
  /** Once delivered, a cleared key must not fall back to a different process-local key. */
  credentialsManaged: z.boolean().optional(),
  apiKey: z.string().trim().min(1).optional(),
  baseUrl: z.string().trim().min(1).optional(),
};

export const SpeechSttConfigSchema = z.discriminatedUnion("provider", [
  z
    .object({
      provider: z.literal("local"),
      ...OpenAiConnectionFields,
      model: SpeechModelSchema,
      language: z.string().trim().min(1).optional(),
    })
    .strict(),
  z
    .object({
      provider: z.literal("openai"),
      ...OpenAiConnectionFields,
      model: SpeechModelSchema,
      language: z.string().trim().min(1).optional(),
      confidenceThreshold: z.number().optional(),
    })
    .strict(),
]);

export const SpeechTtsConfigSchema = z.discriminatedUnion("provider", [
  z
    .object({
      provider: z.literal("local"),
      ...OpenAiConnectionFields,
      model: SpeechModelSchema,
      speakerId: z.number().int().optional(),
      speed: z.number().optional(),
    })
    .strict(),
  z
    .object({
      provider: z.literal("openai"),
      ...OpenAiConnectionFields,
      model: SpeechModelSchema,
      voice: z.string().trim().min(1).optional(),
    })
    .strict(),
]);

const FeatureDictationSchema = z
  .object({
    enabled: z.boolean().optional(),
    stt: SpeechSttConfigSchema.optional(),
  })
  .strict();

const FeatureVoiceModeSchema = z
  .object({
    enabled: z.boolean().optional(),
    llm: z
      .object({
        provider: z.string().optional(),
        model: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    stt: SpeechSttConfigSchema.optional(),
    turnDetection: z
      .object({
        provider: SpeechProviderIdSchema.optional(),
      })
      .strict()
      .optional(),
    tts: SpeechTtsConfigSchema.optional(),
  })
  .strict();

const FeatureWebUiSchema = z
  .object({
    enabled: z.boolean().optional(),
    distDir: z.string().min(1).optional(),
  })
  .strict();

const StructuredGenerationProviderConfigSchema = z
  .object({
    provider: z.string().min(1),
    model: z.string().min(1).optional(),
    thinkingOptionId: z.string().min(1).optional(),
  })
  .strict();

const AgentMetadataGenerationSchema = z
  .object({
    providers: z.array(StructuredGenerationProviderConfigSchema).optional(),
  })
  .strict();

const BUILTIN_PROVIDER_IDS = ["claude", "codex", "copilot", "opencode", "pi", "omp"] as const;

function isLegacyProviderEntry(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const command = (value as Record<string, unknown>).command;
  if (!command || typeof command !== "object" || Array.isArray(command)) {
    return false;
  }

  return typeof (command as Record<string, unknown>).mode === "string";
}

function normalizeAgentProviders(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }

  const rawProviders = value as Record<string, unknown>;
  const hasLegacyEntries = Object.values(rawProviders).some((entry) =>
    isLegacyProviderEntry(entry),
  );
  if (!hasLegacyEntries) {
    return value;
  }

  const legacyEntries: Record<string, unknown> = {};
  const normalizedEntries: Record<string, unknown> = {};

  for (const [providerId, providerValue] of Object.entries(rawProviders)) {
    if (isLegacyProviderEntry(providerValue)) {
      legacyEntries[providerId] = providerValue;
      continue;
    }
    normalizedEntries[providerId] = providerValue;
  }

  const parsedLegacyEntries = AgentProviderRuntimeSettingsMapSchema.safeParse(legacyEntries);
  if (!parsedLegacyEntries.success) {
    return value;
  }

  return {
    ...normalizedEntries,
    ...migrateProviderSettings(parsedLegacyEntries.data, [...BUILTIN_PROVIDER_IDS]),
  };
}

const GATEWAY_ACCOUNT_ID =
  /^gateway-account-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * COMPAT(providerGateway): added 2026-12-09. A daemon from before gateway accounts parses its
 * config without the `gateway` mark and writes the stripped entry back on its next save. After an
 * update the entry would run as an ordinary Claude account and a creation replay would refuse it.
 * Restore the mark on an entry only the gateway creation writes: its id, a claude base, a gateway
 * address and its own Claude folder. Plain http approval is not recoverable and stays off.
 */
// KNOWN-LIMITATION(gateway-hidden-models-after-downgrade): after an older daemon strips the mark, the restored mark has no hidden models and no plain-http approval; accepted because the stripped config no longer holds them and a replayed creation restores the approval; to close: keep a copy of the mark beside the entry that older daemons leave alone, or re-project hidden models from the coordinator.
function restoreGatewayMarks(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  let restored: Record<string, unknown> | undefined;
  for (const [providerId, entry] of Object.entries(value)) {
    if (!GATEWAY_ACCOUNT_ID.test(providerId) || !entry || typeof entry !== "object") continue;
    const provider = entry as Record<string, unknown>;
    const env = provider.env as Record<string, unknown> | undefined;
    if (
      provider.gateway !== undefined ||
      provider.extends !== "claude" ||
      typeof env?.ANTHROPIC_BASE_URL !== "string" ||
      typeof env.CLAUDE_CONFIG_DIR !== "string" ||
      path.basename(env.CLAUDE_CONFIG_DIR) !== providerId ||
      path.basename(path.dirname(env.CLAUDE_CONFIG_DIR)) !== "gateway-accounts"
    )
      continue;
    restored ??= { ...(value as Record<string, unknown>) };
    restored[providerId] = { ...provider, gateway: {} };
  }
  return restored ?? value;
}

export const PersistedConfigSchema = z
  .object({
    $schema: z.string().optional(),

    // v1 schema marker
    version: z.literal(1).optional(),

    // v1 config layout
    daemon: z
      .object({
        listen: z.string().optional(),
        hostnames: z.union([z.literal(true), z.array(z.string())]).optional(),
        allowedHosts: z.union([z.literal(true), z.array(z.string())]).optional(),
        trustedProxies: z
          .union([z.literal(true), z.array(z.string())])
          .optional()
          .describe(
            'Express trusted proxy setting for X-Forwarded-* headers. Defaults to ["loopback"]. Use true only when the final trusted proxy overwrites client-supplied forwarded headers.',
          ),
        mcp: z
          .object({
            enabled: z.boolean().optional(),
            injectIntoAgents: z.boolean().optional(),
          })
          .passthrough()
          .optional(),
        usage: z.object({ enabled: z.boolean().optional() }).optional(),
        browserTools: z
          .object({
            enabled: z.boolean().optional(),
            // Daemon-owned headless Chromium host. Nested under the passthrough
            // browserTools object so older daemons still load the config.
            // Any value loads here so a typo or wrong type cannot stop the
            // daemon; startEmbeddedHeadlessHost validates it strictly and
            // keeps the browser off when it is invalid (fail closed).
            headlessHost: z.unknown().optional(),
          })
          .passthrough()
          .optional(),
        git: z
          .object({
            maxProcessesPerSecond: z.number().int().positive().optional(),
            maxProcessConcurrency: z.number().int().positive().optional(),
          })
          .strict()
          .optional(),
        autoArchiveAfterMerge: z.boolean().optional(),
        // `enabled: true` lets this Host remove a worktree it made once its work is on the remote
        // main branch and nobody used it for `idleDays` (7 unless set). The branch stays. Absent
        // means off. Read at startup.
        removeMergedWorktrees: z
          .object({
            enabled: z.boolean().optional(),
            idleDays: z.number().min(1).optional(),
          })
          .strict()
          .optional(),
        // `false` stops this Host advertising `threadFolders`, so every app shows the earlier
        // sidebar from its own, untouched data. Absent means on. Read at startup.
        threadFolders: z.boolean().optional(),
        // `true` lets this Host run saved graphs and offers agents the tools to start and
        // finish them. Absent means off. Read at startup.
        graphRuns: z.boolean().optional(),
        // A finished helper thread leaves the live list after this many quiet hours. History still
        // shows it. Absent means on at 24 hours. Read at startup.
        hideFinishedHelpers: z
          .object({
            enabled: z.boolean().optional(),
            quietHours: z.number().min(1).optional(),
          })
          .strict()
          .optional(),
        enableTerminalAgentHooks: z.boolean().optional(),
        appendSystemPrompt: z.string().optional(),
        terminalProfiles: z.array(TerminalProfileSchema).optional(),
        installationResourceBindings: InstallationResourceBindingsSchema.optional(),
        installationProjectPolicies: z
          .record(z.string(), InstallationProjectPolicySchema.loose())
          .optional(),
        primaryConnection: DaemonPrimaryConnectionSchema.nullable().optional(),
        installationPrimaryConnection: DaemonPrimaryConnectionSchema.nullable().optional(),
        installationPrimaryConnectionSupported: z.boolean().optional(),
        installationPrimaryConnectionAutomatic: z.boolean().optional(),
        timeZone: DaemonTimeZoneSchema.optional(),
        agentProfiles: z.array(AgentProfileSchema).optional(),
        sharedProviderPreferences: SharedProviderPreferencesSchema.optional(),
        // Loose so a later policy version never stops this daemon from starting.
        accountQuotaPolicy: AccountQuotaPolicyWireSchema.optional(),
        cors: z
          .object({
            allowedOrigins: z.array(z.string()).optional(),
          })
          .strict()
          .optional(),
        relay: z
          .object({
            enabled: z.boolean().optional(),
            requireProtectedSecurity: z
              .boolean()
              .optional()
              .describe(
                "Admit only relay clients that negotiate protected endpoint security (replay protection). Defaults to false; older clients still connect while it is off.",
              ),
            endpoint: z.string().optional(),
            publicEndpoint: z.string().optional(),
            useTls: z.boolean().optional(),
            publicUseTls: z.boolean().optional(),
          })
          .strict()
          .optional(),
        serviceProxy: z
          .object({
            // COMPAT(serviceProxyEnabled): added 2026-06-02, remove after 2026-12-02.
            // Parsed only to suppress optional public/listen layers for old configs;
            // localhost service proxying remains always enabled.
            enabled: z
              .boolean()
              .optional()
              .describe(
                "Compatibility shim. false suppresses optional service proxy listen/public layers only; localhost proxying remains enabled.",
              ),
            listen: z
              .string()
              .optional()
              .describe(
                "Optional service-only listener address. Presence enables the standalone service proxy listener.",
              ),
            publicBaseUrl: z
              .url()
              .optional()
              .describe("Optional public base URL for service host aliases."),
          })
          .strict()
          .optional(),
        auth: DaemonAuthSchema.optional(),
      })
      .strict()
      .transform(({ allowedHosts, ...daemon }) => {
        const hostnames = daemon.hostnames ?? allowedHosts;
        return hostnames === undefined ? daemon : { ...daemon, hostnames };
      })
      .optional(),

    app: z
      .object({
        baseUrl: z.string().optional(),
      })
      .strict()
      .optional(),

    providers: ProvidersSchema.optional(),
    pluginRegistries: PluginRegistriesSchema.optional(),
    pluginRegistryEnabled: z.boolean().optional(),
    pluginsEnabled: z.boolean().optional(),
    plugins: z.record(PluginIdSchema, PluginSourceSchema).optional(),
    worktrees: WorktreesConfigSchema.optional(),
    agents: z
      .object({
        providers: z
          .preprocess(
            (value) => restoreGatewayMarks(normalizeAgentProviders(value)),
            ProviderOverridesSchema,
          )
          .optional(),
        idleRuntimeCleanup: z.boolean().optional(),
        blockedWorkReview: z.boolean().optional(),
        resumeOnStartup: z.boolean().optional(),
        resumePrompt: z.string().optional(),
        catalogRefreshTimeoutMs: z.number().int().positive().max(2_147_483_647).optional(),
        metadataGeneration: AgentMetadataGenerationSchema.optional(),
        skills: z.object({ selection: AgentSkillSelectionSchema.optional() }).strict().optional(),
      })
      .strict()
      .optional(),
    features: z
      .object({
        dictation: FeatureDictationSchema.optional(),
        voiceMode: FeatureVoiceModeSchema.optional(),
        webUi: FeatureWebUiSchema.optional(),
      })
      .strict()
      .optional(),

    log: LogConfigSchema.optional(),
  })
  .strict();

type PersistedConfigSchemaOutput = z.infer<typeof PersistedConfigSchema>;

export type PersistedConfig = Omit<PersistedConfigSchemaOutput, "agents"> & {
  agents?: Omit<NonNullable<PersistedConfigSchemaOutput["agents"]>, "providers"> & {
    providers?: AgentProviderRuntimeSettingsMap;
  };
};

const CONFIG_FILENAME = "config.json";
const DEFAULT_PERSISTED_CONFIG = PersistedConfigSchema.parse({
  version: 1,
  daemon: {
    listen: "127.0.0.1:6767",
    cors: {
      allowedOrigins: ["https://app.paseo.sh"],
    },
    relay: {
      enabled: false,
    },
  },
  app: {
    baseUrl: "https://app.paseo.sh",
  },
}) as PersistedConfig;

interface LoggerLike {
  child(bindings: Record<string, unknown>): LoggerLike;
  info(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
}

function getConfigPath(paseoHome: string): string {
  return path.join(paseoHome, CONFIG_FILENAME);
}

function getLogger(logger: LoggerLike | undefined): LoggerLike | undefined {
  return logger?.child({ module: "config" });
}

function isConfigRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function configRecord(value: unknown): Record<string, unknown> | undefined {
  return isConfigRecord(value) ? value : undefined;
}

// COMPAT(speechProviderConfig): added in v0.12.0, remove after 2027-04-26.
// Fold shared credentials once at the file boundary; consumers see only the strict
// per-site shape. Never include credential values in diagnostics.
function normalizeSpeechProviderConfig(parsed: unknown, logger?: LoggerLike): unknown {
  if (!isConfigRecord(parsed)) return parsed;
  const root = structuredClone(parsed);
  const providers = configRecord(root.providers);
  const legacy = configRecord(providers?.openai);
  const features = configRecord(root.features);
  const foldedKeys = new Set<string>();
  for (const [feature, kind] of [
    ["dictation", "stt"],
    ["voiceMode", "stt"],
    ["voiceMode", "tts"],
  ] as const) {
    const site = configRecord(configRecord(features?.[feature])?.[kind]);
    if (site) normalizeSpeechSite(site, kind, legacy, foldedKeys);
  }
  if (legacy) warnDiscardedSpeechKeys(legacy, foldedKeys, logger);
  if (providers) {
    delete providers.openai;
    const local = configRecord(providers.local);
    if (local) delete local.autoDownload;
  }
  return root;
}

function normalizeSpeechSite(
  site: Record<string, unknown>,
  kind: "stt" | "tts",
  legacy: Record<string, unknown> | undefined,
  foldedKeys: Set<string>,
) {
  site.provider =
    typeof site.provider === "string"
      ? site.provider.trim().toLowerCase()
      : (site.provider ?? "local");
  if (kind === "stt" && site.provider === "local") {
    delete site.confidenceThreshold;
  }
  if (kind === "tts") {
    if (site.provider === "local") delete site.voice;
    if (site.provider === "openai") {
      delete site.speakerId;
      delete site.speed;
    }
  }
  if (site.provider !== "openai" || !legacy) return;
  const endpoint = configRecord(legacy[kind]);
  for (const field of ["apiKey", "baseUrl"] as const) {
    if (site[field] !== undefined) continue;
    if (endpoint?.[field] !== undefined) {
      site[field] = endpoint[field];
      foldedKeys.add(`providers.openai.${kind}.${field}`);
    } else if (legacy[field] !== undefined) {
      site[field] = legacy[field];
      foldedKeys.add(`providers.openai.${field}`);
    }
  }
}

function warnDiscardedSpeechKeys(
  legacy: Record<string, unknown>,
  foldedKeys: Set<string>,
  logger?: LoggerLike,
) {
  const keys = [
    ["providers.openai.apiKey", legacy.apiKey],
    ...["stt", "tts"].map((kind) => [
      `providers.openai.${kind}.apiKey`,
      configRecord(legacy[kind])?.apiKey,
    ]),
  ] as const;
  for (const [keyPath, key] of keys) {
    if (key && typeof keyPath === "string" && !foldedKeys.has(keyPath)) {
      const message = `Dropped ${keyPath}: no use site in config.json selects OpenAI; re-enter it when selecting OpenAI.`;
      if (logger?.warn) logger.warn(message);
      else console.warn(message);
    }
  }
}

export function loadPersistedConfig(paseoHome: string, logger?: LoggerLike): PersistedConfig {
  const log = getLogger(logger);
  const configPath = getConfigPath(paseoHome);

  if (!existsSync(configPath)) {
    withPersistedConfigWriter(
      paseoHome,
      (writer) => {
        // Another initializer may have completed before ownership was acquired.
        if (!existsSync(configPath)) writer.save(structuredClone(DEFAULT_PERSISTED_CONFIG));
      },
      logger,
    );
  }

  let raw: string;
  try {
    ensurePrivateFile(configPath);
    raw = readFileSync(configPath, "utf-8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`[Config] Failed to read ${configPath}: ${message}`, {
      cause: err,
    });
  }

  const config = parseConfigFile(configPath, raw, log);
  observedConfigBytes.set(config, { home: path.resolve(paseoHome), bytes: raw });
  log?.info(`Loaded from ${configPath}`);
  return config;
}

/** Runtime config IO. Startup and offline CLI consumers retain their synchronous entry points. */
export async function loadPersistedConfigAsync(
  paseoHome: string,
  logger?: LoggerLike,
): Promise<PersistedConfig> {
  const log = getLogger(logger);
  const configPath = getConfigPath(paseoHome);
  let raw: string;
  await ensurePrivateFileAsync(configPath);
  try {
    raw = await readFile(configPath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(
        `[Config] Failed to read ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    // Initialization retains the fork single-writer fence, including a competing editor.
    return loadPersistedConfig(paseoHome, logger);
  }
  const config = parseConfigFile(configPath, raw, log);

  observedConfigBytes.set(config, { home: path.resolve(paseoHome), bytes: raw });
  log?.info(`Loaded from ${configPath}`);
  return config;
}

/** Observe the file without initializing a home, identity, or default configuration. */
export function readPersistedConfig(
  paseoHome: string,
  options: { defaultsIfMissing?: boolean } = {},
): PersistedConfig {
  const configPath = getConfigPath(paseoHome);
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      const config = options.defaultsIfMissing ? structuredClone(DEFAULT_PERSISTED_CONFIG) : {};
      observedConfigBytes.set(config, { home: path.resolve(paseoHome), bytes: null });
      return config;
    }
    throw error;
  }
  const config = parseConfigFile(configPath, raw);
  observedConfigBytes.set(config, { home: path.resolve(paseoHome), bytes: raw });
  return config;
}

function parseConfigFile(configPath: string, raw: string, logger?: LoggerLike): PersistedConfig {
  let parsed: unknown;
  try {
    parsed = parseConfigText(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`[Config] Invalid JSON in ${configPath}: ${message}`, {
      cause: err,
    });
  }

  const result = PersistedConfigSchema.safeParse(normalizeSpeechProviderConfig(parsed, logger));
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`[Config] Invalid config in ${configPath}:\n${issues}`);
  }
  return result.data as PersistedConfig;
}

/** Editors such as Windows Notepad save UTF-8 with a byte order mark, which JSON.parse rejects. */
function parseConfigText(raw: string): unknown {
  return JSON.parse(raw.replace(/^\uFEFF/, ""));
}

function configPathParts(field: string): string[] {
  const parts = field.split(".");
  let schema: z.ZodType = PersistedConfigSchema;
  for (const part of parts) {
    if (!part || ["__proto__", "prototype", "constructor"].includes(part)) {
      throw new Error(`Invalid configuration path: ${field}`);
    }
    while (
      schema instanceof z.ZodOptional ||
      schema instanceof z.ZodDefault ||
      schema instanceof z.ZodPipe
    )
      schema = (schema instanceof z.ZodPipe ? schema.in : schema.unwrap()) as z.ZodType;
    if (schema instanceof z.ZodUnion) {
      const variant = schema.options.find(
        (option) => option instanceof z.ZodObject && Object.hasOwn(option.shape, part),
      );
      if (variant instanceof z.ZodObject) schema = variant;
    }
    if (!(schema instanceof z.ZodObject) || !Object.hasOwn(schema.shape, part)) {
      throw new Error(
        `Unknown configuration path: ${field}. Replace its containing object with JSON for dynamic keys.`,
      );
    }
    schema = schema.shape[part];
  }
  return parts;
}

export function getPersistedConfigValue(config: PersistedConfig, field: string): unknown {
  return configPathParts(field).reduce<unknown>(
    (value, part) =>
      value && typeof value === "object" ? (value as Record<string, unknown>)[part] : undefined,
    config,
  );
}

export function editPersistedConfig(
  paseoHome: string,
  field: string,
  edit: { value: unknown } | { unset: true },
): PersistedConfig {
  const parts = configPathParts(field);
  if (field === "daemon.auth" || field.startsWith("daemon.auth.")) {
    throw new Error("Use daemon set-password to change the daemon password.");
  }
  return mutatePersistedConfig(
    paseoHome,
    (config) => {
      let object = config as Record<string, unknown>;
      for (const part of parts.slice(0, -1)) {
        object[part] ??= {};
        object = object[part] as Record<string, unknown>;
      }
      const key = parts.at(-1)!;
      if (field === "daemon") {
        const previousAuth = config.daemon?.auth;
        const nextAuth =
          "value" in edit && edit.value && typeof edit.value === "object"
            ? (edit.value as Record<string, unknown>).auth
            : undefined;
        if (JSON.stringify(previousAuth) !== JSON.stringify(nextAuth))
          throw new Error("Use daemon set-password to change the daemon password.");
      }
      if ("unset" in edit) delete object[key];
      else object[key] = edit.value;
      return config;
    },
    { defaultsIfMissing: true },
  );
}

export function savePersistedConfig(
  paseoHome: string,
  config: PersistedConfig,
  logger?: LoggerLike,
): void {
  const captured = structuredClone(config);
  const observed = observedConfigBytes.get(config);
  withPersistedConfigWriter(
    paseoHome,
    (writer) => {
      if (
        observed &&
        (observed.home !== path.resolve(paseoHome) ||
          readConfigBytes(getConfigPath(paseoHome)) !== observed.bytes)
      ) {
        throw new ConfigWriterError("stale_input", false);
      }
      writer.save(captured);
      observedConfigBytes.set(config, {
        home: path.resolve(paseoHome),
        bytes: readConfigBytes(getConfigPath(paseoHome)),
      });
    },
    logger,
  );
}

export interface PersistedConfigWriter {
  read(options?: { defaultsIfMissing?: boolean }): PersistedConfig;
  save(config: PersistedConfig): void;
}

function readConfigBytes(configPath: string): string | null {
  try {
    return readFileSync(configPath, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

/** Own the entire read, persist, live apply and conditional rollback interval. */
export function withPersistedConfigWriter<T>(
  paseoHome: string,
  operation: (writer: PersistedConfigWriter) => T,
  logger?: LoggerLike,
): T {
  const configPath = getConfigPath(paseoHome);
  let writeAttempted = false;
  try {
    return withConfigWriter(paseoHome, (ownership) => {
      let expected = readConfigBytes(configPath);
      function assertUnchanged(): void {
        ownership.assertCurrent();
        if (readConfigBytes(configPath) !== expected) {
          throw new ConfigWriterError("stale_input", writeAttempted);
        }
      }
      const writer: PersistedConfigWriter = {
        read(options = {}) {
          assertUnchanged();
          if (expected === null)
            return options.defaultsIfMissing ? structuredClone(DEFAULT_PERSISTED_CONFIG) : {};
          return parseConfigFile(configPath, expected);
        },
        save(config) {
          const result = PersistedConfigSchema.safeParse(config);
          if (!result.success) {
            const issues = result.error.issues
              .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
              .join("\n");
            throw new Error(`[Config] Invalid config to save:\n${issues}`);
          }
          const bytes = JSON.stringify(result.data, null, 2) + "\n";
          assertUnchanged();
          writeAttempted = true;
          try {
            writePrivateFileAtomicSync(configPath, bytes);
            expected = bytes;
            assertUnchanged();
            getLogger(logger)?.info(`Saved to ${configPath}`);
          } catch (cause) {
            throw new ConfigWriterError("uncertain", true, { cause });
          }
        },
      };
      const result = operation(writer);
      assertUnchanged();
      return result;
    });
  } catch (cause) {
    if (!writeAttempted) throw cause;
    if (!(cause instanceof ConfigWriterError))
      throw new ConfigWriterError("uncertain", true, { cause });
    if (!cause.writeAttempted) throw new ConfigWriterError(cause.code, true, { cause });
    throw cause;
  }
}

/** Rebase selected fields on the current owned file, rather than an earlier prompt snapshot. */
export function mutatePersistedConfig(
  paseoHome: string,
  update: (current: PersistedConfig) => PersistedConfig,
  options: { defaultsIfMissing?: boolean } = {},
): PersistedConfig {
  return withPersistedConfigWriter(paseoHome, (writer) => {
    const next = update(writer.read(options));
    writer.save(next);
    return structuredClone(next);
  });
}

/** Async API retains the single-writer and stale-input protection used by config edits. */
export async function savePersistedConfigAsync(
  paseoHome: string,
  config: PersistedConfig,
  logger?: LoggerLike,
): Promise<void> {
  savePersistedConfig(paseoHome, config, logger);
}
