import {
  SHARE_ACCESS_DENIED,
  SHARE_CAPABILITIES,
  SHARE_ROLE_PRESET_CAPABILITIES,
  type Person,
  type PlaceRef,
  type ShareCapability,
  type ShareGrant,
  type ShareGroup,
  type ShareInvite,
  type ShareRolePreset,
  type ShareSpace,
  type ShareSubject,
  type ShareWorkspacePlacement,
} from "@getpaseo/protocol/sharing";
import type {
  SHARING_EXPLANATION_SOURCE_LIMIT,
  SHARING_OVERVIEW_LIMITS,
  SHARING_PREVIEW_CHANGE_LIMIT,
  SharingAccessChange,
  SharingAccessExplanation,
  SharingAccessSource,
  SharingGrantView,
  SharingGroupView,
  SharingInviteView,
  SharingManagementError,
  SharingManagementErrorCode,
  SharingManagementRequest,
  SharingManagementResponse,
  SharingOverview,
  SharingPersonView,
  SharingPlacementView,
  SharingSpaceView,
} from "@getpaseo/protocol/sharing-management";
import {
  previewMove,
  SharingPolicy,
  type CapabilityQuery,
  type PlaceQuery,
  type ShareMove,
  type SharingPolicyInput,
  type SharingSnapshot,
} from "./policy.js";
import {
  SharingStoreError,
  type GrantCapabilities,
  type IssuingAuthority,
  type SharingStore,
  type SharingStoreErrorCode,
} from "./sharing-store.js";

/**
 * The owner's sharing management: what the interface shows about who has access,
 * and every change the owner can make to it. Each request maps to one store
 * transaction, or to one read of the store and a policy evaluation.
 *
 * Nothing here trusts the caller: every request is refused unless the session's
 * principal is exactly the owner, before the store is read.
 */

const OWNER_PRINCIPAL_ID = "owner";

/**
 * Everything the owner can hand out in the read-only release: seeing a place and
 * reading its threads, files and things. Invitations, new grants and changed grants
 * all pass through this one list, so nobody can be given a capability that sends,
 * writes, runs, configures, shares or moves. To open the next release up, extend
 * this list and nothing else; the policy engine already strips execution wherever
 * it is not isolated.
 */
export const OWNER_GRANTABLE_CAPABILITIES: readonly ShareCapability[] = [
  "place.read",
  "thread.read",
  "files.read",
  "thing.read",
];

// Typed against the wire schema's own caps, so the two cannot drift apart. They are
// repeated here only until server tests can load a new protocol module without a build.
const OVERVIEW_LIMITS: typeof SHARING_OVERVIEW_LIMITS = {
  people: 500,
  groups: 200,
  groupMembers: 500,
  spaces: 500,
  placements: 2000,
  grants: 5000,
  invites: 500,
  privateMarks: 2000,
};
const PREVIEW_CHANGE_LIMIT: typeof SHARING_PREVIEW_CHANGE_LIMIT = 2000;
const EXPLANATION_SOURCE_LIMIT: typeof SHARING_EXPLANATION_SOURCE_LIMIT = 500;
const ERROR_MESSAGE_LIMIT = 500;

export interface OwnerOperationsContext {
  store: SharingStore;
  /**
   * The policy engine's input for a snapshot: how threads and things resolve to
   * places, which sandbox targets are ready, and the time. Called synchronously,
   * also from inside a store transaction, so it must not await the store.
   */
  policyInput: (snapshot: SharingSnapshot) => SharingPolicyInput;
  /**
   * The session's principal exactly as transport admission set it. Only the string
   * "owner" manages sharing. A session with no principal is refused: a plugin
   * session runs code the owner did not write, and deciding who may reach the
   * owner's workspaces is not something to inherit by default.
   */
  principalId: string | null | undefined;
  /**
   * The share gateway's public origin from the daemon's sharing configuration, or null.
   * Reported with the overview so the owner's interface can write invitation links.
   */
  publicOrigin?: string | null;
}

/** A refusal decided here and not by the store, with its stable wire code. */
class OwnerOperationError extends Error {
  constructor(
    readonly code: SharingManagementErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OwnerOperationError";
  }
}

