import { z } from "zod";
import type { AgentProvider } from "./agent-types.js";
import { AgentProviderSchema } from "./provider-manifest.js";

const ProviderCommandDefaultSchema = z.object({
  mode: z.literal("default"),
});

const ProviderCommandAppendSchema = z.object({
  mode: z.literal("append"),
  args: z.array(z.string()).optional(),
});

const ProviderCommandReplaceSchema = z.object({
  mode: z.literal("replace"),
  argv: z.array(z.string().min(1)).min(1),
});

export const ProviderCommandSchema = z.discriminatedUnion("mode", [
  ProviderCommandDefaultSchema,
  ProviderCommandAppendSchema,
  ProviderCommandReplaceSchema,
]);

/** A memory pool's name is never a path, so it cannot reach outside the daemon's pools folder. */
export const MEMORY_POOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const MemoryPoolNameSchema = z
  .string()
  .regex(
    MEMORY_POOL_NAME_PATTERN,
    "A memory pool name has 1 to 64 letters, digits, hyphens or underscores.",
  );

export const ProviderRuntimeSettingsSchema = z.object({
  command: ProviderCommandSchema.optional(),
  env: z.record(z.string(), z.string()).optional(),
  disallowedTools: z.array(z.string()).optional(),
  /** Providers of one family with the same pool share project memory. */
  memoryPool: MemoryPoolNameSchema.optional(),
});

export const ProviderPaseoToolsPolicySchema = z.object({
  enabled: z.boolean().optional(),
  disabledTools: z.array(z.string()).optional(),
});

const ProviderProfileThinkingOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
});

export const ProviderProfileModelSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
  thinkingOptions: z.array(ProviderProfileThinkingOptionSchema).optional(),
});

export const ProviderGatewaySchema = z.object({
  /** Model ids from the gateway's own list that this account leaves out. Absent means none. */
  hiddenModels: z.array(z.string()).optional(),
  /** The owner allowed this account's key over plain http to another machine. */
  plainHttp: z.boolean().optional(),
});

export const ProviderOverrideSchema = z.object({
  extends: z.string().optional(),
  installationAccountId: z.string().uuid().optional(),
  label: z.string().optional(),
  description: z.string().optional(),
  command: z.array(z.string().min(1)).min(1).optional(),
  env: z.record(z.string(), z.string()).optional(),
  /**
   * Claude providers with the same pool share project memory; other families accept and ignore it.
   * Daemons older than the field drop it from config.json on their next settings write.
   */
  memoryPool: MemoryPoolNameSchema.optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  // COMPAT(providerParams): added in v0.10.0, remove after 2027-03-30 once configs use options.
  params: z.record(z.string(), z.unknown()).optional(),
  models: z.array(ProviderProfileModelSchema).optional(),
  additionalModels: z.array(ProviderProfileModelSchema).optional(),
  disallowedTools: z.array(z.string()).optional(),
  paseoTools: ProviderPaseoToolsPolicySchema.optional(),
  enabled: z.boolean().optional(),
  /** Continue threads automatically after this account's usage limit resets. Absent means on. */
  autoResumeAfterUsageLimit: z.boolean().optional(),
  // COMPAT(primaryConnectionAutomatic): added 2026-11-25. Whether Automatic may launch system
  // threads on this account; absent means it may. Older daemons strip the key.
  automaticPrimary: z.boolean().optional(),
  order: z.number().optional(),
  // COMPAT(accountOrderFloor): added 2026-12-24. The percent left at or below which threads that
  // move automatically leave this account and nothing is placed on it automatically; absent
  // means it is used until it is about to run out. Older daemons strip the key and keep today's
  // rule.
  moveOnAtPct: z.number().int().min(0).max(90).optional(),
  // Suppress a plugin registration after the user deletes its provider connection.
  removed: z.boolean().optional(),
  // COMPAT(providerGateway): added 2026-12-08, retain until 2027-06-08. Marks an account that
  // extends claude and reaches a model gateway with a key from the host key store. An older
  // daemon strips the mark and launches the entry as an ordinary account without its key.
  // KNOWN-LIMITATION(gateway-daemon-rollback): an older daemon drops this mark and writes the entry back without it; accepted because the release notes say to remove gateway accounts before a rollback and the newer daemon restores the mark it can; to close: have older daemons keep unknown provider fields, or refuse to start with a gateway account present.
  gateway: ProviderGatewaySchema.optional(),
});

const BUILTIN_PROVIDER_IDS = ["claude", "codex", "copilot", "opencode", "pi", "omp"] as const;
const FORBIDDEN_PROVIDER_IDS = new Set(["__proto__", "constructor", "prototype"]);
export const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

export function isValidProviderId(value: string): boolean {
  return (
    PROVIDER_ID_PATTERN.test(value) && !value.includes("..") && !FORBIDDEN_PROVIDER_IDS.has(value)
  );
}

export function isValidGenericAccountBase(value: string): boolean {
  return (
    value.length <= 64 &&
    value !== "acp" &&
    value !== "claude" &&
    value !== "codex" &&
    isValidProviderId(value)
  );
}

export const ProviderOverridesSchema = z
  .record(z.string(), ProviderOverrideSchema)
  .superRefine((providers, ctx) => {
    const builtinProviderIdSet = new Set<string>(BUILTIN_PROVIDER_IDS);

    for (const [providerId, provider] of Object.entries(providers)) {
      if (!isValidProviderId(providerId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [providerId],
          message: `Provider ID "${providerId}" must match ${PROVIDER_ID_PATTERN}.`,
        });
      }

      const isBuiltinProvider = builtinProviderIdSet.has(providerId);
      // Config loads before plugin registration. An entry without extends is an override;
      // registry construction decides whether its base or target provider exists.
      if (!isBuiltinProvider && provider.extends !== undefined && !provider.label) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [providerId, "label"],
          message: `Custom provider "${providerId}" must declare label.`,
        });
      }

      if (provider.extends !== undefined) {
        if (!isValidProviderId(provider.extends)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [providerId, "extends"],
            message: `Provider "${providerId}" extends invalid provider "${provider.extends}".`,
          });
        } else if (provider.extends === providerId) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [providerId, "extends"],
            message: `Provider "${providerId}" cannot extend itself.`,
          });
        }
      }

      if (provider.extends === "acp" && !provider.command) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [providerId, "command"],
          message: `Provider "${providerId}" extending "acp" must declare command.`,
        });
      }
    }
  });

export const AgentProviderRuntimeSettingsMapSchema = z
  .record(z.string(), ProviderRuntimeSettingsSchema)
  .superRefine((providers, ctx) => {
    for (const providerId of Object.keys(providers)) {
      const parsedProviderId = AgentProviderSchema.safeParse(providerId);
      if (!parsedProviderId.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [providerId],
          message: `Invalid agent provider "${providerId}".`,
        });
      }
    }
  });

export type ProviderCommand = z.infer<typeof ProviderCommandSchema>;
export type ProviderRuntimeSettings = z.infer<typeof ProviderRuntimeSettingsSchema>;
export type ProviderPaseoToolsPolicy = z.infer<typeof ProviderPaseoToolsPolicySchema>;
export type ProviderProfileModel = z.infer<typeof ProviderProfileModelSchema>;
export type ProviderOverride = z.infer<typeof ProviderOverrideSchema>;
export type ProviderOverrides = z.infer<typeof ProviderOverridesSchema>;
export type AgentProviderRuntimeSettingsMap = Partial<
  Record<AgentProvider, ProviderRuntimeSettings>
>;
