import { z } from "zod";
import {
  GroupIdSchema,
  PersonIdSchema,
  PlaceRefSchema,
  ShareCapabilitySchema,
  ShareGrantIdSchema,
  ShareInviteIdSchema,
  ShareRolePresetSchema,
  ShareSubjectSchema,
  SpaceIdSchema,
} from "./sharing.js";

/**
 * Wire schemas for the owner's sharing management: who has access to what, and the
 * requests that change it (docs/sharing.md). Only the owner may send them; every
 * other caller gets the same `access_denied` response whatever they asked.
 *
 * COMPAT(sharing): added in 26.12.2401, remove gate after 2027-06-24 once daemon floor >=
 * 26.12.2401. Clients send these only when the daemon advertises
 * `server_info.features.sharing`.
 *
 * Pure structural declarations: no transform, catch or preprocess. Requests are
 * strict about capability and preset names, because the daemon validates them.
 * Responses carry those names as bounded strings, so a client keeps parsing when a
 * newer daemon knows a capability it does not. Every list in a response is capped;
 * the daemon cuts a longer list and sets `truncated`.
 */

const RequestIdSchema = z.string().min(1).max(128);
const WorkspaceIdSchema = z.string().min(1).max(128);
const NameSchema = z.string().min(1).max(120);
const TimestampSchema = z.string().max(64);
const PrincipalIdSchema = z.string().min(1).max(160);
const EmailSchema = z.string().min(3).max(320);
const CapabilityNameSchema = z.string().min(1).max(64);
const CapabilityNamesSchema = z.array(CapabilityNameSchema).max(64);
const PresetNameSchema = z.string().min(1).max(32);
const RequestedCapabilitiesSchema = z.array(ShareCapabilitySchema).min(1).max(64);

export const SHARING_OVERVIEW_LIMITS = {
  people: 500,
  groups: 200,
  groupMembers: 500,
  spaces: 500,
  placements: 2000,
  grants: 5000,
  invites: 500,
  privateMarks: 2000,
} as const;

/** How many rows a move preview or an access explanation carries at most. */
export const SHARING_PREVIEW_CHANGE_LIMIT = 2000;
export const SHARING_EXPLANATION_SOURCE_LIMIT = 500;

/**
 * Stable error codes of a sharing management response. The wire field is a bounded
 * string, not an enum, so a later code does not break an older client; treat an
 * unknown code as a plain failure.
 */
export const SHARING_MANAGEMENT_ERROR_CODES = [
  /** The caller is not the owner. The only answer a non-owner ever gets. */
  "access_denied",
  /** The sharing store cannot be read, so nothing is shown or changed. */
  "store_unavailable",
  "invalid_input",
  "not_found",
  /** The place does not resolve: an unplaced workspace, an archived space, an unknown thread. */
  "place_unreachable",
  /** A capability this release does not let the owner hand out yet. */
  "capability_not_allowed",
  "person_disabled",
  "space_cycle",
  "space_archived",
  "limit_reached",
  /** The store changed during the request and nothing was written; send it again. */
  "try_again",
] as const;
export type SharingManagementErrorCode = (typeof SHARING_MANAGEMENT_ERROR_CODES)[number];

export const SharingManagementErrorSchema = z.object({
  code: z.string().min(1).max(64),
  message: z.string().max(500),
});
export type SharingManagementError = z.infer<typeof SharingManagementErrorSchema>;

/** A person as the owner's interface lists them. Sign-in issuer and subject never leave the daemon. */
export const SharingPersonViewSchema = z.object({
  id: PersonIdSchema,
  displayName: NameSchema,
  /** The email of the sign-in linked first; display only, it never identifies a person. */
  email: EmailSchema.nullable(),
  avatarUrl: z.string().max(2048).nullable(),
  disabledAt: TimestampSchema.nullable(),
  signInsEndedAt: TimestampSchema.nullable(),
  /** Null while the daemon does not record sign-in times. */
  lastSignInAt: TimestampSchema.nullable(),
});
export type SharingPersonView = z.infer<typeof SharingPersonViewSchema>;

export const SharingGroupViewSchema = z.object({
  id: GroupIdSchema,
  name: NameSchema,
  memberPersonIds: z.array(PersonIdSchema).max(SHARING_OVERVIEW_LIMITS.groupMembers),
});
export type SharingGroupView = z.infer<typeof SharingGroupViewSchema>;