/** The one answer for anyone who is not the owner, whatever they asked for. */
const ACCESS_DENIED: SharingManagementError = {
  code: SHARE_ACCESS_DENIED,
  message: SHARE_ACCESS_DENIED,
};

/**
 * The owner is the only caller, so the store's `not_authorized` can only mean the
 * policy engine refused to issue at the place, which for the owner happens exactly
 * when the place does not resolve. The sign-in and redemption codes cannot arise
 * from these operations and fall back to `invalid_input`.
 */
const STORE_ERROR_CODES: Readonly<Record<SharingStoreErrorCode, SharingManagementErrorCode>> = {
  store_unreadable: "store_unavailable",
  invalid_input: "invalid_input",
  not_found: "not_found",
  not_authorized: "place_unreachable",
  unverified_email: "invalid_input",
  person_disabled: "person_disabled",
  space_cycle: "space_cycle",
  space_archived: "space_archived",
  invite_refused: "invalid_input",
  limit_reached: "limit_reached",
  concurrent_write: "try_again",
};

const PLACE_UNREACHABLE_MESSAGE =
  "That place cannot be shared yet. Place its workspace first, and check that no space above it is archived.";

type ResponseType = SharingManagementResponse["type"];
type PayloadOf<Type extends ResponseType> = Extract<
  SharingManagementResponse,
  { type: Type }
>["payload"];
/** The fields of a response beyond `requestId` and `error`. */
type ResultOf<Type extends ResponseType> = Omit<PayloadOf<Type>, "requestId" | "error">;

interface Settled {
  requestId: string;
  error: SharingManagementError | null;
}

/**
 * Runs one operation for the owner and shapes its outcome. `whenRefused` is the
 * result with every field empty; it goes out with the error, so a refusal never
 * carries data.
 */
async function settle<Result extends object>(
  context: OwnerOperationsContext,
  requestId: string,
  whenRefused: Result,
  run: () => Promise<Result>,
): Promise<Settled & Result> {
  if (context.principalId !== OWNER_PRINCIPAL_ID) {
    return { requestId, error: ACCESS_DENIED, ...whenRefused };
  }
  try {
    return { requestId, error: null, ...(await run()) };
  } catch (error) {
    return { requestId, error: wireError(error), ...whenRefused };
  }
}

/** Refusals become wire errors. Anything else is a defect and keeps propagating. */
function wireError(error: unknown): SharingManagementError {
  if (error instanceof OwnerOperationError) {
    return { code: error.code, message: error.message.slice(0, ERROR_MESSAGE_LIMIT) };
  }
  if (error instanceof SharingStoreError) {
    const code = STORE_ERROR_CODES[error.code];
    const message = code === "place_unreachable" ? PLACE_UNREACHABLE_MESSAGE : error.message;
    return { code, message: message.slice(0, ERROR_MESSAGE_LIMIT) };
  }
  throw error;
}

/**
 * Answers one sharing management request. The caller validated the message against
 * `SharingManagementRequestSchema`; this decides whether the principal may ask, runs
 * the operation and returns the matching response.
 */
