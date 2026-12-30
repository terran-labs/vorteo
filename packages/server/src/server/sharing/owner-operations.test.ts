import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { PlaceRef, ShareCapability } from "@getpaseo/protocol/sharing";
import type {
  SharingAccessChange,
  SharingAccessExplanation,
  SharingManagementRequest,
  SharingManagementResponse,
  SharingOverview,
  SharingSpaceView,
} from "@getpaseo/protocol/sharing-management";
import {
  handleSharingManagementRequest,
  OWNER_GRANTABLE_CAPABILITIES,
  type OwnerOperationsContext,
} from "./owner-operations.js";
import { SharingStore } from "./sharing-store.js";

const ID = "request-1";
const VIEWER: ShareCapability[] = ["place.read", "thread.read", "files.read", "thing.read"];
const DENIED = { code: "access_denied", message: "access_denied" };
const WORKSPACE: PlaceRef = { kind: "workspace", id: "ws-1" };

interface Stage {
  store: SharingStore;
  directory: string;
}

/** A store with one space holding `ws-1`, and Ada invited to the space as a viewer. */
interface World extends Stage {
  spaceId: string;
  space: PlaceRef;
  personId: string;
  /** The token of the invitation Ada used; one of its two uses is left. */
  token: string;
}

type Principal = OwnerOperationsContext["principalId"];

function ask(stage: Stage, request: SharingManagementRequest): Promise<SharingManagementResponse> {
  return askAs(stage, "owner", request);
}

// The principal is never defaulted: an absent one must reach the handler as absent.
function askAs(
  { store }: Stage,
  principalId: Principal,
  request: SharingManagementRequest,
  publicOrigin?: string,
): Promise<SharingManagementResponse> {
  return handleSharingManagementRequest(
    {
      store,
      principalId,
      publicOrigin,
      policyInput: (snapshot) => ({
        snapshot,
        workspaceOfThread: () => null,
        parentOfThing: () => null,
        readySandboxTargets: new Set<string>(),
        now: new Date(),
      }),
    },
    request,
  );
}

/** The payload of a response, for assertions that do not depend on which response it is. */
function payloadOf(response: SharingManagementResponse): Record<string, unknown> {
  return response.payload;
}

function unexpected(response: SharingManagementResponse): Error {
  return new Error(`Unexpected response: ${JSON.stringify(response)}`);
}

async function readOverview(stage: Stage): Promise<SharingOverview> {
  const response = await ask(stage, { type: "sharing.get_overview.request", requestId: ID });
  if (response.type !== "sharing.get_overview.response" || !response.payload.overview) {
    throw unexpected(response);
  }
  return response.payload.overview;
}

async function createSpace(
  stage: Stage,
  name: string,
  parentSpaceId: string | null,
): Promise<SharingSpaceView> {
  const response = await ask(stage, {
    type: "sharing.create_space.request",
    requestId: ID,
    name,
    parentSpaceId,
  });
  if (response.type !== "sharing.create_space.response" || !response.payload.space) {
    throw unexpected(response);
  }
  return response.payload.space;
}

function placeWorkspace(stage: Stage, workspaceId: string, spaceId: string | null) {
  return ask(stage, {
    type: "sharing.place_workspace.request",
    requestId: ID,
    workspaceId,
    spaceId,
  });
}

async function previewChanges(
  stage: Stage,
  workspaceId: string,
  toSpaceId: string | null,
): Promise<SharingAccessChange[]> {
  const response = await ask(stage, {
    type: "sharing.preview_move.request",
    requestId: ID,
    moved: { kind: "workspace", id: workspaceId },
    toSpaceId,
  });
  if (response.type !== "sharing.preview_move.response" || !response.payload.changes) {
    throw unexpected(response);
  }
  return response.payload.changes;
}

async function explain(
  stage: Stage,
  personId: string,
  place: PlaceRef,
): Promise<SharingAccessExplanation> {
  const response = await ask(stage, {
    type: "sharing.explain_access.request",
    requestId: ID,
    personId,
    place,
  });
  if (response.type !== "sharing.explain_access.response" || !response.payload.explanation) {
    throw unexpected(response);
  }
  return response.payload.explanation;
}

function inviteRequest(
  place: PlaceRef,
  overrides: Partial<Extract<SharingManagementRequest, { type: "sharing.create_invite.request" }>>,
): SharingManagementRequest {
  return {
    type: "sharing.create_invite.request",
    requestId: ID,
    place,
    preset: "viewer",
    capabilities: null,
    emailAllowlist: null,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    maxUses: 2,
    ...overrides,
  };
}