export const SharingSpaceViewSchema = z.object({
  id: SpaceIdSchema,
  name: NameSchema,
  parentSpaceId: SpaceIdSchema.nullable(),
  archivedAt: TimestampSchema.nullable(),
});
export type SharingSpaceView = z.infer<typeof SharingSpaceViewSchema>;

export const SharingPlacementViewSchema = z.object({
  workspaceId: WorkspaceIdSchema,
  /** Null when the workspace sits directly under the root. */
  spaceId: SpaceIdSchema.nullable(),
  /** `unset`, `sandboxed` or `trusted_host`; a newer daemon may send another mode. */
  executionMode: z.string().min(1).max(32),
});
export type SharingPlacementView = z.infer<typeof SharingPlacementViewSchema>;

export const SharingGrantViewSchema = z.object({
  id: ShareGrantIdSchema,
  subject: ShareSubjectSchema,
  place: PlaceRefSchema,
  capabilities: CapabilityNamesSchema,
  /** Display label only; never evaluated. */
  preset: PresetNameSchema.nullable(),
  issuerPrincipalId: PrincipalIdSchema,
  createdAt: TimestampSchema,
  expiresAt: TimestampSchema.nullable(),
});
export type SharingGrantView = z.infer<typeof SharingGrantViewSchema>;

/** An invitation without its secret. The token exists only in the create response. */
export const SharingInviteViewSchema = z.object({
  id: ShareInviteIdSchema,
  place: PlaceRefSchema,
  capabilities: CapabilityNamesSchema,
  preset: PresetNameSchema.nullable(),
  emailAllowlist: z.array(EmailSchema).max(100).nullable(),
  createdAt: TimestampSchema,
  expiresAt: TimestampSchema,
  maxUses: z.number().int().min(1).max(1000),
  uses: z.number().int().min(0),
  revokedAt: TimestampSchema.nullable(),
});
export type SharingInviteView = z.infer<typeof SharingInviteViewSchema>;

export const SharingPrivateMarkViewSchema = z.object({
  place: PlaceRefSchema,
  markedAt: TimestampSchema,
});
export type SharingPrivateMarkView = z.infer<typeof SharingPrivateMarkViewSchema>;

export const SharingOverviewSchema = z.object({
  people: z.array(SharingPersonViewSchema).max(SHARING_OVERVIEW_LIMITS.people),
  groups: z.array(SharingGroupViewSchema).max(SHARING_OVERVIEW_LIMITS.groups),
  spaces: z.array(SharingSpaceViewSchema).max(SHARING_OVERVIEW_LIMITS.spaces),
  placements: z.array(SharingPlacementViewSchema).max(SHARING_OVERVIEW_LIMITS.placements),
  grants: z.array(SharingGrantViewSchema).max(SHARING_OVERVIEW_LIMITS.grants),
  /** Invitations that can still be redeemed: not revoked, not expired, uses left. */
  pendingInvites: z.array(SharingInviteViewSchema).max(SHARING_OVERVIEW_LIMITS.invites),
  privateMarks: z.array(SharingPrivateMarkViewSchema).max(SHARING_OVERVIEW_LIMITS.privateMarks),
  /** True when any list was cut at its cap. */
  truncated: z.boolean(),
});
export type SharingOverview = z.infer<typeof SharingOverviewSchema>;

/**
 * One person's change at one place in a move preview. `gained` and `lost` never
 * share a capability. `revouched` lists execution capabilities the person holds both
 * before and after, but on different people's say-so: nothing they can do changes
 * today, yet the move decides whom the owner would have to trust with the Host
 * before the capability works.
 */
export const SharingAccessChangeSchema = z.object({
  personId: PersonIdSchema,
  place: PlaceRefSchema,
  gained: CapabilityNamesSchema,
  lost: CapabilityNamesSchema,
  revouched: CapabilityNamesSchema.optional(),
});
export type SharingAccessChange = z.infer<typeof SharingAccessChangeSchema>;

/** A grant that gives the person at least one capability at the place, and which ones. */
export const SharingAccessSourceSchema = z.object({
  grant: SharingGrantViewSchema,
  /** The capabilities this grant backs here, before execution stripping. */
  backs: CapabilityNamesSchema,
});
export type SharingAccessSource = z.infer<typeof SharingAccessSourceSchema>;

