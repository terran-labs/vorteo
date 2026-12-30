import { z } from "zod";

/**
 * Sharing: people other than the owner, signed in through the share gateway, with
 * authority over specific places. This module is the shared contract for the policy
 * engine, the store, the gateway and the interface. See docs/sharing.md.
 *
 * These schemas are pure structural declarations (no transform, catch or preprocess),
 * so they can be embedded in WebSocket messages later without change.
 */

const ID = /^[0-9a-f]{16}$/;

export const PersonIdSchema = z.string().regex(/^per_[0-9a-f]{16}$/);
export const GroupIdSchema = z.string().regex(/^grp_[0-9a-f]{16}$/);
export const SpaceIdSchema = z.string().regex(/^spc_[0-9a-f]{16}$/);
export const ShareGrantIdSchema = z.string().regex(/^sgr_[0-9a-f]{16}$/);
export const ShareInviteIdSchema = z.string().regex(ID);
/** An id owned by another registry (workspace, agent, thing). Bounded so it cannot bloat the store. */
const ExternalIdSchema = z.string().min(1).max(128);

/** Session principal ID of a signed-in person. Namespaced like `service:<id>`. */
export function personSessionPrincipalId(personId: string): string {
  return `person:${personId}`;
}

/**
 * What a share grant can allow. These are resource-scoped and separate from the
 * daemon-wide permissions in `DAEMON_PERMISSIONS`: holding one never implies a
 * daemon permission. Additive only; there is no deny.
 *
 * `thread.send`, `files.write` and `terminal.use` run code or change files in the
 * workspace. The policy engine honors them only where execution is isolated; see
 * `EXECUTION_CAPABILITIES`.
 */
export const SHARE_CAPABILITIES = [
  /** See the place and its name in the tree. Every other capability needs it. */
  "place.read",
  /** Read thread timelines, checklists, journals and questions. */
  "thread.read",
  /** Send messages to threads and answer their questions. */
  "thread.send",
  /** Stop a running turn. */
  "thread.stop",
  /** Create threads and change a thread's model, mode or title. */
  "thread.configure",
  /** List and read files, diffs and git state inside the workspace root. */
  "files.read",
  /** Create, change and delete files and run git operations inside the workspace root. */
  "files.write",
  /** Open and type into terminals in the workspace. */
  "terminal.use",
  /** Open documents, boards and widgets. */
  "thing.read",
  /** Edit documents, draw on boards and change widget state. */
  "thing.write",
  /** Delete things or clear their history. */
  "thing.wipe",
  /** Change the place's name, settings and inherited configuration. */
  "place.configure",
  /** Grant others capabilities the grantor holds here, and create invitations. */
  "place.share",
  /** Move the place within the tree. */
  "place.move",
] as const;
export const ShareCapabilitySchema = z.enum(SHARE_CAPABILITIES);
export type ShareCapability = z.infer<typeof ShareCapabilitySchema>;

/**
 * Capabilities that amount to running code as the workspace's execution account. A
 * message to a full-tool agent is delegated action: the agent runs commands with its
 * own tools. The policy engine strips these unless the workspace's execution is
 * isolated or the owner explicitly chose to trust the grantee with the Host account.
 */
export const EXECUTION_CAPABILITIES: readonly ShareCapability[] = [
  "thread.send",
  "thread.configure",
  "files.write",
  "terminal.use",
];

/**
 * Interface presets. A grant stores its explicit capabilities; the preset name is a
 * display label only and is never evaluated, so adding a capability to a preset
 * later cannot widen an existing grant (docs/permissions.md).
 */
export const SHARE_ROLE_PRESETS = ["viewer", "participant", "editor", "admin"] as const;
export const ShareRolePresetSchema = z.enum(SHARE_ROLE_PRESETS);
export type ShareRolePreset = z.infer<typeof ShareRolePresetSchema>;

export const SHARE_ROLE_PRESET_CAPABILITIES: Readonly<
  Record<ShareRolePreset, readonly ShareCapability[]>
> = {
  viewer: ["place.read", "thread.read", "files.read", "thing.read"],
  participant: ["place.read", "thread.read", "thread.send", "files.read", "thing.read"],
  editor: [
    "place.read",
    "thread.read",
    "thread.send",
    "thread.stop",
    "thread.configure",
    "files.read",
    "files.write",
    "terminal.use",
    "thing.read",
    "thing.write",
  ],
  admin: SHARE_CAPABILITIES,
};

/**
 * A node of the places tree. The root holds spaces and unplaced workspaces; a space
 * holds spaces and workspaces; a workspace holds its threads and things. Only spaces
 * are stored by the sharing store: workspaces and threads keep their existing
 * registries and are placed by reference.
 */
export const PlaceRefSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("root") }),
  z.object({ kind: z.literal("space"), id: SpaceIdSchema }),
  z.object({ kind: z.literal("workspace"), id: ExternalIdSchema }),
  z.object({ kind: z.literal("thread"), id: ExternalIdSchema }),
  z.object({ kind: z.literal("thing"), id: ExternalIdSchema }),
]);
export type PlaceRef = z.infer<typeof PlaceRefSchema>;

/** A shared folder: a server-enforced container, unlike a cosmetic sidebar folder. */
export const ShareSpaceSchema = z.object({
  id: SpaceIdSchema,
  name: z.string().min(1).max(120),
  /** Null places the space at the root. */
  parentSpaceId: SpaceIdSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  archivedAt: z.string().nullable(),
});
export type ShareSpace = z.infer<typeof ShareSpaceSchema>;