function auditActions({ directory }: Stage): string[] {
  const auditPath = join(directory, "sharing", "audit.jsonl");
  if (!existsSync(auditPath)) return [];
  return readFileSync(auditPath, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => String(JSON.parse(line).action));
}

const directories: string[] = [];

async function createWorld(): Promise<World> {
  const directory = mkdtempSync(join(tmpdir(), "owner-operations-"));
  directories.push(directory);
  const stage: Stage = { store: new SharingStore(directory), directory };
  const { id: spaceId } = await createSpace(stage, "Team", null);
  const space: PlaceRef = { kind: "space", id: spaceId };
  await placeWorkspace(stage, "ws-1", spaceId);
  const invited = payloadOf(await ask(stage, inviteRequest(space, {})));
  const token = String(invited.token);
  const { person } = await stage.store.redeemInvite(token, {
    provider: "google",
    issuer: "https://accounts.google.com",
    subject: "subject-1",
    email: "ada@example.com",
    emailVerified: true,
    displayName: "Ada",
    avatarUrl: null,
  });
  return { ...stage, spaceId, space, personId: person.id, token };
}

interface Case {
  name: string;
  run(world: World): Promise<void>;
}

const CASES: Case[] = [
  {
    name: "the overview reports the share address only when the daemon is configured with one",
    run: async (world) => {
      const request = { type: "sharing.get_overview.request", requestId: ID } as const;
      const configured = await askAs(world, "owner", request, "https://share.example.com");

      expect(payloadOf(configured).publicOrigin).toBe("https://share.example.com");
      expect(payloadOf(await ask(world, request)).publicOrigin).toBeNull();
    },
  },
  {
    name: "the overview lists people, spaces, placements, grants, invitations and marks",
    run: async (world) => {
      await ask(world, { type: "sharing.set_private.request", requestId: ID, place: WORKSPACE });
      const overview = await readOverview(world);

      expect(overview.people).toEqual([
        {
          id: world.personId,
          displayName: "Ada",
          email: "ada@example.com",
          avatarUrl: null,
          disabledAt: null,
          signInsEndedAt: null,
          lastSignInAt: null,
        },
      ]);
      expect(overview.spaces).toEqual([
        { id: world.spaceId, name: "Team", parentSpaceId: null, archivedAt: null },
      ]);
      expect(overview.placements).toEqual([
        { workspaceId: "ws-1", spaceId: world.spaceId, executionMode: "unset" },
      ]);
      expect(overview.grants).toMatchObject([
        {
          subject: { kind: "person", id: world.personId },
          place: world.space,
          capabilities: VIEWER,
          preset: "viewer",
          issuerPrincipalId: "owner",
        },
      ]);
      expect(overview.pendingInvites).toMatchObject([{ place: world.space, uses: 1, maxUses: 2 }]);
      expect(overview.privateMarks).toMatchObject([{ place: WORKSPACE }]);
      expect(overview.truncated).toBe(false);
      // The invitation's secret is the last part of its token and is never sent again.
      expect(JSON.stringify(overview)).not.toContain(world.token.split(".").at(-1));
    },
  },
  {
    name: "spaces are created, renamed, moved and archived, and a workspace is placed",
    run: async (world) => {
      const child = await createSpace(world, "Design", world.spaceId);
      expect(child).toMatchObject({ name: "Design", parentSpaceId: world.spaceId });

      const renamed = await ask(world, {
        type: "sharing.rename_space.request",
        requestId: ID,
        spaceId: child.id,
        name: "Design docs",
      });
      expect(payloadOf(renamed)).toMatchObject({ error: null, space: { name: "Design docs" } });

      const moved = await ask(world, {
        type: "sharing.move_space.request",
        requestId: ID,
        spaceId: child.id,
        parentSpaceId: null,
      });
      expect(payloadOf(moved)).toMatchObject({ error: null, space: { parentSpaceId: null } });

      const placed = await placeWorkspace(world, "ws-2", child.id);
      expect(payloadOf(placed)).toEqual({
        requestId: ID,
        error: null,
        placement: { workspaceId: "ws-2", spaceId: child.id, executionMode: "unset" },
      });

      const archived = await ask(world, {
        type: "sharing.archive_space.request",
        requestId: ID,
        spaceId: child.id,
      });
      expect(payloadOf(archived)).toMatchObject({
        error: null,
        space: { id: child.id, archivedAt: expect.any(String) },
      });
      expect(auditActions(world).slice(-5)).toEqual([
        "space.create",
        "space.rename",
        "space.move",
        "workspace.set_space",
        "space.archive",
      ]);
    },
  },
  {
    name: "an invitation returns its token once and can be revoked",
    run: async (world) => {
      const created = payloadOf(
        await ask(
          world,
          inviteRequest(WORKSPACE, {
            capabilities: ["place.read"],
            emailAllowlist: ["Grace@Example.com"],
          }),
        ),
      );
      expect(created).toMatchObject({
        error: null,
        token: expect.stringMatching(/^pvsi\.[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/),
        // The viewer label is dropped: the stored list is not the viewer list.
        invite: {
          place: WORKSPACE,
          capabilities: ["place.read"],
          preset: null,
          emailAllowlist: ["grace@example.com"],
          uses: 0,
        },
      });
      expect((await readOverview(world)).pendingInvites).toHaveLength(2);

      const inviteId = String(created.token).split(".")[1];
      const revoked = await ask(world, {
        type: "sharing.revoke_invite.request",
        requestId: ID,
        inviteId,
      });
      expect(payloadOf(revoked)).toMatchObject({
        error: null,
        invite: { id: inviteId, revokedAt: expect.any(String) },
      });
      expect((await readOverview(world)).pendingInvites).toHaveLength(1);
    },
  },
  {
    name: "a grant is added, changed and removed, and a person's grants are removed together",
    run: async (world) => {
      const added = payloadOf(
        await ask(world, {
          type: "sharing.add_grant.request",
          requestId: ID,
          subject: { kind: "person", id: world.personId },
          place: WORKSPACE,
          preset: null,
          capabilities: ["files.read", "place.read"],
          expiresAt: null,
        }),
      );
      expect(added).toMatchObject({
        error: null,
        grant: { place: WORKSPACE, capabilities: ["place.read", "files.read"], preset: null },
      });
      const [, grant] = (await readOverview(world)).grants;

      const changed = await ask(world, {
        type: "sharing.set_grant_capabilities.request",
        requestId: ID,
        grantId: grant.id,
        preset: "viewer",
        capabilities: null,
      });
      expect(payloadOf(changed)).toMatchObject({
        error: null,
        grant: { id: grant.id, capabilities: VIEWER, preset: "viewer" },
      });

      const removed = await ask(world, {
        type: "sharing.remove_grant.request",
        requestId: ID,
        grantId: grant.id,
      });
      expect(payloadOf(removed)).toEqual({ requestId: ID, error: null, grantId: grant.id });

      const cleared = await ask(world, {
        type: "sharing.remove_person_grants.request",
        requestId: ID,
        personId: world.personId,
      });
      expect(payloadOf(cleared)).toEqual({ requestId: ID, error: null, removed: 1 });
      expect((await readOverview(world)).grants).toEqual([]);
    },
  },
  {
    name: "a person is disabled, enabled and signed out",
    run: async (world) => {
      const { personId } = world;
      const disabled = await ask(world, {
        type: "sharing.disable_person.request",
        requestId: ID,
        personId,
      });
      expect(payloadOf(disabled)).toMatchObject({
        error: null,
        person: { id: personId, disabledAt: expect.any(String) },
      });
      expect((await explain(world, personId, WORKSPACE)).effective).toEqual([]);

      const enabled = await ask(world, {
        type: "sharing.enable_person.request",
        requestId: ID,
        personId,
      });
      expect(payloadOf(enabled)).toMatchObject({ error: null, person: { disabledAt: null } });

      const signedOut = await ask(world, {
        type: "sharing.end_sign_ins.request",
        requestId: ID,
        personId,
      });
      expect(payloadOf(signedOut)).toMatchObject({
        error: null,
        person: { signInsEndedAt: expect.any(String) },
      });
    },
  },
  {
    name: "a private mark cuts a workspace off from its space and clearing it restores access",
    run: async (world) => {
      const marked = await ask(world, {
        type: "sharing.set_private.request",
        requestId: ID,
        place: WORKSPACE,
      });
      expect(payloadOf(marked)).toEqual({ requestId: ID, error: null, place: WORKSPACE });
      expect((await explain(world, world.personId, WORKSPACE)).effective).toEqual([]);

      await ask(world, { type: "sharing.clear_private.request", requestId: ID, place: WORKSPACE });
      expect((await readOverview(world)).privateMarks).toEqual([]);
      expect((await explain(world, world.personId, WORKSPACE)).effective).toEqual(VIEWER);
    },
  },
  {
    name: "a move preview matches what the move then does",
    run: async (world) => {
      const arriving: PlaceRef = { kind: "workspace", id: "ws-2" };
      expect((await explain(world, world.personId, arriving)).reachable).toBe(false);

      const changes = await previewChanges(world, "ws-2", world.spaceId);
      expect(changes).toEqual([
        { personId: world.personId, place: arriving, gained: VIEWER, lost: [] },
      ]);
      expect((await readOverview(world)).placements).toHaveLength(1);

      await placeWorkspace(world, "ws-2", world.spaceId);
      const [change] = changes;
      expect((await explain(world, world.personId, arriving)).effective).toEqual(change.gained);

      const cycle = await ask(world, {
        type: "sharing.preview_move.request",
        requestId: ID,
        moved: { kind: "space", id: world.spaceId },
        toSpaceId: world.spaceId,
      });
      expect(payloadOf(cycle)).toMatchObject({ error: { code: "space_cycle" }, changes: null });
    },
  },
  {
    name: "explaining access names the grant behind each capability",
    run: async (world) => {
      const [grant] = (await readOverview(world)).grants;
      expect(await explain(world, world.personId, WORKSPACE)).toEqual({
        personId: world.personId,
        place: WORKSPACE,
        reachable: true,
        effective: VIEWER,
        latent: VIEWER,
        sources: [{ grant, backs: VIEWER }],
      });
    },
  },
  {
    name: "an invitation or a grant beyond reading is refused and stores nothing",
    run: async (world) => {
      expect(OWNER_GRANTABLE_CAPABILITIES).toEqual(VIEWER);
      const before = await readOverview(world);
      const audited = auditActions(world).length;

      const invited = await ask(
        world,
        inviteRequest(WORKSPACE, { capabilities: ["place.read", "thread.send"] }),
      );
      expect(payloadOf(invited)).toMatchObject({
        error: { code: "capability_not_allowed" },
        invite: null,
        token: null,
      });

      // The participant preset includes `thread.send`.
      const granted = await ask(world, {
        type: "sharing.add_grant.request",
        requestId: ID,
        subject: { kind: "person", id: world.personId },
        place: WORKSPACE,
        preset: "participant",
        capabilities: null,
        expiresAt: null,
      });
      expect(payloadOf(granted)).toMatchObject({
        error: { code: "capability_not_allowed" },
        grant: null,
      });

      const widened = await ask(world, {
        type: "sharing.set_grant_capabilities.request",
        requestId: ID,
        grantId: before.grants[0].id,
        preset: null,
        capabilities: ["place.read", "thread.send"],
      });
      expect(payloadOf(widened)).toMatchObject({ error: { code: "capability_not_allowed" } });

      expect(await readOverview(world)).toEqual(before);
      expect(auditActions(world)).toHaveLength(audited);
    },
  },
  {
    name: "anyone but the owner gets the same refusal for every request, and nothing changes",
    run: async (world) => {
      const before = await readOverview(world);
      const audited = auditActions(world).length;
      const requests: SharingManagementRequest[] = [
        { type: "sharing.get_overview.request", requestId: ID },
        inviteRequest(WORKSPACE, {}),
        { type: "sharing.disable_person.request", requestId: ID, personId: world.personId },
        { type: "sharing.place_workspace.request", requestId: ID, workspaceId: "x", spaceId: null },
        {
          type: "sharing.preview_move.request",
          requestId: ID,
          moved: { kind: "workspace", id: "ws-1" },
          toSpaceId: null,
        },
        {
          type: "sharing.explain_access.request",
          requestId: ID,
          personId: world.personId,
          place: WORKSPACE,
        },
        // A request that would fail for the owner too is refused the same way.
        { type: "sharing.revoke_invite.request", requestId: ID, inviteId: "0".repeat(16) },
      ];
      const impostors: Principal[] = [
        null,
        undefined,
        "Owner",
        "service:owner",
        `person:${world.personId}`,
      ];

      for (const principalId of impostors) {
        for (const request of requests) {
          const { requestId, error, ...result } = payloadOf(
            await askAs(world, principalId, request),
          );
          expect(requestId).toBe(ID);
          expect(error).toEqual(DENIED);
          // No field carries data: results are null, and the preview's flag is false.
          expect(
            Object.values(result).filter((value) => value !== null && value !== false),
          ).toEqual([]);
        }
      }

      expect(await readOverview(world)).toEqual(before);
      expect(auditActions(world)).toHaveLength(audited);
    },
  },
];

describe("owner sharing operations", () => {
  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each(CASES)("$name", async ({ run }) => {
    await run(await createWorld());
  });
});
