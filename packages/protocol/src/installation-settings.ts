import { InstallationProviderSchema, type InstallationProvider } from "./installation-provider.js";
import { InstallationSkillSchema } from "./skill-library.js";
import { InstallationPluginSchema } from "./plugin-installation.js";
import { z } from "zod";
import { TerminalProfileSchema } from "./terminal-profile.js";
import type { ProviderOverrides } from "./provider-config.js";
import { AgentSkillSelectionSchema } from "./agent-profile.js";
import { ACCOUNT_ORDER_AFTER_LAST_CHOICES } from "./account-order.js";

const ACCOUNT_REFERENCE_PREFIX = "installation-account/";

export function installationProviderReference(
  provider: string,
  providers: ProviderOverrides,
): string {
  const accountId = providers[provider]?.installationAccountId;
  return accountId ? `${ACCOUNT_REFERENCE_PREFIX}${accountId}` : provider;
}

/** Resolve only explicit bindings. Labels and provider ordering are not account identity. */
export function localInstallationProvider(
  reference: string,
  providers: ProviderOverrides,
): string | null {
  if (!reference.startsWith(ACCOUNT_REFERENCE_PREFIX)) return reference;
  const accountId = reference.slice(ACCOUNT_REFERENCE_PREFIX.length);
  const matches = Object.entries(providers).filter(
    ([, provider]) =>
      provider.installationAccountId === accountId &&
      !provider.removed &&
      provider.enabled !== false,
  );
  return matches.length === 1 ? matches[0][0] : null;
}

// Environment-local recovery data. Never include this in installation snapshots or journals.
export const InstallationResourceBindingsSchema = z.strictObject({
  terminalProfiles: z.array(TerminalProfileSchema),
  metadataProviders: z.array(
    z
      .object({
        provider: z.string(),
        model: z.string().optional(),
        thinkingOptionId: z.string().optional(),
      })
      .passthrough(),
  ),
});

const EnvironmentIdSchema = z.string().min(1);
const RevisionSchema = z.number().int().nonnegative();

export const InstallationTerminalProfileSchema = TerminalProfileSchema.pick({
  id: true,
  name: true,
  command: true,
  args: true,
  icon: true,
}).strict();

const MetadataProviderSchema = z.strictObject({
  provider: z.string().min(1),
  model: z.string().min(1).optional(),
  thinkingOptionId: z.string().min(1).optional(),
});

/**
 * Per-project exclusions, stored by the installation and never in `paseo.json`. They add to the
 * environment's resource exclusions for agents and workspaces in that project.
 */
export const InstallationProjectPolicySchema = z.strictObject({
  excludedEnvironments: z.array(z.enum(["host", "container"])).optional(),
  providerIds: z.array(z.string().min(1)).optional(),
  profileIds: z.array(z.string().min(1)).optional(),
  skillIdentities: z.array(z.string().min(1)).optional(),
});
export type InstallationProjectPolicy = z.infer<typeof InstallationProjectPolicySchema>;

const PROJECT_POLICY_FIELDS = [
  "excludedEnvironments",
  "providerIds",
  "profileIds",
  "skillIdentities",
] as const;

/** Drive-letter (`C:\` or `C:/`) or UNC (`\\server\share`) Windows paths. */
function isWindowsPolicyPath(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/u.test(value) || /^\\\\[^\\/]+[\\/][^\\/]+/u.test(value);
}

/**
 * Project policies are keyed by the project's absolute root path without a trailing separator.
 * Inside the shared Projects folder that path names the same project in every environment.
 */
export function projectPolicyKey(rootPath: string): string {
  if (isWindowsPolicyPath(rootPath)) {
    const stripped = rootPath.replace(/[\\/]+$/u, "");
    // A drive root keeps its separator.
    return /^[a-zA-Z]:$/u.test(stripped) ? `${stripped}\\` : stripped;
  }
  return rootPath.replace(/\/+$/u, "") || "/";
}

/** True for an absolute POSIX or Windows root path already in its `projectPolicyKey` form. */
export function isProjectPolicyKey(value: string): boolean {
  return (value.startsWith("/") || isWindowsPolicyPath(value)) && projectPolicyKey(value) === value;
}