export const SharingAccessExplanationSchema = z.object({
  personId: PersonIdSchema,
  place: PlaceRefSchema,
  /** False when the place does not resolve; everything else is then empty. */
  reachable: z.boolean(),
  /** What the person can do at the place now. */
  effective: CapabilityNamesSchema,
  /** What their grants give before execution stripping; a superset of `effective`. */
  latent: CapabilityNamesSchema,
  sources: z.array(SharingAccessSourceSchema).max(SHARING_EXPLANATION_SOURCE_LIMIT),
});
export type SharingAccessExplanation = z.infer<typeof SharingAccessExplanationSchema>;

const MovablePlaceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("space"), id: SpaceIdSchema }),
  z.object({ kind: z.literal("workspace"), id: WorkspaceIdSchema }),
]);

export const SharingGetOverviewRequestSchema = z.object({
  type: z.literal("sharing.get_overview.request"),
  requestId: RequestIdSchema,
});

/** Places a workspace in a space, or under the root with null. The first placement is what shares it. */
export const SharingPlaceWorkspaceRequestSchema = z.object({
  type: z.literal("sharing.place_workspace.request"),
  requestId: RequestIdSchema,
  workspaceId: WorkspaceIdSchema,
  spaceId: SpaceIdSchema.nullable(),
});

export const SharingCreateSpaceRequestSchema = z.object({
  type: z.literal("sharing.create_space.request"),
  requestId: RequestIdSchema,
  name: NameSchema,
  parentSpaceId: SpaceIdSchema.nullable(),
});

export const SharingRenameSpaceRequestSchema = z.object({
  type: z.literal("sharing.rename_space.request"),
  requestId: RequestIdSchema,
  spaceId: SpaceIdSchema,
  name: NameSchema,
});

export const SharingMoveSpaceRequestSchema = z.object({
  type: z.literal("sharing.move_space.request"),
  requestId: RequestIdSchema,
  spaceId: SpaceIdSchema,
  parentSpaceId: SpaceIdSchema.nullable(),
});

export const SharingArchiveSpaceRequestSchema = z.object({
  type: z.literal("sharing.archive_space.request"),
  requestId: RequestIdSchema,
  spaceId: SpaceIdSchema,
});

/**
 * Give `capabilities`, or a `preset` whose list the daemon fills in, or both. With
 * both, the list is what is stored and the preset is kept as a label only when it
 * names exactly that list.
 */
export const SharingCreateInviteRequestSchema = z.object({
  type: z.literal("sharing.create_invite.request"),
  requestId: RequestIdSchema,
  place: PlaceRefSchema,
  preset: ShareRolePresetSchema.nullable(),
  capabilities: RequestedCapabilitiesSchema.nullable(),
  emailAllowlist: z.array(EmailSchema).min(1).max(100).nullable(),
  expiresAt: TimestampSchema,
  maxUses: z.number().int().min(1).max(1000),
});

export const SharingRevokeInviteRequestSchema = z.object({
  type: z.literal("sharing.revoke_invite.request"),
  requestId: RequestIdSchema,
  inviteId: ShareInviteIdSchema,
});

/** Preset and capabilities combine as in `sharing.create_invite.request`. */
export const SharingAddGrantRequestSchema = z.object({
  type: z.literal("sharing.add_grant.request"),
  requestId: RequestIdSchema,
  subject: ShareSubjectSchema,
  place: PlaceRefSchema,
  preset: ShareRolePresetSchema.nullable(),
  capabilities: RequestedCapabilitiesSchema.nullable(),
  expiresAt: TimestampSchema.nullable(),
});

export const SharingSetGrantCapabilitiesRequestSchema = z.object({
  type: z.literal("sharing.set_grant_capabilities.request"),
  requestId: RequestIdSchema,
  grantId: ShareGrantIdSchema,
  preset: ShareRolePresetSchema.nullable(),
  capabilities: RequestedCapabilitiesSchema.nullable(),
});

export const SharingRemoveGrantRequestSchema = z.object({
  type: z.literal("sharing.remove_grant.request"),
  requestId: RequestIdSchema,
  grantId: ShareGrantIdSchema,
});