export async function handleSharingManagementRequest(
  context: OwnerOperationsContext,
  request: SharingManagementRequest,
): Promise<SharingManagementResponse> {
  const { store } = context;
  const { requestId } = request;
  switch (request.type) {
    case "sharing.get_overview.request":
      return {
        type: "sharing.get_overview.response",
        payload: await settle<ResultOf<"sharing.get_overview.response">>(
          context,
          requestId,
          { overview: null },
          async () => ({
            overview: await readOverview(context),
            publicOrigin: context.publicOrigin ?? null,
          }),
        ),
      };
    case "sharing.place_workspace.request":
      return {
        type: "sharing.place_workspace.response",
        payload: await settle<ResultOf<"sharing.place_workspace.response">>(
          context,
          requestId,
          { placement: null },
          async () => ({
            placement: placementView(
              await store.setWorkspaceSpace(
                request.workspaceId,
                request.spaceId,
                OWNER_PRINCIPAL_ID,
              ),
            ),
          }),
        ),
      };
    case "sharing.create_space.request":
      return {
        type: "sharing.create_space.response",
        payload: await settle<ResultOf<"sharing.create_space.response">>(
          context,
          requestId,
          { space: null },
          async () => ({
            space: spaceView(
              await store.createSpace(
                { name: request.name, parentSpaceId: request.parentSpaceId },
                OWNER_PRINCIPAL_ID,
              ),
            ),
          }),
        ),
      };
    case "sharing.rename_space.request":
      return {
        type: "sharing.rename_space.response",
        payload: await settle<ResultOf<"sharing.rename_space.response">>(
          context,
          requestId,
          { space: null },
          async () => ({
            space: spaceView(
              await store.renameSpace(request.spaceId, request.name, OWNER_PRINCIPAL_ID),
            ),
          }),
        ),
      };
    case "sharing.move_space.request":
      return {
        type: "sharing.move_space.response",
        payload: await settle<ResultOf<"sharing.move_space.response">>(
          context,
          requestId,
          { space: null },
          async () => ({
            space: spaceView(
              await store.moveSpace(request.spaceId, request.parentSpaceId, OWNER_PRINCIPAL_ID),
            ),
          }),
        ),
      };
    case "sharing.archive_space.request":
      return {
        type: "sharing.archive_space.response",
        payload: await settle<ResultOf<"sharing.archive_space.response">>(
          context,
          requestId,
          { space: null },
          async () => ({
            space: spaceView(await store.archiveSpace(request.spaceId, OWNER_PRINCIPAL_ID)),
          }),
        ),
      };
    case "sharing.create_invite.request":
      return {
        type: "sharing.create_invite.response",
        payload: await settle<ResultOf<"sharing.create_invite.response">>(
          context,
          requestId,
          { invite: null, token: null },
          async () => {
            const issued = await store.createInvite(
              {
                ...grantableCapabilities(request),
                place: request.place,
                groupId: null,
                emailAllowlist: request.emailAllowlist,
                expiresAt: request.expiresAt,
                maxUses: request.maxUses,
              },
              ownerAuthority(context),
            );
            return { invite: inviteView(issued.invite), token: issued.token };
          },
        ),
      };
    case "sharing.revoke_invite.request":
      return {
        type: "sharing.revoke_invite.response",
        payload: await settle<ResultOf<"sharing.revoke_invite.response">>(
          context,
          requestId,
          { invite: null },
          async () => ({
            invite: inviteView(await store.revokeInvite(request.inviteId, OWNER_PRINCIPAL_ID)),
          }),
        ),
      };
    case "sharing.add_grant.request":
      return {
        type: "sharing.add_grant.response",
        payload: await settle<ResultOf<"sharing.add_grant.response">>(
          context,
          requestId,
          { grant: null },
          async () => {
            const grant = await store.addGrant(
              {
                ...grantableCapabilities(request),
                subject: request.subject,
                place: request.place,
                expiresAt: request.expiresAt,
              },
              ownerAuthority(context),
            );
            return { grant: grantView(grant) };
          },
        ),
      };
    case "sharing.set_grant_capabilities.request":
      return {
        type: "sharing.set_grant_capabilities.response",
        payload: await settle<ResultOf<"sharing.set_grant_capabilities.response">>(
          context,
          requestId,
          { grant: null },
          async () => {
            const grant = await store.setGrantCapabilities(
              request.grantId,
              grantableCapabilities(request),
              ownerAuthority(context),
            );
            return { grant: grantView(grant) };
          },
        ),
      };
    case "sharing.remove_grant.request":
      return {
        type: "sharing.remove_grant.response",
        payload: await settle<ResultOf<"sharing.remove_grant.response">>(
          context,
          requestId,
          { grantId: null },
          async () => {
            await store.removeGrant(request.grantId, OWNER_PRINCIPAL_ID);
            return { grantId: request.grantId };
          },
        ),
      };
    case "sharing.remove_person_grants.request":
      return {
        type: "sharing.remove_person_grants.response",
        payload: await settle<ResultOf<"sharing.remove_person_grants.response">>(
          context,
          requestId,
          { removed: null },
          async () => ({
            removed: await store.removeGrantsOfSubject(
              { kind: "person", id: request.personId },
              OWNER_PRINCIPAL_ID,
            ),
          }),
        ),
      };
    case "sharing.disable_person.request":
      return {
        type: "sharing.disable_person.response",
        payload: await settle<ResultOf<"sharing.disable_person.response">>(
          context,
          requestId,
          { person: null },
          async () => ({
            person: personView(await store.disablePerson(request.personId, OWNER_PRINCIPAL_ID)),
          }),
        ),
      };
    case "sharing.enable_person.request":
      return {
        type: "sharing.enable_person.response",
        payload: await settle<ResultOf<"sharing.enable_person.response">>(
          context,
          requestId,
          { person: null },
          async () => ({
            person: personView(await store.enablePerson(request.personId, OWNER_PRINCIPAL_ID)),
          }),
        ),
      };
    case "sharing.end_sign_ins.request":
      return {
        type: "sharing.end_sign_ins.response",
        payload: await settle<ResultOf<"sharing.end_sign_ins.response">>(
          context,
          requestId,
          { person: null },
          async () => ({
            person: personView(await store.endSignIns(request.personId, OWNER_PRINCIPAL_ID)),
          }),
        ),
      };
    case "sharing.set_private.request":
      return {
        type: "sharing.set_private.response",
        payload: await settle<ResultOf<"sharing.set_private.response">>(
          context,
          requestId,
          { place: null },
          async () => {
            await store.setPrivate(request.place, OWNER_PRINCIPAL_ID);
            return { place: request.place };
          },
        ),
      };
    case "sharing.clear_private.request":
      return {
        type: "sharing.clear_private.response",
        payload: await settle<ResultOf<"sharing.clear_private.response">>(
          context,
          requestId,
          { place: null },
          async () => {
            await store.clearPrivate(request.place, OWNER_PRINCIPAL_ID);
            return { place: request.place };
          },
        ),
      };
    case "sharing.preview_move.request":
      return {
        type: "sharing.preview_move.response",
        payload: await settle<ResultOf<"sharing.preview_move.response">>(
          context,
          requestId,
          { changes: null, truncated: false },
          () => readMovePreview(context, { moved: request.moved, toSpaceId: request.toSpaceId }),
        ),
      };
    case "sharing.explain_access.request":
      return {
        type: "sharing.explain_access.response",
        payload: await settle<ResultOf<"sharing.explain_access.response">>(
          context,
          requestId,
          { explanation: null },
          async () => ({
            explanation: await explainAccess(context, {
              personId: request.personId,
              place: request.place,
            }),
          }),
        ),
      };
  }
}