/**
 * The text a policy path is compared by, ending in a separator so that a prefix test means
 * "at or inside". Windows paths compare with either separator and without case, as NTFS
 * does; POSIX paths compare exactly. Purely lexical: callers resolve real paths first.
 */
function comparablePolicyPath(value: string): string {
  const key = projectPolicyKey(value);
  if (isWindowsPolicyPath(key)) {
    const normalized = key.replaceAll("/", "\\").toLowerCase();
    return normalized.endsWith("\\") ? normalized : `${normalized}\\`;
  }
  return key === "/" ? "/" : `${key}/`;
}

/**
 * The union of every policy whose project root is one of `paths` or contains it, so a policy
 * also covers subdirectories and checkouts inside the project folder.
 */
export function effectiveProjectPolicy(
  policies: Readonly<Record<string, InstallationProjectPolicy>> | undefined,
  paths: readonly string[],
): Required<InstallationProjectPolicy> {
  const effective: Required<InstallationProjectPolicy> = {
    excludedEnvironments: [],
    providerIds: [],
    profileIds: [],
    skillIdentities: [],
  };
  const candidates = paths.map(comparablePolicyPath);
  for (const [root, policy] of Object.entries(policies ?? {})) {
    const prefix = comparablePolicyPath(root);
    if (!candidates.some((path) => path.startsWith(prefix))) continue;
    for (const field of PROJECT_POLICY_FIELDS) {
      for (const value of policy[field] ?? []) {
        const values: string[] = effective[field];
        if (!values.includes(value)) values.push(value);
      }
    }
  }
  return effective;
}

/** A daemon's primary connection: a provider id in this environment and an optional profile. */
export const DaemonPrimaryConnectionSchema = z
  .object({ provider: z.string().min(1), profileId: z.string().min(1).optional() })
  .passthrough();
export type DaemonPrimaryConnection = z.infer<typeof DaemonPrimaryConnectionSchema>;

/**
 * The one connection system threads (the Optimizer, Factory and other daemon-created agents)
 * launch with. `providerId` is an installation provider definition id, never a label;
 * `profileId` is an optional shared profile to launch through.
 */
export const InstallationPrimaryConnectionSchema = z.strictObject({
  providerId: z.string().min(1),
  profileId: z.string().min(1).optional(),
});
export type InstallationPrimaryConnection = z.infer<typeof InstallationPrimaryConnectionSchema>;

/**
 * The owner's local time zone as IANA names. `override` is the owner's explicit choice and null
 * means automatic; `reported` is the zone an unlocked owner client's browser reported last, so
 * daemons know the automatic zone while no client is connected.
 */
export const InstallationTimeZoneSchema = z.strictObject({
  override: z.string().min(1).max(64).nullable(),
  reported: z.string().min(1).max(64).nullable(),
});
export type InstallationTimeZone = z.infer<typeof InstallationTimeZoneSchema>;

/** The daemon's copy of the time zone setting, with the same meaning. */
export const DaemonTimeZoneSchema = z
  .object({
    override: z.string().min(1).max(64).nullable(),
    reported: z.string().min(1).max(64).nullable(),
  })
  .passthrough();
export type DaemonTimeZone = z.infer<typeof DaemonTimeZoneSchema>;

/** The value before anyone chose or reported a zone. */
export const UNSET_TIME_ZONE: InstallationTimeZone = { override: null, reported: null };

