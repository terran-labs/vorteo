import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFile, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  PersonIdSchema,
  PersonSchema,
  PlaceRefSchema,
  SHARE_CAPABILITIES,
  ShareCapabilitySchema,
  ShareGrantSchema,
  ShareGroupSchema,
  ShareInviteSchema,
  SharePrivateMarkSchema,
  ShareSpaceSchema,
  ShareSubjectSchema,
  ShareWorkspacePlacementSchema,
  personSessionPrincipalId,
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
import type { SharingSnapshot } from "./policy.js";
import {
  ensurePrivateDirectory,
  ensurePrivateFileAsync,
  PRIVATE_FILE_MODE,
  writePrivateFileAtomic,
} from "../private-files.js";

const DIRECTORY_NAME = "sharing";
const FILE_NAME = "sharing.json";
const AUDIT_FILE_NAME = "audit.jsonl";
const TOKEN_PREFIX = "pvsi";
const INVITE_ID_PATTERN = /^[0-9a-f]{16}$/;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const OWNER_PRINCIPAL_ID = "owner";
const NAME_LIMIT = 120;
const AVATAR_URL_LIMIT = 2048;
// A real token is 65 characters; anything far longer is refused before it is split.
const TOKEN_LENGTH_LIMIT = 128;
const INVITE_LIFETIME_LIMIT_MS = 90 * 24 * 60 * 60 * 1000;
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;
// Control and format characters: NUL, bidirectional overrides, zero-width marks.
// Line and paragraph separators are included: they break a name across lines.
const INVISIBLE_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const HIGH_SURROGATE_AT_END = /[\uD800-\uDBFF]$/;
// Fixed ceilings on growth. A sharer can otherwise add grants without bound.
const GRANTS_PER_PLACE_LIMIT = 200;
const GRANTS_PER_SHARER_LIMIT = 100;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

const StoredInviteSchema = ShareInviteSchema.extend({
  // SHA-256 of the secret. Secrets are 256 random bits, so a slow hash adds nothing.
  secretHash: z.string().regex(/^[0-9a-f]{64}$/),
  // Lets a second redemption by the same person change nothing and count no use.
  redeemedPersonIds: z.array(PersonIdSchema),
});

const StoreFileSchema = z.object({
  version: z.literal(1),
  persons: z.array(PersonSchema),
  groups: z.array(ShareGroupSchema),
  spaces: z.array(ShareSpaceSchema),
  placements: z.array(ShareWorkspacePlacementSchema),
  privateMarks: z.array(SharePrivateMarkSchema),
  grants: z.array(ShareGrantSchema),
  invites: z.array(StoredInviteSchema),
});

const SignInIdentitySchema = z.object({
  provider: z.string().min(1),
  issuer: z.string().min(1),
  subject: z.string().min(1),
  email: z.string().min(3).max(320),
  emailVerified: z.boolean(),
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
});

type StoredInvite = z.infer<typeof StoredInviteSchema>;
type SharingState = z.infer<typeof StoreFileSchema>;

/**
 * One sign-in as the daemon verified it. `emailVerified` false is always refused.
 * The store canonicalizes the issuer and cleans the display name and avatar itself.
 */
export type SignInIdentity = z.infer<typeof SignInIdentitySchema>;

export type SharingStoreErrorCode =
  | "store_unreadable"
  | "invalid_input"
  | "not_found"
  | "not_authorized"
  | "unverified_email"
  | "person_disabled"
  | "space_cycle"
  | "space_archived"
  | "invite_refused"
  /** A fixed ceiling on grants at one place, or issued by one sharer, is reached. */
  | "limit_reached"
  /** The store file changed under a write in progress; nothing was written. */
  | "concurrent_write";

export class SharingStoreError extends Error {
  constructor(
    readonly code: SharingStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SharingStoreError";
  }
}

/**
 * The policy engine's input. It is deeply frozen and shared: the store hands every
 * caller the same object until the state changes, so object identity tells a caller
 * whether anything changed. Copy it before changing it.
 */
export interface SharingSnapshotRead {
  /**
   * False when the store file exists but cannot be trusted. The snapshot is then
   * empty, so evaluating it denies everything.
   */
  readonly readable: boolean;
  readonly snapshot: SharingSnapshot;
}

/**
 * Called synchronously at the moment the store replaces its state in memory: after a
 * committed write, and after a read that found the file changed, the first read
 * included. It runs inside the store's transaction, so it must not await the store.
 */
export type SharingChangeListener = (current: SharingSnapshotRead) => void;

interface ChangeSubscription {
  listener: SharingChangeListener;
  onError: ((error: unknown) => void) | null;
}

export interface IssueRequest {
  place: PlaceRef;
  capabilities: readonly ShareCapability[];
  /** Group an invitation would add its redeemer to; null for a plain grant. */
  joinsGroupId: string | null;
  /** State the grant or invitation would be added to, read inside the same transaction. */
  snapshot: SharingSnapshot;
}

/** Who is issuing, and the policy engine's verdict on whether they may. */
export interface IssuingAuthority {
  principalId: string;
  canIssue(request: IssueRequest): boolean;
}

export interface PersonKey {
  issuer: string;
  subject: string;
}

export interface NewGroup {
  name: string;
  memberPersonIds: readonly string[];
}

export interface NewSpace {
  name: string;
  parentSpaceId: string | null;
}

/**
 * `trusted_host` names the people trusted with the Host account. The store records
 * the accepting principal and the time itself; a caller cannot supply them.
 */
export type ExecutionChoice =
  | { mode: "unset" }
  | { mode: "sandboxed"; targetId: string }
  | { mode: "trusted_host"; personIds: readonly string[] };

export interface GrantCapabilities {
  capabilities: readonly ShareCapability[];
  preset: ShareRolePreset | null;
}

export interface NewGrant extends GrantCapabilities {
  subject: ShareSubject;
  place: PlaceRef;
  expiresAt: string | null;
}

export interface NewInvite extends GrantCapabilities {
  place: PlaceRef;
  groupId: string | null;
  emailAllowlist: readonly string[] | null;
  expiresAt: string;
  maxUses: number;
}

export interface IssuedInvite {
  invite: ShareInvite;
  /** `pvsi.<id>.<secret>`. Shown once; only its hash is stored. */
  token: string;
}

