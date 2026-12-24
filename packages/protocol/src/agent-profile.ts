import { SkillPolicySchema } from "./skill-library.js";
import { z } from "zod";
import { QuotaReservePolicySchema } from "./quota-reserve.js";

/**
 * One acceptable model in a profile. Permissions (`modeId`), effort and speed
 * (`featureValues`) live here because their option ids differ between providers.
 * `provider` is a provider type or a local account id, as on a version 1 profile.
 * An entry without `model` inherits the account's current model until the owner pins one.
 */
export const ProfileModelEntrySchema = z
  .object({
    provider: z.string(),
    model: z.string().optional(),
    modeId: z.string().optional(),
    thinkingOptionId: z.string().optional(),
    featureValues: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();
export type ProfileModelEntry = z.infer<typeof ProfileModelEntrySchema>;

/**
 * Per-profile Execution Node access configuration.
 * - `none`: Pure chat-only mode (`toolAccess: "none"`), with no file/shell/local tool access
 *   and no attached Execution Nodes.
 * - `selected`: Access granted to Main Host (`includeMainHost`, defaults to `true` when omitted)
 *   and/or linked Execution Nodes (`nodeIds`), with an optional `primaryNodeId` naming a linked
 *   node as primary (when omitted, Main Host is primary when included).
 *
 * Omission on an existing profile defaults cleanly to Main Host access so existing coding
 * profiles upgrade with zero breakage while preserving legacy `excludedEnvironments` on disk.
 */
export const ProfileNodeAccessSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("none") }).passthrough(),
  z
    .object({
      mode: z.literal("selected"),
      includeMainHost: z.boolean().optional(),
      nodeIds: z.array(z.string().min(1)).optional(),
      primaryNodeId: z.string().min(1).optional(),
    })
    .passthrough(),
]);
export type ProfileNodeAccess = z.infer<typeof ProfileNodeAccessSchema>;

/** An explicit policy, including a Home-only selection, requires Host enforcement. */
export function profileRequiresNodeAccessEnforcement(
  profile: Pick<AgentProfile, "nodeAccess"> | null | undefined,
): boolean {
  return profile?.nodeAccess !== undefined;
}

export interface ResolvedProfileNodeAccessNone {
  mode: "none";
}

export interface ResolvedProfileNodeAccessSelected {
  mode: "selected";
  includeMainHost: boolean;
  nodeIds: string[];
  primaryNodeId?: string;
}

export type ResolvedProfileNodeAccess =
  | ResolvedProfileNodeAccessNone
  | ResolvedProfileNodeAccessSelected;

/** Default node access when a profile omits `nodeAccess`: Main Host only (coding-ready). */
export const DEFAULT_PROFILE_NODE_ACCESS: ResolvedProfileNodeAccessSelected = {
  mode: "selected",
  includeMainHost: true,
  nodeIds: [],
};

/**
 * Resolves a profile's optional `nodeAccess` into its canonical runtime representation:
 * - Omission defaults cleanly to Main Host access (`includeMainHost: true`, no linked nodes).
 * - `mode: "none"` returns `{ mode: "none" }`.
 * - `mode: "selected"` deduplicates and trims `nodeIds`, keeps `primaryNodeId` only when it
 *   belongs to `nodeIds` (or promotes `nodeIds[0]` when `includeMainHost === false`), and fails
 *   closed to `{ mode: "none" }` if neither Main Host nor any linked node is selected.
 */
export function resolveProfileNodeAccess(
  nodeAccess: ProfileNodeAccess | undefined,
): ResolvedProfileNodeAccess {
  if (!nodeAccess) {
    return { mode: "selected", includeMainHost: true, nodeIds: [] };
  }
  if (nodeAccess.mode === "none") {
    return { mode: "none" };
  }
  const includeMainHost = nodeAccess.includeMainHost !== false;
  const seen = new Set<string>();
  const nodeIds: string[] = [];
  for (const rawId of nodeAccess.nodeIds ?? []) {
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    nodeIds.push(id);
  }
  if (!includeMainHost && nodeIds.length === 0) {
    return { mode: "none" };
  }
  const rawPrimary = nodeAccess.primaryNodeId?.trim() || undefined;
  let primaryNodeId: string | undefined;
  if (rawPrimary && seen.has(rawPrimary)) {
    primaryNodeId = rawPrimary;
  } else if (!includeMainHost) {
    primaryNodeId = nodeIds[0];
  }
  return {
    mode: "selected",
    includeMainHost,
    nodeIds,
    ...(primaryNodeId ? { primaryNodeId } : {}),
  };
}