/** Whether this runtime knows `zone` as an IANA time zone. */
export function isKnownTimeZone(zone: string): boolean {
  // Intl also accepts bare offsets such as "+01:00". They are not zones: they ignore daylight
  // saving, so a stored one would be wrong for half the year.
  if (/^[+-]\d/.test(zone)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

/** The zone owner-facing times use: the override, otherwise the last reported browser zone. */
export function effectiveTimeZone(
  setting: Pick<InstallationTimeZone, "override" | "reported"> | null | undefined,
): { zone: string; source: "override" | "browser" } | null {
  if (setting?.override) return { zone: setting.override, source: "override" };
  if (setting?.reported) return { zone: setting.reported, source: "browser" };
  return null;
}

/** The effective zone's name, or null when none is known. */
export function effectiveTimeZoneName(
  setting: Pick<InstallationTimeZone, "override" | "reported"> | null | undefined,
): string | null {
  return effectiveTimeZone(setting)?.zone ?? null;
}

/**
 * The definition that names the primary connection in one environment. The shared default
 * connection of a provider type can be stored as one definition per environment, so another
 * unbound default definition of the same type stands in for it.
 */
export function primaryConnectionBinding(
  settings: Pick<InstallationSettings, "primaryConnection" | "providerDefinitions">,
  serverId: string,
): InstallationProvider | null {
  const primary = settings.primaryConnection;
  if (!primary) return null;
  const definitions = settings.providerDefinitions ?? [];
  const chosen = definitions.find((entry) => entry.id === primary.providerId);
  if (!chosen || chosen.removed) return null;
  if (chosen.bindings[serverId]) return chosen;
  if (!isDefaultConnection(chosen)) return null;
  return (
    definitions.find(
      (entry) =>
        !entry.removed &&
        entry.providerType === chosen.providerType &&
        isDefaultConnection(entry) &&
        Boolean(entry.bindings[serverId]),
    ) ?? null
  );
}

/** A provider's shared default connection: no account, bound by its type name everywhere. */
export function isDefaultConnection(definition: InstallationProvider): boolean {
  return (
    !definition.accountId &&
    Object.values(definition.bindings).every((id) => id === definition.providerType)
  );
}

/**
 * Whether threads move along the owner's account order, and what happens once every account
 * in it is out. The order itself is the Settings order: provider families by `policy.order`,
 * then each account's position in `providerDefinitions` within its family.
 */
export const InstallationAccountOrderMovesSchema = z.strictObject({
  enabled: z.boolean(),
  afterLast: z.enum(ACCOUNT_ORDER_AFTER_LAST_CHOICES),
});
export type InstallationAccountOrderMoves = z.infer<typeof InstallationAccountOrderMovesSchema>;
/** Off: no thread moves, as before the feature. */
export const UNSET_ACCOUNT_ORDER_MOVES: InstallationAccountOrderMoves = {
  enabled: false,
  afterLast: "wait",
};

/**
 * "When a plan runs out" (Settings › Accounts): whether Vorteo, choosing an account by itself,
 * may let it go past its plan on money Vorteo can read: OpenAI credits (a balance above 0) and
 * Claude extra usage (its reading says Enabled). Gateways never take part; an account the owner
 * picks himself for a thread may go past its plan under every choice.
 * - `keep-going`: every such account may.
 * - `wait`: none may (the default, and the rule before this setting).
 * - `per-account`: each account's own choice in `accounts`, else `pick` ("Only if I pick").
 */
export const PAID_USAGE_MODES = ["keep-going", "wait", "per-account"] as const;
export type PaidUsageMode = (typeof PAID_USAGE_MODES)[number];
export const PAID_USAGE_ACCOUNT_CHOICES = ["use", "pick"] as const;
export type PaidUsageAccountChoice = (typeof PAID_USAGE_ACCOUNT_CHOICES)[number];
export const InstallationPaidUsageSchema = z.strictObject({
  mode: z.enum(PAID_USAGE_MODES),
  /** By shared account definition id; read only in `per-account`. */
  accounts: z.record(z.string().min(1), z.enum(PAID_USAGE_ACCOUNT_CHOICES)),
});
export type InstallationPaidUsage = z.infer<typeof InstallationPaidUsageSchema>;
// Owner decision (14 December, superseding 11 December): with nothing saved (a fresh install
// or an upgrade), default to "wait" so no account spends prepaid credits or billed extra usage
// past its plan unless the owner explicitly opts in.
export const UNSET_PAID_USAGE: InstallationPaidUsage = { mode: "wait", accounts: {} };

/** An account's own choice when the owner has made none ("per-account" mode). */
export function defaultPaidUsageChoice(_providerType: string): PaidUsageAccountChoice {
  return "pick";
}

/**
 * "When a thread runs out of usage" (Settings › Accounts), beyond the next account of the same
 * provider, which "Move threads in this order" (`accountOrderMoves.enabled`) governs. Both
 * choices apply only while that switch is on, and only to a thread its provider has refused at
 * a usage limit.
 * - `nextModel`: once no account can run the thread's model, the thread continues on the next
 *   model its profile lists, usually on another provider, in a new session with a summary.
 * - `gateways`: whether such a move may land on a pay-per-use model gateway. `never`: no thread
 *   moves onto a gateway by itself. `profile`: only onto a gateway the thread's own profile
 *   lists. A gateway the profile does not list is never used.
 * - `extraUsageMustBeOff`: COMPAT(rolloverExtraUsage), added 2026-12-24. Claude's usage reading
 *   often does not say whether extra usage is on. False (the default): a thread still moves onto
 *   a Pro or Max account whose reading is silent. True: only onto one whose reading says extra
 *   usage is off. A reading that says it is on never takes a thread under either. Daemons that
 *   follow the choice always report the key; clients show the control only when it is present
 *   and send it only then, because an older daemon refuses an unknown key in a change.
 */
export const USAGE_ROLLOVER_GATEWAY_CHOICES = ["never", "profile"] as const;
export type UsageRolloverGatewayChoice = (typeof USAGE_ROLLOVER_GATEWAY_CHOICES)[number];
export const UsageRolloverSchema = z.object({
  nextModel: z.boolean(),
  gateways: z.enum(USAGE_ROLLOVER_GATEWAY_CHOICES),
  extraUsageMustBeOff: z.boolean().optional(),
});
export type UsageRollover = z.infer<typeof UsageRolloverSchema>;
/**
 * A change to "When a thread runs out of usage": only the controls the owner touched. The daemon
 * merges it into its current choice in one write, so two screens each changing one control keep
 * each other's change, and a screen showing an older value never writes that value back.
 */
export const UsageRolloverPatchSchema = z.strictObject({
  nextModel: z.boolean().optional(),
  gateways: z.enum(USAGE_ROLLOVER_GATEWAY_CHOICES).optional(),
  extraUsageMustBeOff: z.boolean().optional(),
});
export type UsageRolloverPatch = z.infer<typeof UsageRolloverPatchSchema>;
// Owner decisions (16 December 2026): with nothing saved, a stopped thread continues on its
// profile's next model, and never moves onto a pay-per-use gateway by itself.
export const UNSET_USAGE_ROLLOVER: UsageRollover = { nextModel: true, gateways: "never" };

/** A daemon's copy: the same choice, with the per-account choices by its local account ids. */
export const DaemonPaidUsageSchema = InstallationPaidUsageSchema;
export type DaemonPaidUsage = InstallationPaidUsage;

/**
 * May this account, chosen by Vorteo itself (not pressed by the owner), go past its plan on
 * money Vorteo can read? Gateways never: they run only when the owner picks them.
 */
export function paidUsageAllowedByDefault(input: {
  paidUsage: DaemonPaidUsage | undefined;
  /** The daemon's local account id. */
  account: string;
  providerType: string;
  gateway: boolean;
}): boolean {
  if (input.gateway) return false;
  const paid = input.paidUsage ?? UNSET_PAID_USAGE;
  if (paid.mode === "keep-going") return true;
  if (paid.mode === "wait") return false;
  return (paid.accounts[input.account] ?? defaultPaidUsageChoice(input.providerType)) === "use";
}

export const InstallationSettingsSchema = z.strictObject({
  browserTools: z.strictObject({ enabled: z.boolean() }).optional(),
  providerDefinitions: z.array(InstallationProviderSchema).optional(),
  plugins: z.array(InstallationPluginSchema).optional(),
  skillLibrary: z.array(InstallationSkillSchema).optional(),
  skills: z.strictObject({ selection: AgentSkillSelectionSchema }).optional(),
  mcp: z.strictObject({ injectIntoAgents: z.boolean() }),
  appendSystemPrompt: z.string(),
  autoArchiveAfterMerge: z.boolean(),
  enableTerminalAgentHooks: z.boolean(),
  metadataGeneration: z.strictObject({ providers: z.array(MetadataProviderSchema) }),
  pluginsEnabled: z.boolean(),
  terminalProfiles: z.array(InstallationTerminalProfileSchema),
  resourceExclusions: z.record(
    EnvironmentIdSchema,
    z.strictObject({
      browserTools: z.boolean().optional(),
      providerIds: z.array(z.string().min(1)).optional(),
      pluginIds: z.array(z.string()).optional(),
      skillIdentities: z.array(z.string().min(1)).optional(),
      terminalProfileIds: z.array(z.string()),
      metadataProviderIds: z.array(z.string().min(1)),
    }),
  ),
  // COMPAT(projectPolicies): added 2026-10-22. Coordinators send it only to readers that ask
  // with `projectPolicies=1`, because older strict readers reject unknown keys.
  projectPolicies: z.record(z.string().min(1), InstallationProjectPolicySchema).optional(),
  // COMPAT(primaryConnection): added 2026-11-05. Sent only to readers that ask with
  // `primaryConnection=1`, because older strict readers reject unknown keys. Absent means not
  // chosen yet, so the coordinator adopts the only usable connection; null means the owner
  // has to choose.
  primaryConnection: InstallationPrimaryConnectionSchema.nullable().optional(),
  // COMPAT(timeZoneSetting): added 2026-11-13. Sent only to readers that ask with `timeZone=1`
  // or the X-Vorteo-Time-Zone header, because older strict readers reject unknown keys. Absent
  // means the coordinator predates the setting.
  timeZone: InstallationTimeZoneSchema.optional(),
  // COMPAT(accountOrderMoves): added 2026-12-09. Sent only to readers that ask with
  // `accountOrderMoves=1` or the X-Vorteo-Account-Order-Moves header, because older strict
  // readers reject unknown keys. Absent means the coordinator predates the setting.
  accountOrderMoves: InstallationAccountOrderMovesSchema.optional(),
  // COMPAT(paidUsage): added 2026-12-11. Sent only to readers that ask with `paidUsage=1` or the
  // X-Vorteo-Paid-Usage header, because older strict readers reject unknown keys. Absent means
  // the coordinator predates the setting.
  paidUsage: InstallationPaidUsageSchema.optional(),
});
export type InstallationSettings = z.infer<typeof InstallationSettingsSchema>;
export const InstallationSettingsFieldSchema = InstallationSettingsSchema.keyof();
export type InstallationSettingsField = z.infer<typeof InstallationSettingsFieldSchema>;
export const InstallationSettingsPatchSchema = InstallationSettingsSchema.partial();
export type InstallationSettingsPatch = z.infer<typeof InstallationSettingsPatchSchema>;

export const InstallationSettingsUpdateSchema = z.strictObject({
  expectedRevision: RevisionSchema,
  settings: InstallationSettingsPatchSchema,
  confirmedSkillRemovals: z.record(EnvironmentIdSchema, z.array(z.string().min(1))).optional(),
});
export type InstallationSettingsUpdate = z.infer<typeof InstallationSettingsUpdateSchema>;

export const InstallationSettingsEnvironmentStatusSchema = z.strictObject({
  appliedRevision: RevisionSchema.nullable(),
  pendingRevision: RevisionSchema.nullable(),
  error: z
    .enum([
      "read_failed",
      "patch_failed",
      "verification_failed",
      "account_binding_unavailable",
      "skill_removal_review_required",
      "plugin_projection_failed",
      "skill_projection_failed",
    ])
    .nullable(),
});

const SnapshotBaseSchema = z.strictObject({
  version: z.literal(1),
  revision: RevisionSchema,
  sources: z.record(EnvironmentIdSchema, InstallationSettingsEnvironmentStatusSchema),
});

export const InstallationSettingsSnapshotSchema = z.union([
  SnapshotBaseSchema.extend({
    revision: z.literal(0),
    settings: z.null(),
    conflicts: z.never().optional(),
  }),
  SnapshotBaseSchema.extend({
    revision: z.number().int().positive(),
    settings: z.null(),
    conflicts: z.strictObject({
      candidates: z.record(EnvironmentIdSchema, InstallationSettingsSchema),
      fields: z.array(InstallationSettingsFieldSchema).min(1),
    }),
  }),
  SnapshotBaseSchema.extend({
    revision: z.number().int().positive(),
    settings: InstallationSettingsSchema,
    conflicts: z.never().optional(),
  }),
]);
export type InstallationSettingsSnapshot = z.infer<typeof InstallationSettingsSnapshotSchema>;