export interface InviteRedemption {
  person: Person;
  invite: ShareInvite;
  /** Null when this person had already redeemed the invitation. */
  grant: ShareGrant | null;
}

export type SharingAuditAction =
  | "person.create"
  | "person.update"
  | "person.disable"
  | "person.enable"
  | "person.end_sign_ins"
  | "group.create"
  | "group.rename"
  | "group.set_members"
  | "group.delete"
  | "space.create"
  | "space.rename"
  | "space.move"
  | "space.archive"
  | "workspace.set_space"
  | "workspace.set_execution"
  | "private.set"
  | "private.clear"
  | "grant.add"
  | "grant.replace"
  | "grant.set_capabilities"
  | "grant.remove"
  | "grant.remove_subject"
  | "invite.create"
  | "invite.revoke"
  | "invite.redeem";

/** One line of `audit.jsonl`. `ids` names records only: no secrets, tokens or emails. */
export interface SharingAuditEntry {
  at: string;
  actorPrincipalId: string;
  action: SharingAuditAction;
  ids: Record<string, string>;
}

type AuditRecord = Omit<SharingAuditEntry, "at">;

interface Written<T> {
  result: T;
  /** Null means the operation changed nothing, so nothing is written. */
  audit: AuditRecord | null;
}

interface PersonUpsert {
  person: Person;
  change: "created" | "updated" | "none";
}

/** Identity of the store file as last read or written; null when the file is missing. */
interface FileStamp {
  mtimeMs: number;
  size: number;
  ino: number;
}

interface LoadedFile {
  stamp: FileStamp | null;
  /** Null when the file exists but cannot be read or trusted. Deeply frozen. */
  state: SharingState | null;
  /** What `snapshot()` hands out for this state: built once, never copied. */
  view: SharingSnapshotRead;
}

/**
 * Daemon-owned sharing state: people, groups, spaces, workspace placements, private
 * marks, grants and invitations (docs/sharing.md). Every public method is one
 * transaction: it runs alone, and either persists completely or changes nothing.
 *
 * The store records who acted but decides no policy. Callers authorize each change;
 * issuing a grant or invitation additionally runs the caller's `canIssue` check
 * against the state inside the transaction.
 */
export class SharingStore {
  private readonly directory: string;
  private readonly filePath: string;
  private readonly auditPath: string;
  // What this instance last read or wrote. An unreadable file loads as a null state:
  // reads then admit nobody and writes throw, so the file and its grant and
  // revocation history stay intact.
  private loaded: LoadedFile | null = null;
  // Loads and writes run one at a time so concurrent changes never drop each other.
  private queue: Promise<unknown> = Promise.resolve();
  private readonly subscriptions = new Set<ChangeSubscription>();

  constructor(directory: string) {
    this.directory = join(directory, DIRECTORY_NAME);
    this.filePath = join(this.directory, FILE_NAME);
    this.auditPath = join(this.directory, AUDIT_FILE_NAME);
  }

  /**
   * The current state for the policy engine. While nothing changed this costs one
   * `stat` and resolves to the very same frozen object as the call before, so a
   * caller can compare by identity and skip rebuilding what it derived.
   */
  snapshot(): Promise<SharingSnapshotRead> {
    return this.enqueue(async () => (await this.load()).view);
  }

  /**
   * Subscribes to state changes and returns the function that unsubscribes.
   *
   * A listener that throws never breaks the write or read that called it: by then the
   * change is committed, so the error is handed to `onError` when one was given and
   * otherwise dropped, and the remaining listeners still run.
   */
  onChange(listener: SharingChangeListener, onError?: (error: unknown) => void): () => void {
    const subscription: ChangeSubscription = { listener, onError: onError ?? null };
    this.subscriptions.add(subscription);
    return () => {
      this.subscriptions.delete(subscription);
    };
  }

  /** Looks a person up by sign-in identity. An email never identifies a person. */
  findPerson(key: PersonKey): Promise<Person | null> {
    return this.read(null, (state) => {
      const issuer = canonicalIssuer(key.issuer);
      const person = findByIdentity(state.persons, { issuer, subject: key.subject });
      return person ? structuredClone(person) : null;
    });
  }

  /**
   * Refreshes a known person's display name, avatar and email on sign-in. Resolves to
   * null for an identity no invitation admitted, and writes nothing for it: only
   * `redeemInvite` creates a person, so strangers cannot grow the store. Refuses an
   * unverified email and a disabled person.
   */
  recordSignIn(signIn: SignInIdentity): Promise<Person | null> {
    return this.write<Person | null>((draft) => {
      const identity = parseSignIn(signIn);
      if (!identity.emailVerified)
        throw new SharingStoreError("unverified_email", "This sign-in has no verified email");
      const existing = findByIdentity(draft.persons, identity);
      if (!existing) return { result: null, audit: null };
      if (existing.disabledAt)
        throw new SharingStoreError("person_disabled", "This person is disabled");
      return personWritten(refreshPerson(existing, identity));
    });
  }

  disablePerson(personId: string, actorPrincipalId: string): Promise<Person> {
    return this.write((draft, now) => {
      requireOwner(actorPrincipalId);
      const person = requirePerson(draft, personId);
      if (person.disabledAt) return { result: person, audit: null };
      person.disabledAt = now;
      return {
        result: person,
        audit: { actorPrincipalId, action: "person.disable", ids: { personId } },
      };
    });
  }

  enablePerson(personId: string, actorPrincipalId: string): Promise<Person> {
    return this.write((draft) => {
      requireOwner(actorPrincipalId);
      const person = requirePerson(draft, personId);
      if (!person.disabledAt) return { result: person, audit: null };
      person.disabledAt = null;
      return {
        result: person,
        audit: { actorPrincipalId, action: "person.enable", ids: { personId } },
      };
    });
  }

  /** Sessions signed in before now are refused from here on. */
  endSignIns(personId: string, actorPrincipalId: string): Promise<Person> {
    return this.write((draft, now) => {
      requireOwner(actorPrincipalId);
      const person = requirePerson(draft, personId);
      person.signInsEndedAt = now;
      return {
        result: person,
        audit: { actorPrincipalId, action: "person.end_sign_ins", ids: { personId } },
      };
    });
  }