interface RequestedCapabilities {
  preset: ShareRolePreset | null;
  capabilities: readonly ShareCapability[] | null;
}

/**
 * The capability list to store for a request, refused unless every capability is in
 * `OWNER_GRANTABLE_CAPABILITIES`. An explicit list wins over the preset's. The
 * preset survives as a label only when it names exactly the stored list, so a label
 * never promises more or less than the grant gives.
 */
function grantableCapabilities({ preset, capabilities }: RequestedCapabilities): GrantCapabilities {
  const presetList = preset === null ? null : SHARE_ROLE_PRESET_CAPABILITIES[preset];
  const requested = capabilities ?? presetList;
  if (requested === null) {
    throw new OwnerOperationError("invalid_input", "Give a preset or a list of capabilities");
  }
  const refused = requested.filter(
    (capability) => !OWNER_GRANTABLE_CAPABILITIES.includes(capability),
  );
  if (refused.length > 0) {
    throw new OwnerOperationError(
      "capability_not_allowed",
      `This release shares reading only, so it cannot grant ${refused.join(", ")}`,
    );
  }
  const stored = SHARE_CAPABILITIES.filter((capability) => requested.includes(capability));
  const isPresetList =
    presetList !== null &&
    presetList.length === stored.length &&
    presetList.every((capability) => stored.includes(capability));
  return { capabilities: stored, preset: isPresetList ? preset : null };
}

/** Issues as the owner. The policy engine still requires the place to resolve. */
function ownerAuthority(context: OwnerOperationsContext): IssuingAuthority {
  return {
    principalId: OWNER_PRINCIPAL_ID,
    canIssue: ({ snapshot, place, capabilities }) =>
      new SharingPolicy(context.policyInput(snapshot)).canIssueGrant({
        issuerPrincipalId: OWNER_PRINCIPAL_ID,
        place,
        capabilities,
      }),
  };
}

async function readSnapshot(context: OwnerOperationsContext): Promise<SharingSnapshot> {
  const { readable, snapshot } = await context.store.snapshot();
  if (!readable) {
    throw new OwnerOperationError(
      "store_unavailable",
      "The sharing store cannot be read, so nothing is shared until it is repaired",
    );
  }
  return snapshot;
}