/**
 * Normalizes a `ProfileNodeAccess` value for clean persistence on an `AgentProfile`.
 * Leaves `undefined` untouched so existing profiles do not churn on disk.
 */
export function normalizeProfileNodeAccess(
  nodeAccess: ProfileNodeAccess | undefined,
): ProfileNodeAccess | undefined {
  if (!nodeAccess) return undefined;
  const resolved = resolveProfileNodeAccess(nodeAccess);
  if (resolved.mode === "none") return { mode: "none" };
  return {
    mode: "selected",
    includeMainHost: resolved.includeMainHost,
    ...(resolved.nodeIds.length > 0 ? { nodeIds: resolved.nodeIds } : {}),
    ...(resolved.primaryNodeId ? { primaryNodeId: resolved.primaryNodeId } : {}),
  };
}

/**
 * A named launch bundle: a provider plus the agent-config values a client would
 * otherwise set one control at a time. Field names mirror `AgentSessionConfig`
 * so applying a profile is a copy rather than a translation table.
 *
 * Instructions and worker selection are launch-only. Existing sessions retain
 * their launch snapshot rather than resolving a mutable profile on resume.
 *
 * Version 2 adds `models`, an ordered list of acceptable models, and makes it
 * authoritative. Writers keep `provider`, `model`, `modeId`, `thinkingOptionId` and
 * `featureValues` equal to the first entry so version 1 readers, which ignore the
 * extra fields through `passthrough`, still launch that first model. Read models
 * through `profileModels`, never the flat fields.
 */
export const AgentProfileSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    excludedEnvironments: z.array(z.enum(["host", "container"])).optional(),
    /** Per-profile Execution Node access (`none` for chat-only, or `selected` nodes). */
    nodeAccess: ProfileNodeAccessSchema.optional(),
    /**
     * One permission level for every model line (`read-only`, `attended`, `unattended`); see
     * profile-permission-level.ts. A string, not an enum, so a later word refuses only this
     * profile on an older build. COMPAT(profilePermissionLevel): added 2026-12-19.
     */
    permissionLevel: z.string().optional(),
    nickname: z.string().optional(),
    quotaReservePolicy: QuotaReservePolicySchema.optional(),
    /** A key into the client's icon registry, not a glyph. Unknown keys draw the default. */
    icon: z.string().optional(),
    /** An identity colour name shared with host badges. Unknown values draw unthemed. */
    color: z.string().optional(),
    provider: z.string(),
    model: z.string().optional(),
    modeId: z.string().optional(),
    thinkingOptionId: z.string().optional(),
    featureValues: z.record(z.string(), z.unknown()).optional(),
    /** Free text, surfaced to orchestrating agents by the `list_profiles` MCP tool. */
    notes: z.string().optional(),
    instructions: z.string().optional(),
    skillPolicy: SkillPolicySchema.optional(),
    /** Selected automatically for new Vorton drafts on this host. */
    isDefault: z.boolean().optional(),
    workerProfileId: z.string().optional(),
    /**
     * Worker links: threads on this profile start workers only on these profiles. An empty list
     * means the same as an absent one: no links, so each thread chooses its workers' profile or
     * model itself. COMPAT(workerFreeChoice): before 2026-12-23 an empty list switched
     * delegation off; `delegation: "off"` now says that.
     */
    workerProfileIds: z.array(z.string()).optional(),
    /**
     * `"off"` stops this profile's threads from starting workers. A string, not an enum, so a
     * later word is read as "on" by an older build. COMPAT(workerFreeChoice): added 2026-12-23.
     */
    delegation: z.string().optional(),
    /** Explicit local account or portable installation account reference for this worker. */
    workerAccount: z.string().optional(),
    /** Explicitly remove the managed-worker count limit; omission retains the finite default. */
    uncappedWorkers: z.boolean().optional(),
    maxWorkers: z.number().int().min(1).max(8).optional(),
    /** Absent on version 1 profiles. */
    profileVersion: z.literal(2).optional(),
    /** Version 2: acceptable models in the owner's order of preference. */
    models: z.array(ProfileModelEntrySchema).min(1).optional(),
    /** Version 2: earlier ids that still name this profile (old threads, worker references). */
    legacyIds: z.array(z.string()).optional(),
  })
  .passthrough();