  createGroup(input: NewGroup, actorPrincipalId: string): Promise<ShareGroup> {
    return this.write((draft, now) => {
      requireOwner(actorPrincipalId);
      const group: ShareGroup = {
        id: newId("grp_"),
        name: normalizeName(input.name),
        memberPersonIds: knownPersonIds(draft, input.memberPersonIds),
        createdAt: now,
        updatedAt: now,
      };
      draft.groups.push(group);
      return {
        result: group,
        audit: { actorPrincipalId, action: "group.create", ids: { groupId: group.id } },
      };
    });
  }

  renameGroup(groupId: string, name: string, actorPrincipalId: string): Promise<ShareGroup> {
    return this.write((draft, now) => {
      requireOwner(actorPrincipalId);
      const group = requireGroup(draft, groupId);
      group.name = normalizeName(name);
      group.updatedAt = now;
      return {
        result: group,
        audit: { actorPrincipalId, action: "group.rename", ids: { groupId } },
      };
    });
  }

  setGroupMembers(
    groupId: string,
    memberPersonIds: readonly string[],
    actorPrincipalId: string,
  ): Promise<ShareGroup> {
    return this.write((draft, now) => {
      requireOwner(actorPrincipalId);
      const group = requireGroup(draft, groupId);
      group.memberPersonIds = knownPersonIds(draft, memberPersonIds);
      group.updatedAt = now;
      return {
        result: group,
        audit: { actorPrincipalId, action: "group.set_members", ids: { groupId } },
      };
    });
  }

  /** Deletes the group, every grant made to it, and its link from pending invitations. */
  deleteGroup(groupId: string, actorPrincipalId: string): Promise<void> {
    return this.write((draft) => {
      requireOwner(actorPrincipalId);
      requireGroup(draft, groupId);
      draft.groups = draft.groups.filter((group) => group.id !== groupId);
      draft.grants = draft.grants.filter((grant) => !isSubject(grant, "group", groupId));
      for (const invite of draft.invites) if (invite.groupId === groupId) invite.groupId = null;
      return {
        result: undefined,
        audit: { actorPrincipalId, action: "group.delete", ids: { groupId } },
      };
    });
  }

  createSpace(input: NewSpace, actorPrincipalId: string): Promise<ShareSpace> {
    return this.write((draft, now) => {
      requireOwner(actorPrincipalId);
      if (input.parentSpaceId !== null) requireOpenSpace(draft, input.parentSpaceId);
      const space: ShareSpace = {
        id: newId("spc_"),
        name: normalizeName(input.name),
        parentSpaceId: input.parentSpaceId,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      };
      draft.spaces.push(space);
      return {
        result: space,
        audit: { actorPrincipalId, action: "space.create", ids: { spaceId: space.id } },
      };
    });
  }

  renameSpace(spaceId: string, name: string, actorPrincipalId: string): Promise<ShareSpace> {
    return this.write((draft, now) => {
      requireOwner(actorPrincipalId);
      const space = requireSpace(draft, spaceId);
      space.name = normalizeName(name);
      space.updatedAt = now;
      return {
        result: space,
        audit: { actorPrincipalId, action: "space.rename", ids: { spaceId } },
      };
    });
  }

  /** Moves a space under another space, or to the root with null. */
  moveSpace(
    spaceId: string,
    parentSpaceId: string | null,
    actorPrincipalId: string,
  ): Promise<ShareSpace> {
    return this.write((draft, now) => {
      requireOwner(actorPrincipalId);
      const space = requireSpace(draft, spaceId);
      if (parentSpaceId !== null) {
        requireOpenSpace(draft, parentSpaceId);
        if (isSpaceAtOrBelow(draft, parentSpaceId, spaceId))
          throw new SharingStoreError("space_cycle", "A space cannot move into itself");
      }
      space.parentSpaceId = parentSpaceId;
      space.updatedAt = now;
      const ids = { spaceId, parentSpaceId: parentSpaceId ?? "root" };
      return { result: space, audit: { actorPrincipalId, action: "space.move", ids } };
    });
  }

  archiveSpace(spaceId: string, actorPrincipalId: string): Promise<ShareSpace> {
    return this.write((draft, now) => {
      requireOwner(actorPrincipalId);
      const space = requireSpace(draft, spaceId);
      if (space.archivedAt) return { result: space, audit: null };
      space.archivedAt = now;
      space.updatedAt = now;
      return {
        result: space,
        audit: { actorPrincipalId, action: "space.archive", ids: { spaceId } },
      };
    });
  }

  /**
   * Places a workspace in a space, or directly under the root with null. The first
   * placement creates the workspace's record, which is what makes it reachable.
   */
  setWorkspaceSpace(
    workspaceId: string,
    spaceId: string | null,
    actorPrincipalId: string,
  ): Promise<ShareWorkspacePlacement> {
    return this.write((draft, now) => {
      requireOwner(actorPrincipalId);
      if (spaceId !== null) requireOpenSpace(draft, spaceId);
      const placement = placementOf(draft, workspaceId, now);
      placement.spaceId = spaceId;
      placement.updatedAt = now;
      const ids = { workspaceId, spaceId: spaceId ?? "root" };
      return { result: placement, audit: { actorPrincipalId, action: "workspace.set_space", ids } };
    });
  }

  /**
   * Chooses how a workspace runs code for people other than the owner. Owner only:
   * `trusted_host` lets the people it names act as the Host account.
   */
  setWorkspaceExecution(
    workspaceId: string,
    choice: ExecutionChoice,
    actorPrincipalId: string,
  ): Promise<ShareWorkspacePlacement> {
    return this.write((draft, now) => {
      requireOwner(actorPrincipalId);
      const placement = placementOf(draft, workspaceId, now);
      if (choice.mode === "trusted_host") {
        placement.execution = {
          mode: "trusted_host",
          personIds: trustablePersonIds(draft, choice.personIds),
          acceptedAt: now,
          acceptedBy: actorPrincipalId,
        };
      } else {
        placement.execution = choice;
      }
      placement.updatedAt = now;
      const ids = { workspaceId, mode: choice.mode };
      return {
        result: placement,
        audit: { actorPrincipalId, action: "workspace.set_execution", ids },
      };
    });
  }

