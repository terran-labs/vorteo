import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { PlaceRef } from "@getpaseo/protocol/sharing";
import type { SharingOverview } from "@getpaseo/protocol/sharing-management";

/**
 * The demo's sharing records, held in memory: one guest who can read a workspace, one
 * invitation waiting to be used and one private workspace. It answers the same
 * requests a host with sharing switched on answers, so the owner's sharing screen can
 * be tried without a host, a Google account or a gateway. Nothing here grants access
 * to anything; the names and the share address are made up.
 */

const SHARE_ADDRESS = "https://share.demo.example";
const VIEWER = ["place.read", "thread.read", "files.read", "thing.read"];
const SEEDED_AT = "2026-12-20T17:30:00.000Z";

function hexId(prefix: string, ordinal: number): string {
  return `${prefix}_${ordinal.toString(16).padStart(16, "0")}`;
}

function workspacePlace(id: string): PlaceRef {
  return { kind: "workspace", id };
}

function seed(workspaceIds: readonly string[]): SharingOverview {
  const [first, second, third] = workspaceIds;
  return {
    people: [
      {
        id: hexId("per", 1),
        displayName: "Mira Okafor",
        email: "mira.okafor@gmail.com",
        avatarUrl: null,
        disabledAt: null,
        signInsEndedAt: null,
        lastSignInAt: null,
      },
    ],
    groups: [],
    spaces: [],
    placements: [first, second]
      .filter((id): id is string => id !== undefined)
      .map((workspaceId) => ({ workspaceId, spaceId: null, executionMode: "unset" })),
    grants: first
      ? [
          {
            id: hexId("sgr", 1),
            subject: { kind: "person", id: hexId("per", 1) },
            place: workspacePlace(first),
            capabilities: VIEWER,
            preset: "viewer",
            issuerPrincipalId: "owner",
            createdAt: SEEDED_AT,
            expiresAt: null,
          },
        ]
      : [],
    pendingInvites: second
      ? [
          {
            id: "1".padStart(16, "0"),
            place: workspacePlace(second),
            capabilities: VIEWER,
            preset: "viewer",
            emailAllowlist: ["jonas.lind@gmail.com"],
            createdAt: SEEDED_AT,
            expiresAt: "2027-01-03T17:30:00.000Z",
            maxUses: 1,
            uses: 0,
            revokedAt: null,
          },
        ]
      : [],
    privateMarks: third ? [{ place: workspacePlace(third), markedAt: SEEDED_AT }] : [],
    truncated: false,
  };
}

export class DemoSharingState {
  private overview: SharingOverview;
  private ordinal = 1;

  constructor(private readonly workspaceIds: readonly string[]) {
    this.overview = seed(workspaceIds);
  }

  reset(): void {
    this.overview = seed(this.workspaceIds);
    this.ordinal = 1;
  }

  /** Null for anything that is not one of the sharing requests the screen sends. */
  handle(message: SessionInboundMessage, requestId: string): SessionOutboundMessage[] | null {
    const { overview } = this;
    switch (message.type) {
      case "sharing.get_overview.request":
        return [
          {
            type: "sharing.get_overview.response",
            payload: { requestId, error: null, overview, publicOrigin: SHARE_ADDRESS },
          },
        ];
      case "sharing.place_workspace.request": {
        const placement = {
          workspaceId: message.workspaceId,
          spaceId: message.spaceId,
          executionMode: "unset",
        };
        this.overview = {
          ...overview,
          placements: [
            ...overview.placements.filter((entry) => entry.workspaceId !== message.workspaceId),
            placement,
          ],
        };
        return [
          {
            type: "sharing.place_workspace.response",
            payload: { requestId, error: null, placement },
          },
        ];
      }
      case "sharing.create_invite.request": {
        this.ordinal += 1;
        const invite = {
          id: this.ordinal.toString(16).padStart(16, "0"),
          place: message.place,
          capabilities: VIEWER,
          preset: "viewer",
          emailAllowlist: message.emailAllowlist,
          createdAt: new Date().toISOString(),
          expiresAt: message.expiresAt,
          maxUses: message.maxUses,
          uses: 0,
          revokedAt: null,
        };
        this.overview = { ...overview, pendingInvites: [...overview.pendingInvites, invite] };
        // Shaped like a real token so the link looks right. It opens nothing.
        const token = `pvsi.${this.ordinal.toString(16).padStart(16, "0")}.${"demo".repeat(10)}abc`;
        return [
          {
            type: "sharing.create_invite.response",
            payload: { requestId, error: null, invite, token },
          },
        ];
      }
      case "sharing.revoke_invite.request": {
        const invite = overview.pendingInvites.find((entry) => entry.id === message.inviteId);
        this.overview = {
          ...overview,
          pendingInvites: overview.pendingInvites.filter((entry) => entry.id !== message.inviteId),
        };
        return [
          {
            type: "sharing.revoke_invite.response",
            payload: invite
              ? {
                  requestId,
                  error: null,
                  invite: { ...invite, revokedAt: new Date().toISOString() },
                }
              : { requestId, error: { code: "not_found", message: "not_found" }, invite: null },
          },
        ];
      }
      case "sharing.remove_grant.request":
        this.overview = {
          ...overview,
          grants: overview.grants.filter((grant) => grant.id !== message.grantId),
        };
        return [
          {
            type: "sharing.remove_grant.response",
            payload: { requestId, error: null, grantId: message.grantId },
          },
        ];
      case "sharing.set_private.request":
      case "sharing.clear_private.request": {
        const { place } = message;
        const others = overview.privateMarks.filter(
          (mark) => JSON.stringify(mark.place) !== JSON.stringify(place),
        );
        const isPrivate = message.type === "sharing.set_private.request";
        this.overview = {
          ...overview,
          privateMarks: isPrivate
            ? [...others, { place, markedAt: new Date().toISOString() }]
            : others,
        };
        return [
          {
            type: isPrivate ? "sharing.set_private.response" : "sharing.clear_private.response",
            payload: { requestId, error: null, place },
          },
        ];
      }
      default:
        return null;
    }
  }
}