/** Removes every grant made directly to the person. Grants to their groups stay. */
export const SharingRemovePersonGrantsRequestSchema = z.object({
  type: z.literal("sharing.remove_person_grants.request"),
  requestId: RequestIdSchema,
  personId: PersonIdSchema,
});

export const SharingDisablePersonRequestSchema = z.object({
  type: z.literal("sharing.disable_person.request"),
  requestId: RequestIdSchema,
  personId: PersonIdSchema,
});

export const SharingEnablePersonRequestSchema = z.object({
  type: z.literal("sharing.enable_person.request"),
  requestId: RequestIdSchema,
  personId: PersonIdSchema,
});

export const SharingEndSignInsRequestSchema = z.object({
  type: z.literal("sharing.end_sign_ins.request"),
  requestId: RequestIdSchema,
  personId: PersonIdSchema,
});

export const SharingSetPrivateRequestSchema = z.object({
  type: z.literal("sharing.set_private.request"),
  requestId: RequestIdSchema,
  place: PlaceRefSchema,
});

export const SharingClearPrivateRequestSchema = z.object({
  type: z.literal("sharing.clear_private.request"),
  requestId: RequestIdSchema,
  place: PlaceRefSchema,
});

/** Changes nothing. Send it before `sharing.place_workspace` or `sharing.move_space`. */
export const SharingPreviewMoveRequestSchema = z.object({
  type: z.literal("sharing.preview_move.request"),
  requestId: RequestIdSchema,
  moved: MovablePlaceSchema,
  toSpaceId: SpaceIdSchema.nullable(),
});

export const SharingExplainAccessRequestSchema = z.object({
  type: z.literal("sharing.explain_access.request"),
  requestId: RequestIdSchema,
  personId: PersonIdSchema,
  place: PlaceRefSchema,
});

/**
 * Every response carries `error`, null on success. The result field is null exactly
 * when `error` is set.
 */
export const SharingGetOverviewResponseSchema = z.object({
  type: z.literal("sharing.get_overview.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    overview: SharingOverviewSchema.nullable(),
    /**
     * The share gateway's public origin, such as `https://share.example.com`, so the
     * owner's interface can write an invitation link. Null when the daemon's sharing
     * configuration does not name it; absent from a daemon that predates the field.
     */
    publicOrigin: z.string().min(1).max(256).nullable().optional(),
  }),
});

export const SharingPlaceWorkspaceResponseSchema = z.object({
  type: z.literal("sharing.place_workspace.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    placement: SharingPlacementViewSchema.nullable(),
  }),
});

export const SharingCreateSpaceResponseSchema = z.object({
  type: z.literal("sharing.create_space.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    space: SharingSpaceViewSchema.nullable(),
  }),
});

export const SharingRenameSpaceResponseSchema = z.object({
  type: z.literal("sharing.rename_space.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    space: SharingSpaceViewSchema.nullable(),
  }),
});

export const SharingMoveSpaceResponseSchema = z.object({
  type: z.literal("sharing.move_space.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    space: SharingSpaceViewSchema.nullable(),
  }),
});

export const SharingArchiveSpaceResponseSchema = z.object({
  type: z.literal("sharing.archive_space.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    space: SharingSpaceViewSchema.nullable(),
  }),
});

export const SharingCreateInviteResponseSchema = z.object({
  type: z.literal("sharing.create_invite.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    invite: SharingInviteViewSchema.nullable(),
    /** The invitation link token. Sent once, here; the daemon keeps only its hash. */
    token: z.string().min(1).max(128).nullable(),
  }),
});

export const SharingRevokeInviteResponseSchema = z.object({
  type: z.literal("sharing.revoke_invite.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    invite: SharingInviteViewSchema.nullable(),
  }),
});

export const SharingAddGrantResponseSchema = z.object({
  type: z.literal("sharing.add_grant.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    grant: SharingGrantViewSchema.nullable(),
  }),
});

export const SharingSetGrantCapabilitiesResponseSchema = z.object({
  type: z.literal("sharing.set_grant_capabilities.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    grant: SharingGrantViewSchema.nullable(),
  }),
});

export const SharingRemoveGrantResponseSchema = z.object({
  type: z.literal("sharing.remove_grant.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    grantId: ShareGrantIdSchema.nullable(),
  }),
});

