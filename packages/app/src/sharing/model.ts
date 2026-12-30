import type { PlaceRef } from "@getpaseo/protocol/sharing";
import type {
  SharingGrantView,
  SharingInviteView,
  SharingOverview,
} from "@getpaseo/protocol/sharing-management";

/**
 * What the owner's sharing screen shows for one workspace, worked out from the daemon's
 * overview (docs/sharing.md, "Evaluation"). This mirrors how the daemon decides who
 * reaches a workspace so the list is honest; the daemon alone enforces it.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a new invitation can be used. */
export const INVITE_LIFETIME_DAYS = 7;

/** Capabilities that only let someone look. Anything else is spelled out by name. */
const READ_CAPABILITIES = new Set(["place.read", "thread.read", "files.read", "thing.read"]);

export interface SharingAccessRow {
  grant: SharingGrantView;
  /** The person's or group's name. */
  name: string;
  /** A person's Google address, or how many people a group holds. */
  detail: string | null;
  /** A disabled person holds nothing until the owner enables them again. */
  disabled: boolean;
  /** The shared folder this access comes through; null when given on the workspace itself. */
  through: string | null;
}

export interface WorkspaceSharing {
  /** False until the owner shares the workspace for the first time. */
  placed: boolean;
  private: boolean;
  access: SharingAccessRow[];
  invites: SharingInviteView[];
}

function samePlace(a: PlaceRef, b: PlaceRef): boolean {
  if (a.kind === "root" || b.kind === "root") return a.kind === b.kind;
  return a.kind === b.kind && a.id === b.id;
}

/**
 * The places whose grants reach the workspace, nearest first, each with the folder name
 * to show. A private place is the last one counted: nothing above it applies.
 */
function placesReaching(
  overview: SharingOverview,
  workspaceId: string,
): Array<{ place: PlaceRef; through: string | null }> {
  const workspace: PlaceRef = { kind: "workspace", id: workspaceId };
  const isPrivate = (place: PlaceRef) =>
    overview.privateMarks.some((mark) => samePlace(mark.place, place));
  const reaching: Array<{ place: PlaceRef; through: string | null }> = [
    { place: workspace, through: null },
  ];
  const placement = overview.placements.find((entry) => entry.workspaceId === workspaceId);
  // An unplaced workspace is reachable by nobody, whatever is granted above it.
  if (!placement || isPrivate(workspace)) return reaching;
  let spaceId = placement.spaceId;
  // Bounded by the number of folders, so a malformed loop in the data cannot hang the screen.
  for (let depth = 0; spaceId !== null && depth <= overview.spaces.length; depth += 1) {
    const space = overview.spaces.find((entry) => entry.id === spaceId);
    if (!space || space.archivedAt !== null) return reaching;
    const place: PlaceRef = { kind: "space", id: space.id };
    reaching.push({ place, through: space.name });
    if (isPrivate(place)) return reaching;
    spaceId = space.parentSpaceId;
  }
  reaching.push({ place: { kind: "root" }, through: "Everything shared" });
  return reaching;
}

function subjectOf(
  overview: SharingOverview,
  grant: SharingGrantView,
): Pick<SharingAccessRow, "name" | "detail" | "disabled"> {
  if (grant.subject.kind === "group") {
    const group = overview.groups.find((entry) => entry.id === grant.subject.id);
    const count = group?.memberPersonIds.length ?? 0;
    return {
      name: group?.name ?? "Unknown group",
      detail: count === 1 ? "1 person" : `${count} people`,
      disabled: false,
    };
  }
  const person = overview.people.find((entry) => entry.id === grant.subject.id);
  return {
    name: person?.displayName ?? "Unknown person",
    detail: person?.email ?? null,
    disabled: person ? person.disabledAt !== null : false,
  };
}

export function workspaceSharing(
  overview: SharingOverview,
  workspaceId: string,
  now: Date = new Date(),
): WorkspaceSharing {
  const workspace: PlaceRef = { kind: "workspace", id: workspaceId };
  const access: SharingAccessRow[] = [];
  for (const { place, through } of placesReaching(overview, workspaceId)) {
    for (const grant of overview.grants) {
      if (!samePlace(grant.place, place)) continue;
      // An expired grant gives nothing; the daemon ignores it the same way.
      if (grant.expiresAt !== null && new Date(grant.expiresAt).getTime() <= now.getTime())
        continue;
      access.push({ grant, through, ...subjectOf(overview, grant) });
    }
  }
  return {
    placed: overview.placements.some((entry) => entry.workspaceId === workspaceId),
    private: overview.privateMarks.some((mark) => samePlace(mark.place, workspace)),
    access,
    invites: overview.pendingInvites.filter((invite) => samePlace(invite.place, workspace)),
  };
}

/** One collapsed-row line: who can reach the workspace, at a glance. */
export function sharingSummary(sharing: WorkspaceSharing): string {
  const parts: string[] = [];
  if (sharing.private) parts.push("Private");
  const people = sharing.access.length;
  if (people > 0) parts.push(people === 1 ? "1 with access" : `${people} with access`);
  const invites = sharing.invites.length;
  if (invites > 0) parts.push(invites === 1 ? "1 invitation" : `${invites} invitations`);
  return parts.length > 0 ? parts.join(" · ") : "Not shared";
}

/** What a grant or invitation lets someone do, in the owner's words. */
export function describeAccess(capabilities: readonly string[]): string {
  if (capabilities.every((capability) => READ_CAPABILITIES.has(capability))) return "Can read";
  return capabilities.join(", ");
}

/**
 * The link to send. Null when the daemon does not know the share address; the screen
 * then shows the bare token and says the address is not configured.
 */
export function invitationLink(
  publicOrigin: string | null | undefined,
  token: string,
): string | null {
  // The token rides in the fragment, which browsers never send to a server or a proxy log.
  return publicOrigin ? `${publicOrigin}/join#${token}` : null;
}

export function inviteExpiry(now: Date = new Date()): string {
  return new Date(now.getTime() + INVITE_LIFETIME_DAYS * DAY_MS).toISOString();
}

/** Enough to catch a slip of the keyboard. Google decides whether the account exists. */
export function isEmailAddress(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

export function formatDay(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString();
}