  setPrivate(place: PlaceRef, actorPrincipalId: string): Promise<void> {
    return this.write((draft, now) => {
      requireOwner(actorPrincipalId);
      const known = requireKnownPlace(draft, place);
      const key = placeKey(known);
      if (draft.privateMarks.some((mark) => placeKey(mark.place) === key))
        return { result: undefined, audit: null };
      draft.privateMarks.push({ place: known, markedAt: now });
      return {
        result: undefined,
        audit: { actorPrincipalId, action: "private.set", ids: { place: key } },
      };
    });
  }

  clearPrivate(place: PlaceRef, actorPrincipalId: string): Promise<void> {
    return this.write((draft) => {
      requireOwner(actorPrincipalId);
      const key = placeKey(place);
      const remaining = draft.privateMarks.filter((mark) => placeKey(mark.place) !== key);
      if (remaining.length === draft.privateMarks.length) return { result: undefined, audit: null };
      draft.privateMarks = remaining;
      return {
        result: undefined,
        audit: { actorPrincipalId, action: "private.clear", ids: { place: key } },
      };
    });
  }

  /**
   * Grants a subject capabilities at a place. One issuer holds at most one grant per
   * subject and place: issuing again replaces that grant's capabilities, preset and
   * expiry, so repeating a call cannot grow the store. Replacing, not merging, keeps
   * the stored list exactly the one `canIssue` approved now; a union would carry
   * capabilities approved under an earlier check and an expiry that no longer fits.
   */
  addGrant(input: NewGrant, authority: IssuingAuthority): Promise<ShareGrant> {
    return this.write((draft, now) => {
      const subject = requireKnownSubject(draft, input.subject);
      const place = requireKnownPlace(draft, input.place);
      const capabilities = normalizeCapabilities(input.capabilities);
      requireIssuer(draft, authority, { place, capabilities, joinsGroupId: null });
      const expiresAt = input.expiresAt === null ? null : futureTimestamp(input.expiresAt, now);
      const ids = { subject: subjectKey(subject), place: placeKey(place) };
      const existing = draft.grants.find(
        (grant) =>
          grant.issuerPrincipalId === authority.principalId &&
          placeKey(grant.place) === ids.place &&
          subjectKey(grant.subject) === ids.subject,
      );
      if (existing) {
        const before = JSON.stringify(existing);
        existing.capabilities = capabilities;
        existing.preset = input.preset;
        existing.expiresAt = expiresAt;
        if (JSON.stringify(existing) === before) return { result: existing, audit: null };
        return {
          result: existing,
          audit: {
            actorPrincipalId: authority.principalId,
            action: "grant.replace",
            ids: { grantId: existing.id, ...ids },
          },
        };
      }
      requireGrantRoom(draft, place, authority.principalId);
      const grant: ShareGrant = {
        id: newId("sgr_"),
        subject,
        place,
        capabilities,
        preset: input.preset,
        issuerPrincipalId: authority.principalId,
        createdAt: now,
        expiresAt,
      };
      draft.grants.push(grant);
      return {
        result: grant,
        audit: {
          actorPrincipalId: authority.principalId,
          action: "grant.add",
          ids: { grantId: grant.id, ...ids },
        },
      };
    });
  }

  /**
   * Replaces a grant's capabilities. Only the owner or the grant's issuer may: another
   * sharer could otherwise shrink or take over a grant that is not theirs. The acting
   * principal becomes the issuer, so the new list lives and dies with the authority
   * that was checked for it.
   */
  setGrantCapabilities(
    grantId: string,
    input: GrantCapabilities,
    authority: IssuingAuthority,
  ): Promise<ShareGrant> {
    return this.write((draft) => {
      const grant = requireGrant(draft, grantId);
      const isOwner = authority.principalId === OWNER_PRINCIPAL_ID;
      if (!isOwner && authority.principalId !== grant.issuerPrincipalId)
        throw new SharingStoreError(
          "not_authorized",
          "Only the owner or the grant's issuer can change it",
        );
      const capabilities = normalizeCapabilities(input.capabilities);
      requireIssuer(draft, authority, { place: grant.place, capabilities, joinsGroupId: null });
      grant.capabilities = capabilities;
      grant.preset = input.preset;
      grant.issuerPrincipalId = authority.principalId;
      return {
        result: grant,
        audit: {
          actorPrincipalId: authority.principalId,
          action: "grant.set_capabilities",
          ids: { grantId },
        },
      };
    });
  }

  removeGrant(grantId: string, actorPrincipalId: string): Promise<void> {
    return this.write((draft) => {
      requireOwner(actorPrincipalId);
      requireGrant(draft, grantId);
      draft.grants = draft.grants.filter((grant) => grant.id !== grantId);
      return {
        result: undefined,
        audit: { actorPrincipalId, action: "grant.remove", ids: { grantId } },
      };
    });
  }

  /** Removes every grant made directly to a person or group. Resolves to how many went. */
  removeGrantsOfSubject(subject: ShareSubject, actorPrincipalId: string): Promise<number> {
    return this.write((draft) => {
      requireOwner(actorPrincipalId);
      const remaining = draft.grants.filter((grant) => !isSubject(grant, subject.kind, subject.id));
      const removed = draft.grants.length - remaining.length;
      if (removed === 0) return { result: 0, audit: null };
      draft.grants = remaining;
      const ids = { subject: subjectKey(subject), removed: String(removed) };
      return { result: removed, audit: { actorPrincipalId, action: "grant.remove_subject", ids } };
    });
  }