export const SharingRemovePersonGrantsResponseSchema = z.object({
  type: z.literal("sharing.remove_person_grants.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    /** How many grants were removed; null on error. */
    removed: z.number().int().min(0).nullable(),
  }),
});

export const SharingDisablePersonResponseSchema = z.object({
  type: z.literal("sharing.disable_person.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    person: SharingPersonViewSchema.nullable(),
  }),
});

export const SharingEnablePersonResponseSchema = z.object({
  type: z.literal("sharing.enable_person.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    person: SharingPersonViewSchema.nullable(),
  }),
});

export const SharingEndSignInsResponseSchema = z.object({
  type: z.literal("sharing.end_sign_ins.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    person: SharingPersonViewSchema.nullable(),
  }),
});

export const SharingSetPrivateResponseSchema = z.object({
  type: z.literal("sharing.set_private.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    place: PlaceRefSchema.nullable(),
  }),
});

export const SharingClearPrivateResponseSchema = z.object({
  type: z.literal("sharing.clear_private.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    place: PlaceRefSchema.nullable(),
  }),
});

/** A move that cannot happen answers with `space_cycle` or `not_found` in `error`. */
export const SharingPreviewMoveResponseSchema = z.object({
  type: z.literal("sharing.preview_move.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    /** Empty when the move changes nobody's access. */
    changes: z.array(SharingAccessChangeSchema).max(SHARING_PREVIEW_CHANGE_LIMIT).nullable(),
    /** True when the list was cut at its cap; the interface must then say so. */
    truncated: z.boolean(),
  }),
});

export const SharingExplainAccessResponseSchema = z.object({
  type: z.literal("sharing.explain_access.response"),
  payload: z.object({
    requestId: RequestIdSchema,
    error: SharingManagementErrorSchema.nullable(),
    explanation: SharingAccessExplanationSchema.nullable(),
  }),
});

/** Not yet part of `SessionInboundMessageSchema`; see the registration notes in the handoff. */
export const SharingManagementRequestSchema = z.discriminatedUnion("type", [
  SharingGetOverviewRequestSchema,
  SharingPlaceWorkspaceRequestSchema,
  SharingCreateSpaceRequestSchema,
  SharingRenameSpaceRequestSchema,
  SharingMoveSpaceRequestSchema,
  SharingArchiveSpaceRequestSchema,
  SharingCreateInviteRequestSchema,
  SharingRevokeInviteRequestSchema,
  SharingAddGrantRequestSchema,
  SharingSetGrantCapabilitiesRequestSchema,
  SharingRemoveGrantRequestSchema,
  SharingRemovePersonGrantsRequestSchema,
  SharingDisablePersonRequestSchema,
  SharingEnablePersonRequestSchema,
  SharingEndSignInsRequestSchema,
  SharingSetPrivateRequestSchema,
  SharingClearPrivateRequestSchema,
  SharingPreviewMoveRequestSchema,
  SharingExplainAccessRequestSchema,
]);
export type SharingManagementRequest = z.infer<typeof SharingManagementRequestSchema>;

/** Not yet part of `SessionOutboundMessageSchema`. */
export const SharingManagementResponseSchema = z.discriminatedUnion("type", [
  SharingGetOverviewResponseSchema,
  SharingPlaceWorkspaceResponseSchema,
  SharingCreateSpaceResponseSchema,
  SharingRenameSpaceResponseSchema,
  SharingMoveSpaceResponseSchema,
  SharingArchiveSpaceResponseSchema,
  SharingCreateInviteResponseSchema,
  SharingRevokeInviteResponseSchema,
  SharingAddGrantResponseSchema,
  SharingSetGrantCapabilitiesResponseSchema,
  SharingRemoveGrantResponseSchema,
  SharingRemovePersonGrantsResponseSchema,
  SharingDisablePersonResponseSchema,
  SharingEnablePersonResponseSchema,
  SharingEndSignInsResponseSchema,
  SharingSetPrivateResponseSchema,
  SharingClearPrivateResponseSchema,
  SharingPreviewMoveResponseSchema,
  SharingExplainAccessResponseSchema,
]);
export type SharingManagementResponse = z.infer<typeof SharingManagementResponseSchema>;