export type AgentProfile = z.infer<typeof AgentProfileSchema>;

/** Whether the profile's threads are stopped from starting workers. Only its own setting says so. */
export function profileDelegationOff(
  profile: Pick<AgentProfile, "delegation"> | null | undefined,
): boolean {
  return profile?.delegation === "off";
}

/** The profile's worker links, or undefined when it has none (an empty list is none). */
export function profileWorkerLinks(
  profile: Pick<AgentProfile, "workerProfileIds"> | null | undefined,
): string[] | undefined {
  const links = profile?.workerProfileIds;
  return links?.length ? links : undefined;
}

/** A profile's acceptable models in order. Version 1 profiles have exactly one. */
export function profileModels(profile: AgentProfile): ProfileModelEntry[] {
  if (profile.models && profile.models.length > 0) return profile.models;
  return [
    {
      provider: profile.provider,
      ...(profile.model?.trim() ? { model: profile.model.trim() } : {}),
      ...(profile.modeId ? { modeId: profile.modeId } : {}),
      ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
      ...(profile.featureValues && Object.keys(profile.featureValues).length > 0
        ? { featureValues: profile.featureValues }
        : {}),
    },
  ];
}

/**
 * `inherit`: one entry naming no model, so the account's current model is used.
 * `exact`: one named model and nothing else. `ordered`: several acceptable models.
 */
export type ProfileModelSelection = "inherit" | "exact" | "ordered";

export function profileModelSelection(profile: AgentProfile): ProfileModelSelection {
  const models = profileModels(profile);
  if (models.length > 1) return "ordered";
  return models[0]?.model?.trim() ? "exact" : "inherit";
}

/** Writes `models` and mirrors its first entry into the version 1 fields. */
export function withProfileModels(
  profile: AgentProfile,
  models: readonly ProfileModelEntry[],
): AgentProfile {
  const [first, ...rest] = models;
  if (!first) throw new Error("A profile needs at least one model entry.");
  const base: AgentProfile = { ...profile };
  delete base.model;
  delete base.modeId;
  delete base.thinkingOptionId;
  delete base.featureValues;
  return {
    ...base,
    profileVersion: 2,
    provider: first.provider,
    ...(first.model ? { model: first.model } : {}),
    ...(first.modeId ? { modeId: first.modeId } : {}),
    ...(first.thinkingOptionId ? { thinkingOptionId: first.thinkingOptionId } : {}),
    ...(first.featureValues ? { featureValues: first.featureValues } : {}),
    models: [first, ...rest],
  };
}

/**
 * The installation-wide profile list. One list replaces the per-provider workflow
 * groups; `defaultProfileId` is preselected in new threads. `aliases` maps earlier
 * profile ids to their profile here so old threads and callers keep resolving.
 */
export const ProfileLibrarySchema = z
  .object({
    version: z.literal(2),
    profiles: z.array(AgentProfileSchema),
    // KNOWN-LIMITATION(first-session-profile): nothing reads defaultProfileId to preselect a
    // profile, and the first-session rule (the owner's decision: start on the first account in
    // the account order, on its defaults) is not wired yet; accepted because the new-thread
    // wiring is a later step; to close: wire it in the new-thread list and let Send accept
    // account defaults without a saved profile.
    defaultProfileId: z.string().nullable(),
    aliases: z.record(z.string(), z.string()),
  })
  .passthrough();
export type ProfileLibrary = z.infer<typeof ProfileLibrarySchema>;

export const AgentSkillSelectionSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("all") }).strict(),
  z.object({ mode: z.literal("custom"), skills: z.array(z.string()) }).strict(),
]);
export type AgentSkillSelection = z.infer<typeof AgentSkillSelectionSchema>;