  /**
   * Owner only for now. An invitation admits a new person, and one that joins a group
   * inherits every grant the group holds anywhere, which a check at one place cannot
   * cover.
   */
  createInvite(input: NewInvite, authority: IssuingAuthority): Promise<IssuedInvite> {
    return this.write((draft, now) => {
      requireOwner(authority.principalId);
      const place = requireKnownPlace(draft, input.place);
      const capabilities = normalizeCapabilities(input.capabilities);
      if (input.groupId !== null) requireGroup(draft, input.groupId);
      const maxUses = ShareInviteSchema.shape.maxUses.safeParse(input.maxUses);
      if (!maxUses.success)
        throw new SharingStoreError("invalid_input", describeIssues(maxUses.error));
      const expiresAt = futureTimestamp(input.expiresAt, now);
      if (Date.parse(expiresAt) - Date.parse(now) > INVITE_LIFETIME_LIMIT_MS)
        throw new SharingStoreError("invalid_input", "An invitation lasts at most 90 days");
      requireIssuer(draft, authority, { place, capabilities, joinsGroupId: input.groupId });
      const secret = randomBytes(32).toString("base64url");
      const invite: StoredInvite = {
        id: randomBytes(8).toString("hex"),
        place,
        capabilities,
        preset: input.preset,
        groupId: input.groupId,
        emailAllowlist: normalizeAllowlist(input.emailAllowlist),
        issuerPrincipalId: authority.principalId,
        createdAt: now,
        expiresAt,
        maxUses: maxUses.data,
        uses: 0,
        revokedAt: null,
        secretHash: hashSecret(secret),
        redeemedPersonIds: [],
      };
      draft.invites.push(invite);
      return {
        result: { invite: toPublicInvite(invite), token: `${TOKEN_PREFIX}.${invite.id}.${secret}` },
        audit: {
          actorPrincipalId: authority.principalId,
          action: "invite.create",
          ids: { inviteId: invite.id, place: placeKey(place) },
        },
      };
    });
  }

  /** Every invitation, including revoked, expired and used-up ones, without its secret hash. */
  listInvites(): Promise<ShareInvite[]> {
    return this.read([], (state) => state.invites.map(toPublicInvite));
  }

  revokeInvite(inviteId: string, actorPrincipalId: string): Promise<ShareInvite> {
    return this.write((draft, now) => {
      requireOwner(actorPrincipalId);
      const invite = draft.invites.find((candidate) => candidate.id === inviteId);
      if (!invite) throw new SharingStoreError("not_found", "Unknown invitation");
      if (invite.revokedAt) return { result: toPublicInvite(invite), audit: null };
      invite.revokedAt = now;
      return {
        result: toPublicInvite(invite),
        audit: { actorPrincipalId, action: "invite.revoke", ids: { inviteId } },
      };
    });
  }

  /**
   * Redeems an invitation for a verified sign-in: finds or creates the person, then
   * adds the invitation's grant and group membership once. Every refusal throws the
   * same `invite_refused` error, so a caller cannot learn which check failed.
   */
  redeemInvite(token: string, signIn: SignInIdentity): Promise<InviteRedemption> {
    return this.write<InviteRedemption>((draft, now) => {
      // Shape errors are independent of the token, so they reveal nothing about it.
      const identity = parseSignIn(signIn);
      const invite = matchInvite(draft.invites, token);
      if (!invite || !isRedeemableBy(invite, identity, now)) throw inviteRefused();
      const existing = findByIdentity(draft.persons, identity);
      if (existing?.disabledAt) throw inviteRefused();
      if (existing && invite.redeemedPersonIds.includes(existing.id)) {
        const refreshed = refreshPerson(existing, identity);
        return {
          result: { person: refreshed.person, invite: toPublicInvite(invite), grant: null },
          audit: personWritten(refreshed).audit,
        };
      }
      if (invite.uses >= invite.maxUses) throw inviteRefused();

      const { person } = existing
        ? refreshPerson(existing, identity)
        : createPerson(draft, identity, now);
      const grant: ShareGrant = {
        id: newId("sgr_"),
        subject: { kind: "person", id: person.id },
        place: invite.place,
        capabilities: invite.capabilities,
        preset: invite.preset,
        // The inviter's authority backs this grant, so it stops applying with theirs.
        issuerPrincipalId: invite.issuerPrincipalId,
        createdAt: now,
        expiresAt: null,
      };
      draft.grants.push(grant);
      const group = draft.groups.find((candidate) => candidate.id === invite.groupId);
      if (group && !group.memberPersonIds.includes(person.id)) {
        group.memberPersonIds.push(person.id);
        group.updatedAt = now;
      }
      invite.uses += 1;
      invite.redeemedPersonIds.push(person.id);
      return {
        result: { person, invite: toPublicInvite(invite), grant },
        audit: {
          actorPrincipalId: personSessionPrincipalId(person.id),
          action: "invite.redeem",
          ids: { inviteId: invite.id, personId: person.id, grantId: grant.id },
        },
      };
    });
  }

  private read<T>(whenUnreadable: T, operation: (state: SharingState) => T): Promise<T> {
    return this.enqueue(async () => {
      const { state } = await this.load();
      return state ? operation(state) : whenUnreadable;
    });
  }