async function readOverview(context: OwnerOperationsContext): Promise<SharingOverview> {
  const snapshot = await readSnapshot(context);
  const nowMs = context.policyInput(snapshot).now.getTime();
  const invites = await context.store.listInvites();
  const pendingInvites = invites.filter(
    (invite) =>
      invite.revokedAt === null &&
      invite.uses < invite.maxUses &&
      Date.parse(invite.expiresAt) > nowMs,
  );
  const isCut =
    snapshot.persons.length > OVERVIEW_LIMITS.people ||
    snapshot.groups.length > OVERVIEW_LIMITS.groups ||
    snapshot.groups.some((group) => group.memberPersonIds.length > OVERVIEW_LIMITS.groupMembers) ||
    snapshot.spaces.length > OVERVIEW_LIMITS.spaces ||
    snapshot.placements.length > OVERVIEW_LIMITS.placements ||
    snapshot.grants.length > OVERVIEW_LIMITS.grants ||
    pendingInvites.length > OVERVIEW_LIMITS.invites ||
    snapshot.privateMarks.length > OVERVIEW_LIMITS.privateMarks;
  return {
    people: snapshot.persons.slice(0, OVERVIEW_LIMITS.people).map(personView),
    groups: snapshot.groups.slice(0, OVERVIEW_LIMITS.groups).map(groupView),
    spaces: snapshot.spaces.slice(0, OVERVIEW_LIMITS.spaces).map(spaceView),
    placements: snapshot.placements.slice(0, OVERVIEW_LIMITS.placements).map(placementView),
    grants: snapshot.grants.slice(0, OVERVIEW_LIMITS.grants).map(grantView),
    pendingInvites: pendingInvites.slice(0, OVERVIEW_LIMITS.invites).map(inviteView),
    privateMarks: snapshot.privateMarks
      .slice(0, OVERVIEW_LIMITS.privateMarks)
      .map((mark) => ({ place: mark.place, markedAt: mark.markedAt })),
    truncated: isCut,
  };
}

async function readMovePreview(
  context: OwnerOperationsContext,
  move: ShareMove,
): Promise<ResultOf<"sharing.preview_move.response">> {
  const snapshot = await readSnapshot(context);
  const preview = previewMove({ ...context.policyInput(snapshot), move });
  if (preview.status === "refused" && preview.reason === "cycle") {
    throw new OwnerOperationError("space_cycle", "A space cannot move into itself");
  }
  if (preview.status === "refused") {
    throw new OwnerOperationError("not_found", "That place or its destination does not exist");
  }
  // One row per person and place: who vouches is a third list on the same row, so
  // the interface never shows a row with nothing in it.
  const rows = new Map<string, SharingAccessChange>();
  for (const { personId, place, gained, lost } of preview.changes) {
    rows.set(rowKey({ personId, place }), { personId, place, gained, lost });
  }
  for (const { personId, place, capabilities } of preview.vouchingChanges) {
    const key = rowKey({ personId, place });
    const row = rows.get(key) ?? { personId, place, gained: [], lost: [] };
    rows.set(key, { ...row, revouched: capabilities });
  }
  const changes = [...rows.values()];
  return {
    changes: changes.slice(0, PREVIEW_CHANGE_LIMIT),
    truncated: changes.length > PREVIEW_CHANGE_LIMIT,
  };
}

/** Why a person can, or cannot, reach a place: what they hold and the grants behind it. */
async function explainAccess(
  context: OwnerOperationsContext,
  query: PlaceQuery,
): Promise<SharingAccessExplanation> {
  const snapshot = await readSnapshot(context);
  if (!snapshot.persons.some((person) => person.id === query.personId)) {
    throw new OwnerOperationError("not_found", "Unknown person");
  }
  const input = context.policyInput(snapshot);
  const policy = new SharingPolicy(input);
  const latent = policy.latentCapabilities(query);
  const sources = new Map<string, SharingAccessSource>();
  for (const capability of latent) {
    const grants = backingGrants(
      { policy, snapshot, nowMs: input.now.getTime() },
      {
        ...query,
        capability,
      },
    );
    for (const grant of grants) {
      const source = sources.get(grant.id) ?? { grant: grantView(grant), backs: [] };
      sources.set(grant.id, { ...source, backs: [...source.backs, capability] });
    }
  }
  return {
    personId: query.personId,
    place: query.place,
    reachable: policy.ancestry(query.place) !== null,
    effective: policy.effectiveCapabilities(query),
    latent,
    sources: [...sources.values()].slice(0, EXPLANATION_SOURCE_LIMIT),
  };
}