/**
 * How a shared workspace runs code for people other than the owner.
 * - `unset`: nothing chosen; execution capabilities are stripped.
 * - `sandboxed`: an isolated account or container named by `targetId`. Execution
 *   capabilities are honored only while the daemon reports that target ready.
 * - `trusted_host`: the owner accepted that the named people can act as the Host
 *   account. It covers only `personIds`; someone granted access later is not
 *   trusted until the owner adds them. Only the owner principal sets any mode.
 */
export const ShareExecutionIsolationSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("unset") }),
  z.object({ mode: z.literal("sandboxed"), targetId: ExternalIdSchema }),
  z.object({
    mode: z.literal("trusted_host"),
    personIds: z.array(PersonIdSchema).min(1).max(100),
    acceptedAt: z.string(),
    acceptedBy: z.string().min(1),
  }),
]);
export type ShareExecutionIsolation = z.infer<typeof ShareExecutionIsolationSchema>;

/** Sharing settings of one workspace, keyed by its opaque workspace ID. */
export const ShareWorkspacePlacementSchema = z.object({
  workspaceId: ExternalIdSchema,
  /** Null leaves the workspace at the root, outside every space. */
  spaceId: SpaceIdSchema.nullable(),
  execution: ShareExecutionIsolationSchema,
  updatedAt: z.string(),
});
export type ShareWorkspacePlacement = z.infer<typeof ShareWorkspacePlacementSchema>;

/**
 * A sign-in identity. `issuer` and `subject` together are the immutable key; an
 * email can be renamed or reassigned and never identifies a person on its own.
 */
export const PersonIdentitySchema = z.object({
  provider: z.string().min(1),
  issuer: z.string().min(1),
  subject: z.string().min(1),
  email: z.string().min(3).max(320),
  emailVerified: z.boolean(),
  linkedAt: z.string(),
});
export type PersonIdentity = z.infer<typeof PersonIdentitySchema>;

export const PersonSchema = z.object({
  id: PersonIdSchema,
  displayName: z.string().min(1).max(120),
  avatarUrl: z.string().max(2048).nullable(),
  identities: z.array(PersonIdentitySchema),
  createdAt: z.string(),
  /** Set to refuse every sign-in and strip every grant without deleting history. */
  disabledAt: z.string().nullable(),
  /** Sessions signed in before this time are refused ("End sign-ins"). */
  signInsEndedAt: z.string().nullable(),
});
export type Person = z.infer<typeof PersonSchema>;

export const ShareGroupSchema = z.object({
  id: GroupIdSchema,
  name: z.string().min(1).max(120),
  memberPersonIds: z.array(PersonIdSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ShareGroup = z.infer<typeof ShareGroupSchema>;

export const ShareSubjectSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("person"), id: PersonIdSchema }),
  z.object({ kind: z.literal("group"), id: GroupIdSchema }),
]);
export type ShareSubject = z.infer<typeof ShareSubjectSchema>;

/** Additive authority of one subject at one place and everything below it. */
export const ShareGrantSchema = z.object({
  id: ShareGrantIdSchema,
  subject: ShareSubjectSchema,
  place: PlaceRefSchema,
  capabilities: z.array(ShareCapabilitySchema).min(1),
  /** Display label only; never evaluated. */
  preset: ShareRolePresetSchema.nullable(),
  /** Principal that issued the grant: "owner" or `person:<id>`. */
  issuerPrincipalId: z.string().min(1),
  createdAt: z.string(),
  expiresAt: z.string().nullable(),
});
export type ShareGrant = z.infer<typeof ShareGrantSchema>;

/**
 * A place marked private stops inheritance: grants on its ancestors do not reach it
 * or anything below it. Grants on the place itself still apply.
 */
export const SharePrivateMarkSchema = z.object({
  place: PlaceRefSchema,
  markedAt: z.string(),
});
export type SharePrivateMark = z.infer<typeof SharePrivateMarkSchema>;

/**
 * An invitation. Redeeming it requires a verified sign-in; it then creates or finds
 * the person and adds one grant. The secret is shown once and stored as a hash.
 */
export const ShareInviteSchema = z.object({
  id: ShareInviteIdSchema,
  place: PlaceRefSchema,
  capabilities: z.array(ShareCapabilitySchema).min(1),
  preset: ShareRolePresetSchema.nullable(),
  groupId: GroupIdSchema.nullable(),
  /** When set, only these lowercase verified emails may redeem. */
  emailAllowlist: z.array(z.string().min(3).max(320)).max(100).nullable(),
  issuerPrincipalId: z.string().min(1),
  createdAt: z.string(),
  expiresAt: z.string(),
  maxUses: z.number().int().min(1).max(1000),
  uses: z.number().int().min(0),
  revokedAt: z.string().nullable(),
});
export type ShareInvite = z.infer<typeof ShareInviteSchema>;

/** One person's change in a move preview. */
export const ShareAccessChangeSchema = z.object({
  personId: PersonIdSchema,
  place: PlaceRefSchema,
  gained: z.array(ShareCapabilitySchema),
  lost: z.array(ShareCapabilitySchema),
});
export type ShareAccessChange = z.infer<typeof ShareAccessChangeSchema>;

/** The single refusal for a missing, hidden or forbidden target. */
export const SHARE_ACCESS_DENIED = "access_denied";