  /**
   * Runs one change against a private copy of the state. A throw leaves the stored
   * state untouched. The audit line is written before the state, so a change is
   * never persisted without its record.
   *
   * The daemon's process lock on its home directory is what guarantees a single
   * writer. As a second line, a write refuses with `concurrent_write` when the file
   * changed since this transaction read it, so another writer is reported and not
   * silently overwritten. A change landing in the instant between that check and the
   * rename is still lost; closing that gap needs the process lock, not this store.
   */
  private write<T>(operation: (draft: SharingState, now: string) => Written<T>): Promise<T> {
    return this.enqueue(async () => {
      const { state, stamp } = await this.load();
      if (!state)
        throw new SharingStoreError(
          "store_unreadable",
          `The sharing store is unreadable; repair or remove ${FILE_NAME}`,
        );
      const now = new Date(Date.now()).toISOString();
      const draft = structuredClone(state);
      const { result, audit } = operation(draft, now);
      if (!audit) return result;
      // Never write a file this store could not read back.
      const next = StoreFileSchema.safeParse(draft);
      if (!next.success) throw new SharingStoreError("invalid_input", describeIssues(next.error));
      if (!isSameStamp(await readStamp(this.filePath), stamp))
        throw new SharingStoreError(
          "concurrent_write",
          "Another writer changed the sharing store during this change; nothing was written",
        );
      await this.appendAudit({ at: now, ...audit });
      await writePrivateFileAtomic(this.filePath, `${JSON.stringify(next.data, null, 2)}\n`);
      this.commit(await readStamp(this.filePath), next.data);
      return result;
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /**
   * The current state, null when the file exists but cannot be read or trusted, with
   * the identity of the file it came from.
   *
   * Every transaction starts here, and re-reads the file whenever its modification
   * time, size or inode differs from what this instance last read or wrote, so a
   * write never starts from stale state. One daemon owns this directory; the check is
   * a safety net against a second instance or a hand edit, not a multi-writer protocol.
   */
  private async load(): Promise<LoadedFile> {
    const stamp = await readStamp(this.filePath);
    if (this.loaded && isSameStamp(this.loaded.stamp, stamp)) return this.loaded;
    const state = stamp === null ? emptyState() : await readState(this.filePath);
    return this.commit(stamp, state);
  }

  /**
   * Makes a state the current one and tells listeners, with no await in between, so
   * the view a listener switches to is never behind the store's own.
   */
  private commit(stamp: FileStamp | null, state: SharingState | null): LoadedFile {
    const previous = this.loaded;
    const view = state ? sharedView(deepFreeze(state)) : UNREADABLE_VIEW;
    this.loaded = { stamp, state, view };
    // Every unreadable state shares one view, so a file that stays unreadable is not
    // announced again on each read.
    if (previous?.view !== view) this.notify(view);
    return this.loaded;
  }

  private notify(view: SharingSnapshotRead): void {
    for (const { listener, onError } of this.subscriptions) {
      try {
        listener(view);
      } catch (error) {
        // The change is already committed; a listener cannot undo or fail it.
        onError?.(error);
      }
    }
  }

  private async appendAudit(entry: SharingAuditEntry): Promise<void> {
    ensurePrivateDirectory(this.directory);
    await appendFile(this.auditPath, `${JSON.stringify(entry)}\n`, { mode: PRIVATE_FILE_MODE });
    await ensurePrivateFileAsync(this.auditPath);
  }
}

/** Null for a missing file. Any other failure reads as a stamp no cached read can match. */
async function readStamp(filePath: string): Promise<FileStamp | null> {
  try {
    const { mtimeMs, size, ino } = await stat(filePath);
    return { mtimeMs, size, ino };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return { mtimeMs: Number.NaN, size: -1, ino: -1 };
  }
}

function isSameStamp(a: FileStamp | null, b: FileStamp | null): boolean {
  if (a === null || b === null) return a === b;
  return a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;
}

/**
 * Reads an existing store file. A permission or other read error, unparseable JSON,
 * another version, or identities that collide once canonical all make it unreadable.
 */
async function readState(filePath: string): Promise<SharingState | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch {
    // Whatever stopped the read, a store that cannot be read admits nobody.
    return null;
  }
  const parsed = StoreFileSchema.safeParse(safeJson(raw));
  if (!parsed.success) return null;
  return hasCanonicalIdentities(parsed.data) ? parsed.data : null;
}

/**
 * Rewrites every stored issuer to its canonical form, so two spellings of one issuer
 * cannot coexist. False when an issuer is not canonicalizable or when the rewrite
 * would make two people share one identity: merging people is never done silently.
 */
function hasCanonicalIdentities(state: SharingState): boolean {
  const ownerOfIdentity = new Map<string, string>();
  for (const person of state.persons) {
    const kept: Person["identities"] = [];
    for (const identity of person.identities) {
      let issuer: string;
      try {
        issuer = canonicalIssuer(identity.issuer);
      } catch {
        return false;
      }
      const key = JSON.stringify([issuer, identity.subject]);
      const owner = ownerOfIdentity.get(key);
      if (owner !== undefined && owner !== person.id) return false;
      if (owner === person.id) continue;
      ownerOfIdentity.set(key, person.id);
      kept.push({ ...identity, issuer });
    }
    person.identities = kept;
  }
  return true;
}

/**
 * One spelling per issuer: `https://` when no scheme is given, lowercase scheme and
 * host, no trailing slash. Without this, `accounts.google.com` and
 * `https://accounts.google.com` would be two people.
 *
 * Anything that could pass for a known issuer without being it is refused, never
 * normalized: another scheme, a host with a trailing dot, and a host with a non-ASCII
 * or punycode label. The token verifier pins the exact issuer; this is the store's
 * own floor under that.
 */
function canonicalIssuer(issuer: string): string {
  const trimmed = issuer.trim();
  let url: URL;
  try {
    url = new URL(URL_SCHEME.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    throw new SharingStoreError("invalid_input", "The sign-in issuer is not a valid URL");
  }
  if (url.username || url.password || url.search || url.hash)
    throw new SharingStoreError("invalid_input", "The sign-in issuer is not a plain URL");
  // The parser turns a non-ASCII host into punycode, so both arrive here as `xn--`.
  // A trailing dot leaves an empty last label.
  const labels = url.hostname.split(".");
  const hasPlainHost = labels.every((label) => label !== "" && !label.startsWith("xn--"));
  if (url.protocol !== "https:" || !hasPlainHost || !PRINTABLE_ASCII.test(trimmed))
    throw new SharingStoreError("invalid_input", "The sign-in issuer is not an accepted host");
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
}

const UNREADABLE_VIEW: SharingSnapshotRead = deepFreeze({
  readable: false,
  snapshot: { persons: [], groups: [], spaces: [], placements: [], privateMarks: [], grants: [] },
});

function emptyState(): SharingState {
  return {
    version: 1,
    persons: [],
    groups: [],
    spaces: [],
    placements: [],
    privateMarks: [],
    grants: [],
    invites: [],
  };
}

/** The frozen state's own arrays, shared and not copied. */
function sharedView(state: SharingState): SharingSnapshotRead {
  const snapshot: SharingSnapshot = Object.freeze({
    persons: state.persons,
    groups: state.groups,
    spaces: state.spaces,
    placements: state.placements,
    privateMarks: state.privateMarks,
    grants: state.grants,
  });
  return Object.freeze({ readable: true, snapshot });
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

/** A private, changeable copy, for a caller's check inside a transaction. */
function toSnapshot(state: SharingState): SharingSnapshot {
  return structuredClone({
    persons: state.persons,
    groups: state.groups,
    spaces: state.spaces,
    placements: state.placements,
    privateMarks: state.privateMarks,
    grants: state.grants,
  });
}

function toPublicInvite(invite: StoredInvite): ShareInvite {
  const { secretHash: _secretHash, redeemedPersonIds: _redeemedPersonIds, ...shown } = invite;
  return structuredClone(shown);
}

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function newId(prefix: "per_" | "grp_" | "spc_" | "sgr_"): string {
  return `${prefix}${randomBytes(8).toString("hex")}`;
}

function inviteRefused(): SharingStoreError {
  return new SharingStoreError("invite_refused", "This invitation cannot be used");
}

/**
 * Finds the invitation a token names and proves. The hash comparison runs even for
 * an unknown ID, in constant time, so timing does not reveal which IDs exist.
 */
function matchInvite(invites: StoredInvite[], token: string): StoredInvite | null {
  // The token comes off the wire, so its type is checked here and not trusted.
  if (typeof token !== "string" || token.length > TOKEN_LENGTH_LIMIT) return null;
  const [prefix, id, secret, ...rest] = token.split(".");
  if (prefix !== TOKEN_PREFIX || rest.length > 0) return null;
  if (!id || !INVITE_ID_PATTERN.test(id) || !secret || !SECRET_PATTERN.test(secret)) return null;
  const invite = invites.find((candidate) => candidate.id === id);
  const expected = Buffer.from(invite ? invite.secretHash : "0".repeat(64), "hex");
  const actual = Buffer.from(hashSecret(secret), "hex");
  return timingSafeEqual(expected, actual) && invite ? invite : null;
}

function isRedeemableBy(invite: StoredInvite, identity: SignInIdentity, now: string): boolean {
  // An unparseable expiry compares false and so counts as expired.
  const isLive = invite.revokedAt === null && Date.parse(invite.expiresAt) > Date.parse(now);
  if (!isLive || !identity.emailVerified) return false;
  if (invite.emailAllowlist === null) return true;
  const email = asciiLowercaseEmail(identity.email);
  if (email === null) return false;
  return invite.emailAllowlist.some((allowed) => asciiLowercaseEmail(allowed) === email);
}

/**
 * Lowercase form used only to compare against an allowlist; null for an address with
 * a non-ASCII character. Unicode lowercasing folds lookalikes into ASCII, such as the
 * Kelvin sign into `k`, so such an address must never match an ASCII entry.
 */
function asciiLowercaseEmail(email: string): string | null {
  const trimmed = email.trim();
  return PRINTABLE_ASCII.test(trimmed) ? trimmed.toLowerCase() : null;
}

/**
 * Validates a sign-in and returns it in stored form: canonical issuer, a display name
 * without invisible characters, and an avatar only when it is an `https:` URL.
 */
function parseSignIn(signIn: SignInIdentity): SignInIdentity {
  const parsed = SignInIdentitySchema.safeParse(signIn);
  if (!parsed.success) throw new SharingStoreError("invalid_input", describeIssues(parsed.error));
  // Google's `name` claim is optional, so a blank name falls back to the email address
  // rather than locking the account out.
  const displayName =
    cleanDisplayName(parsed.data.displayName) || cleanDisplayName(parsed.data.email);
  if (!displayName)
    throw new SharingStoreError("invalid_input", "The sign-in has no usable display name");
  return {
    ...parsed.data,
    issuer: canonicalIssuer(parsed.data.issuer),
    displayName,
    avatarUrl: httpsUrlOrNull(parsed.data.avatarUrl),
  };
}

function cleanDisplayName(value: string): string {
  const cut = value.replace(INVISIBLE_CHARACTERS, "").trim().slice(0, NAME_LIMIT);
  // The limit counts UTF-16 units, so the cut can land inside a surrogate pair.
  return cut.replace(HIGH_SURROGATE_AT_END, "").trim();
}

function httpsUrlOrNull(value: string | null): string | null {
  if (value === null || value.length > AVATAR_URL_LIMIT || !URL.canParse(value)) return null;
  return new URL(value).protocol === "https:" ? value : null;
}

function findByIdentity(persons: Person[], key: PersonKey): Person | undefined {
  return persons.find((person) =>
    person.identities.some(
      (identity) => identity.issuer === key.issuer && identity.subject === key.subject,
    ),
  );
}

/** Adds a person for a parsed sign-in whose email the caller has checked is verified. */
function createPerson(draft: SharingState, signIn: SignInIdentity, now: string): PersonUpsert {
  const person: Person = {
    id: newId("per_"),
    displayName: signIn.displayName,
    avatarUrl: signIn.avatarUrl,
    identities: [
      {
        provider: signIn.provider,
        issuer: signIn.issuer,
        subject: signIn.subject,
        email: signIn.email,
        emailVerified: true,
        linkedAt: now,
      },
    ],
    createdAt: now,
    disabledAt: null,
    signInsEndedAt: null,
  };
  draft.persons.push(person);
  return { person, change: "created" };
}

/** Updates a known person from a parsed sign-in whose email the caller has checked is verified. */
function refreshPerson(existing: Person, signIn: SignInIdentity): PersonUpsert {
  const before = JSON.stringify(existing);
  existing.displayName = signIn.displayName;
  existing.avatarUrl = signIn.avatarUrl;
  for (const identity of existing.identities) {
    if (identity.issuer !== signIn.issuer || identity.subject !== signIn.subject) continue;
    identity.email = signIn.email;
    identity.emailVerified = true;
  }
  const change = JSON.stringify(existing) === before ? "none" : "updated";
  return { person: existing, change };
}

function personWritten({ person, change }: PersonUpsert): Written<Person> {
  if (change === "none") return { result: person, audit: null };
  const action = change === "created" ? "person.create" : "person.update";
  const actorPrincipalId = personSessionPrincipalId(person.id);
  return { result: person, audit: { actorPrincipalId, action, ids: { personId: person.id } } };
}

function requirePerson(state: SharingState, personId: string): Person {
  const person = state.persons.find((candidate) => candidate.id === personId);
  if (!person) throw new SharingStoreError("not_found", "Unknown person");
  return person;
}

function requireGroup(state: SharingState, groupId: string): ShareGroup {
  const group = state.groups.find((candidate) => candidate.id === groupId);
  if (!group) throw new SharingStoreError("not_found", "Unknown group");
  return group;
}

function requireSpace(state: SharingState, spaceId: string): ShareSpace {
  const space = state.spaces.find((candidate) => candidate.id === spaceId);
  if (!space) throw new SharingStoreError("not_found", "Unknown space");
  return space;
}

/** A space that can receive children: it exists and is not archived. */
function requireOpenSpace(state: SharingState, spaceId: string): ShareSpace {
  const space = requireSpace(state, spaceId);
  if (space.archivedAt) throw new SharingStoreError("space_archived", "That space is archived");
  return space;
}

function requireGrant(state: SharingState, grantId: string): ShareGrant {
  const grant = state.grants.find((candidate) => candidate.id === grantId);
  if (!grant) throw new SharingStoreError("not_found", "Unknown grant");
  return grant;
}

/**
 * Spaces are the only places this store owns, so only they are checked for
 * existence. Workspaces, threads and things are named by reference.
 */
function requireKnownPlace(state: SharingState, place: PlaceRef): PlaceRef {
  const parsed = PlaceRefSchema.safeParse(place);
  if (!parsed.success) throw new SharingStoreError("invalid_input", describeIssues(parsed.error));
  if (parsed.data.kind === "space") requireSpace(state, parsed.data.id);
  return parsed.data;
}

function requireKnownSubject(state: SharingState, subject: ShareSubject): ShareSubject {
  const parsed = ShareSubjectSchema.safeParse(subject);
  if (!parsed.success) throw new SharingStoreError("invalid_input", describeIssues(parsed.error));
  if (parsed.data.kind === "person") requirePerson(state, parsed.data.id);
  else requireGroup(state, parsed.data.id);
  return parsed.data;
}

function requireIssuer(
  state: SharingState,
  authority: IssuingAuthority,
  request: Omit<IssueRequest, "snapshot">,
): void {
  if (authority.canIssue({ ...request, snapshot: toSnapshot(state) })) return;
  throw new SharingStoreError("not_authorized", "You cannot share those capabilities here");
}

/** Refuses a new grant row once the place, or a sharer other than the owner, holds its limit. */
function requireGrantRoom(state: SharingState, place: PlaceRef, issuerPrincipalId: string): void {
  const key = placeKey(place);
  const atPlace = state.grants.filter((grant) => placeKey(grant.place) === key).length;
  if (atPlace >= GRANTS_PER_PLACE_LIMIT)
    throw new SharingStoreError(
      "limit_reached",
      `A place holds at most ${GRANTS_PER_PLACE_LIMIT} grants`,
    );
  if (issuerPrincipalId === OWNER_PRINCIPAL_ID) return;
  const issued = state.grants.filter((grant) => grant.issuerPrincipalId === issuerPrincipalId);
  if (issued.length >= GRANTS_PER_SHARER_LIMIT)
    throw new SharingStoreError(
      "limit_reached",
      `One person can issue at most ${GRANTS_PER_SHARER_LIMIT} grants`,
    );
}

/** People who can be trusted with the Host account: at least one, each known and enabled. */
function trustablePersonIds(state: SharingState, personIds: readonly string[]): string[] {
  const unique = knownPersonIds(state, personIds);
  if (unique.length === 0)
    throw new SharingStoreError("invalid_input", "trusted_host must name at least one person");
  for (const personId of unique)
    if (requirePerson(state, personId).disabledAt)
      throw new SharingStoreError("person_disabled", "A disabled person cannot be trusted");
  return unique;
}

/**
 * People, groups, spaces, placements, private marks and removals change who can reach
 * what, and stay with the owner until the session guard delegates any of them.
 */
function requireOwner(actorPrincipalId: string): void {
  if (actorPrincipalId === OWNER_PRINCIPAL_ID) return;
  throw new SharingStoreError("not_authorized", "Only the owner can do this");
}

function knownPersonIds(state: SharingState, personIds: readonly string[]): string[] {
  const unique = [...new Set(personIds)];
  for (const personId of unique) requirePerson(state, personId);
  return unique;
}

/**
 * The workspace's record. A workspace without one is unreachable, so creating it
 * here, outside every space and with execution unset, is what first shares it.
 */
function placementOf(draft: SharingState, workspaceId: string, now: string) {
  const existing = draft.placements.find((placement) => placement.workspaceId === workspaceId);
  if (existing) return existing;
  const placement: ShareWorkspacePlacement = {
    workspaceId,
    spaceId: null,
    execution: { mode: "unset" },
    updatedAt: now,
  };
  draft.placements.push(placement);
  return placement;
}

/** Walks up from `spaceId`; the visited set stops a cycle already present in a damaged file. */
function isSpaceAtOrBelow(state: SharingState, spaceId: string, ancestorId: string): boolean {
  const visited = new Set<string>();
  let cursor: string | null = spaceId;
  while (cursor !== null && !visited.has(cursor)) {
    if (cursor === ancestorId) return true;
    visited.add(cursor);
    const current: string = cursor;
    const space = state.spaces.find((candidate) => candidate.id === current);
    cursor = space ? space.parentSpaceId : null;
  }
  return false;
}

function isSubject(grant: ShareGrant, kind: ShareSubject["kind"], id: string): boolean {
  return grant.subject.kind === kind && grant.subject.id === id;
}

function placeKey(place: PlaceRef): string {
  return place.kind === "root" ? "root" : `${place.kind}:${place.id}`;
}

function subjectKey(subject: ShareSubject): string {
  return `${subject.kind}:${subject.id}`;
}

function normalizeName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > NAME_LIMIT)
    throw new SharingStoreError("invalid_input", `A name needs 1 to ${NAME_LIMIT} characters`);
  return trimmed;
}

/** Validated, deduplicated and in the declared order, so equal lists are stored identically. */
function normalizeCapabilities(capabilities: readonly ShareCapability[]): ShareCapability[] {
  const parsed = z.array(ShareCapabilitySchema).min(1).safeParse(capabilities);
  if (!parsed.success) throw new SharingStoreError("invalid_input", describeIssues(parsed.error));
  return SHARE_CAPABILITIES.filter((capability) => parsed.data.includes(capability));
}

function normalizeAllowlist(emails: readonly string[] | null): string[] | null {
  if (emails === null) return null;
  const lowercased = emails.map(asciiLowercaseEmail);
  const unique = [...new Set(lowercased.filter((email) => email !== null))];
  if (unique.length === 0 || lowercased.includes(null))
    throw new SharingStoreError(
      "invalid_input",
      "An email allowlist needs at least one address, and only ASCII addresses",
    );
  return unique;
}

function futureTimestamp(value: string, now: string): string {
  const time = Date.parse(value);
  if (!(time > Date.parse(now)))
    throw new SharingStoreError("invalid_input", "expiresAt must be a future ISO timestamp");
  return new Date(time).toISOString();
}

function describeIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