interface Evaluation {
  policy: SharingPolicy;
  snapshot: SharingSnapshot;
  nowMs: number;
}

/**
 * The grants that give the person one capability at the place. The policy engine
 * says who vouches and where; this finds the stored grants those vouchers are, by
 * issuer, place, capability, subject and expiry.
 */
function backingGrants(
  { policy, snapshot, nowMs }: Evaluation,
  query: CapabilityQuery,
): ShareGrant[] {
  const vouchers = new Set(
    policy.vouchers(query).map((voucher) => voucherKey(voucher.issuerPrincipalId, voucher.place)),
  );
  const groupIds = new Set(
    snapshot.groups
      .filter((group) => group.memberPersonIds.includes(query.personId))
      .map((group) => group.id),
  );
  return snapshot.grants.filter((grant) => {
    const isLive = grant.expiresAt === null || Date.parse(grant.expiresAt) > nowMs;
    const isVouched = vouchers.has(voucherKey(grant.issuerPrincipalId, grant.place));
    return (
      isLive &&
      isVouched &&
      grant.capabilities.includes(query.capability) &&
      covers(grant.subject, query.personId, groupIds)
    );
  });
}

function covers(subject: ShareSubject, personId: string, groupIds: ReadonlySet<string>): boolean {
  return subject.kind === "person" ? subject.id === personId : groupIds.has(subject.id);
}

function placeKey(place: PlaceRef): string {
  return place.kind === "root" ? "root" : `${place.kind}:${place.id}`;
}

function voucherKey(issuerPrincipalId: string, place: PlaceRef): string {
  return `${issuerPrincipalId}\n${placeKey(place)}`;
}

function rowKey({ personId, place }: PlaceQuery): string {
  return `${personId}\n${placeKey(place)}`;
}

// Every view names its fields one by one. Spreading a stored record would send
// whatever the store adds to it later, such as a person's sign-in issuer and subject.

function personView(person: Person): SharingPersonView {
  const firstIdentity = person.identities.at(0);
  return {
    id: person.id,
    displayName: person.displayName,
    email: firstIdentity ? firstIdentity.email : null,
    avatarUrl: person.avatarUrl,
    disabledAt: person.disabledAt,
    signInsEndedAt: person.signInsEndedAt,
    // The store does not record sign-in times yet.
    lastSignInAt: null,
  };
}

function groupView(group: ShareGroup): SharingGroupView {
  return {
    id: group.id,
    name: group.name,
    memberPersonIds: group.memberPersonIds.slice(0, OVERVIEW_LIMITS.groupMembers),
  };
}

function spaceView(space: ShareSpace): SharingSpaceView {
  return {
    id: space.id,
    name: space.name,
    parentSpaceId: space.parentSpaceId,
    archivedAt: space.archivedAt,
  };
}

function placementView(placement: ShareWorkspacePlacement): SharingPlacementView {
  return {
    workspaceId: placement.workspaceId,
    spaceId: placement.spaceId,
    executionMode: placement.execution.mode,
  };
}

function grantView(grant: ShareGrant): SharingGrantView {
  return {
    id: grant.id,
    subject: grant.subject,
    place: grant.place,
    capabilities: [...grant.capabilities],
    preset: grant.preset,
    issuerPrincipalId: grant.issuerPrincipalId,
    createdAt: grant.createdAt,
    expiresAt: grant.expiresAt,
  };
}

function inviteView(invite: ShareInvite): SharingInviteView {
  return {
    id: invite.id,
    place: invite.place,
    capabilities: [...invite.capabilities],
    preset: invite.preset,
    emailAllowlist: invite.emailAllowlist,
    createdAt: invite.createdAt,
    expiresAt: invite.expiresAt,
    maxUses: invite.maxUses,
    uses: invite.uses,
    revokedAt: invite.revokedAt,
  };
}
