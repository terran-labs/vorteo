import {
  EXECUTION_CAPABILITIES,
  SHARE_ROLE_PRESET_CAPABILITIES,
  type PlaceRef,
  type ShareCapability,
  type ShareGrant,
  type ShareWorkspacePlacement,
} from "@getpaseo/protocol/sharing";
import { describe, expect, test } from "vitest";
import {
  previewMove,
  SharingPolicy,
  type MovablePlace,
  type SharingPolicyInput,
} from "./policy.js";

const NOW = new Date("2026-12-24T00:00:00.000Z");
const PAST = "2026-12-23T00:00:00.000Z";
const FUTURE = "2026-12-25T00:00:00.000Z";

const hex = (n: number) => n.toString(16).padStart(16, "0");
const ANA = `per_${hex(1)}`;
const BEN = `per_${hex(2)}`;
const CY = `per_${hex(3)}`;
const DEE = `per_${hex(4)}`;
const CREW = `grp_${hex(1)}`;

const space = (n: number): MovablePlace => ({ kind: "space", id: `spc_${hex(n)}` });
const workspace = (id: string): MovablePlace => ({ kind: "workspace", id });
const thread = (id: string): PlaceRef => ({ kind: "thread", id });
const idOf = (place: PlaceRef) => (place.kind === "root" ? null : place.id);

/*
 * root
 *  ├── TEAM
 *  │    ├── SUB ── trusted (trusted_host for Ana and Dee)
 *  │    ├── open (unset) ── thread t-open
 *  │    ├── box (sandboxed, target "box") ── thread t-box
 *  │    └── secret (private)
 *  ├── loose (unset)
 *  ├── ARCHIVED ── shelved
 *  └── LOOP_A ⇄ LOOP_B ── looped
 */
const ROOT: PlaceRef = { kind: "root" };
const TEAM = space(1);
const SUB = space(2);
const ARCHIVED = space(3);
const LOOP_A = space(4);
const LOOP_B = space(5);
const OPEN = workspace("open");
const BOX = workspace("box");
const TRUSTED = workspace("trusted");
const SECRET = workspace("secret");
const LOOSE = workspace("loose");

const VIEWER = SHARE_ROLE_PRESET_CAPABILITIES.viewer;
const EDITOR = SHARE_ROLE_PRESET_CAPABILITIES.editor;

function shareSpace(place: PlaceRef, parent: PlaceRef, archivedAt: string | null = null) {
  return {
    id: idOf(place) ?? "",
    name: "space",
    parentSpaceId: idOf(parent),
    createdAt: PAST,
    updatedAt: PAST,
    archivedAt,
  };
}

function placed(
  place: PlaceRef,
  parent: PlaceRef,
  execution: ShareWorkspacePlacement["execution"] = { mode: "unset" },
): ShareWorkspacePlacement {
  return { workspaceId: idOf(place) ?? "", spaceId: idOf(parent), execution, updatedAt: PAST };
}

interface GrantSpec {
  to: string;
  at: PlaceRef;
  caps: readonly ShareCapability[];
  by?: string;
  expiresAt?: string;
}

let grantCount = 0;
function grant({ to, at, caps, by, expiresAt }: GrantSpec): ShareGrant {
  grantCount += 1;
  return {
    id: `sgr_${hex(grantCount)}`,
    subject: to.startsWith("grp_") ? { kind: "group", id: to } : { kind: "person", id: to },
    place: at,
    capabilities: [...caps],
    preset: null,
    issuerPrincipalId: by ? `person:${by}` : "owner",
    createdAt: PAST,
    expiresAt: expiresAt ?? null,
  };
}

function person(id: string, disabledAt: string | null = null) {
  return {
    id,
    displayName: id,
    avatarUrl: null,
    identities: [],
    createdAt: PAST,
    disabledAt,
    signInsEndedAt: null,
  };
}

interface WorldOptions {
  grants: GrantSpec[];
  ready?: string[];
  alsoPrivate?: PlaceRef[];
}

function world({ grants, ready = [], alsoPrivate = [] }: WorldOptions): SharingPolicyInput {
  const threads: Record<string, string> = { "t-open": "open", "t-box": "box" };
  return {
    snapshot: {
      spaces: [
        shareSpace(TEAM, ROOT),
        shareSpace(SUB, TEAM),
        shareSpace(ARCHIVED, ROOT, PAST),
        shareSpace(LOOP_A, LOOP_B),
        shareSpace(LOOP_B, LOOP_A),
      ],
      placements: [
        placed(OPEN, TEAM),
        placed(BOX, TEAM, { mode: "sandboxed", targetId: "box" }),
        placed(TRUSTED, SUB, {
          mode: "trusted_host",
          personIds: [ANA, DEE],
          acceptedAt: PAST,
          acceptedBy: "owner",
        }),
        placed(SECRET, TEAM),
        placed(LOOSE, ROOT),
        placed(workspace("shelved"), ARCHIVED),
        placed(workspace("looped"), LOOP_A),
      ],
      privateMarks: [SECRET, ...alsoPrivate].map((place) => ({ place, markedAt: PAST })),
      grants: grants.map(grant),
      groups: [
        { id: CREW, name: "crew", memberPersonIds: [BEN], createdAt: PAST, updatedAt: PAST },
      ],
      persons: [person(ANA), person(BEN), person(CY, PAST), person(DEE)],
    },
    workspaceOfThread: (threadId) => threads[threadId] ?? null,
    parentOfThing: (thingId) => (thingId === "team-note" ? TEAM : null),
    readySandboxTargets: new Set(ready),
    now: NOW,
  };
}

const anaShares: GrantSpec = { to: ANA, at: TEAM, caps: [...VIEWER, "place.share"] };
const anaToBen: GrantSpec = { to: BEN, at: OPEN, caps: EDITOR, by: ANA };
const benToAna: GrantSpec = { to: ANA, at: TEAM, caps: [...VIEWER, "place.share"], by: BEN };
const anaToBenAtTeam: GrantSpec = { to: BEN, at: TEAM, caps: [...VIEWER, "place.share"], by: ANA };
const ownerRootsBen: GrantSpec = { to: BEN, at: TEAM, caps: ["place.read", "place.share"] };

interface AllowCase {
  name: string;
  grants: GrantSpec[];
  ready?: string[];
  who: string;
  at: PlaceRef;
  can: ShareCapability;
  expected: boolean;
}

const ALLOW_CASES: AllowCase[] = [
  {
    name: "a grant on a space reaches a thread below it",
    grants: [{ to: ANA, at: TEAM, caps: VIEWER }],
    who: ANA,
    at: thread("t-open"),
    can: "thread.read",
    expected: true,
  },
  {
    name: "a private place blocks its ancestors' grants",
    grants: [{ to: ANA, at: TEAM, caps: VIEWER }],
    who: ANA,
    at: SECRET,
    can: "place.read",
    expected: false,
  },
  {
    name: "a private place keeps its own grants",
    grants: [{ to: ANA, at: SECRET, caps: VIEWER }],
    who: ANA,
    at: SECRET,
    can: "files.read",
    expected: true,
  },
  {
    name: "a group grant reaches a member",
    grants: [{ to: CREW, at: TEAM, caps: VIEWER }],
    who: BEN,
    at: OPEN,
    can: "files.read",
    expected: true,
  },
  {
    name: "a group grant does not reach a non-member",
    grants: [{ to: CREW, at: TEAM, caps: VIEWER }],
    who: DEE,
    at: OPEN,
    can: "place.read",
    expected: false,
  },
  {
    name: "an expired grant gives nothing",
    grants: [{ to: ANA, at: TEAM, caps: VIEWER, expiresAt: PAST }],
    who: ANA,
    at: TEAM,
    can: "place.read",
    expected: false,
  },
  {
    name: "a grant that has not expired applies",
    grants: [{ to: ANA, at: TEAM, caps: VIEWER, expiresAt: FUTURE }],
    who: ANA,
    at: TEAM,
    can: "place.read",
    expected: true,
  },
  {
    name: "a disabled person holds nothing",
    grants: [{ to: CY, at: TEAM, caps: VIEWER }],
    who: CY,
    at: TEAM,
    can: "place.read",
    expected: false,
  },
  {
    name: "capabilities without place.read do not apply",
    grants: [{ to: ANA, at: OPEN, caps: ["files.read", "thread.read"] }],
    who: ANA,
    at: OPEN,
    can: "files.read",
    expected: false,
  },
  {
    name: "execution is stripped where isolation is unset",
    grants: [{ to: ANA, at: OPEN, caps: EDITOR }],
    who: ANA,
    at: OPEN,
    can: "terminal.use",
    expected: false,
  },
  {
    name: "stripping execution leaves reading intact",
    grants: [{ to: ANA, at: OPEN, caps: EDITOR }],
    who: ANA,
    at: OPEN,
    can: "files.read",
    expected: true,
  },
  {
    name: "execution is stripped while the sandbox target is not ready",
    grants: [{ to: ANA, at: BOX, caps: EDITOR }],
    who: ANA,
    at: thread("t-box"),
    can: "thread.send",
    expected: false,
  },
  {
    name: "execution is honored once the sandbox target is ready",
    grants: [{ to: ANA, at: BOX, caps: EDITOR }],
    ready: ["box"],
    who: ANA,
    at: thread("t-box"),
    can: "thread.send",
    expected: true,
  },
  {
    name: "a grant at a space does not carry execution into an unisolated workspace",
    grants: [{ to: ANA, at: TEAM, caps: EDITOR }],
    ready: ["box"],
    who: ANA,
    at: OPEN,
    can: "files.write",
    expected: false,
  },
  {
    name: "execution is stripped at a space, which runs nothing",
    grants: [{ to: ANA, at: TEAM, caps: EDITOR }],
    who: ANA,
    at: TEAM,
    can: "thread.configure",
    expected: false,
  },
  {
    name: "execution is stripped for a thing a space created",
    grants: [{ to: ANA, at: TEAM, caps: EDITOR }],
    ready: ["box"],
    who: ANA,
    at: { kind: "thing", id: "team-note" },
    can: "terminal.use",
    expected: false,
  },
  {
    name: "an untrusted sharer cannot give Host execution to a trusted person",
    grants: [
      { to: BEN, at: TRUSTED, caps: ["place.read", "place.share", "terminal.use"] },
      { to: ANA, at: TRUSTED, caps: ["place.read"] },
      { to: ANA, at: TRUSTED, caps: ["terminal.use"], by: BEN },
    ],
    who: ANA,
    at: TRUSTED,
    can: "terminal.use",
    expected: false,
  },
  {
    name: "an unknown thread resolves to nothing",
    grants: [{ to: ANA, at: thread("ghost"), caps: VIEWER }],
    who: ANA,
    at: thread("ghost"),
    can: "place.read",
    expected: false,
  },
  {
    name: "a workspace the store has not placed resolves to nothing",
    grants: [{ to: ANA, at: ROOT, caps: VIEWER }],
    who: ANA,
    at: workspace("unplaced"),
    can: "place.read",
    expected: false,
  },
  {
    name: "a workspace under an archived space resolves to nothing",
    grants: [{ to: ANA, at: workspace("shelved"), caps: VIEWER }],
    who: ANA,
    at: workspace("shelved"),
    can: "place.read",
    expected: false,
  },
  {
    name: "a workspace under a space parent cycle resolves to nothing",
    grants: [{ to: ANA, at: workspace("looped"), caps: VIEWER }],
    who: ANA,
    at: workspace("looped"),
    can: "place.read",
    expected: false,
  },
  {
    name: "a person's grant applies while the issuer holds the authority",
    grants: [anaShares, anaToBen],
    who: BEN,
    at: OPEN,
    can: "files.read",
    expected: true,
  },
  {
    name: "a person's grant gives no more than the issuer holds",
    grants: [anaShares, anaToBen],
    who: BEN,
    at: OPEN,
    can: "thing.write",
    expected: false,
  },
  {
    name: "a person's grant stops applying when the issuer's authority expires",
    grants: [{ ...anaShares, expiresAt: PAST }, anaToBen],
    who: BEN,
    at: OPEN,
    can: "place.read",
    expected: false,
  },
  {
    name: "a person's grant stops applying when the issuer no longer holds place.share",
    grants: [{ to: ANA, at: TEAM, caps: VIEWER }, anaToBen],
    who: BEN,
    at: OPEN,
    can: "place.read",
    expected: false,
  },
  {
    name: "people who grant only each other hold nothing",
    grants: [benToAna, anaToBenAtTeam],
    who: ANA,
    at: TEAM,
    can: "place.read",
    expected: false,
  },
  {
    name: "a mutual-grant cycle with an owner grant behind it still applies",
    grants: [benToAna, anaToBenAtTeam, ownerRootsBen],
    who: ANA,
    at: TEAM,
    can: "place.read",
    expected: true,
  },
  {
    name: "an owner-rooted cycle gives only what the rooted issuer holds",
    grants: [benToAna, anaToBenAtTeam, ownerRootsBen],
    who: BEN,
    at: TEAM,
    can: "files.read",
    expected: false,
  },
];

describe("sharing policy", () => {
  test.each(ALLOW_CASES)("$name", ({ grants, ready, who, at, can, expected }) => {
    const policy = new SharingPolicy(world({ grants, ready }));
    expect(policy.allows({ personId: who, place: at, capability: can })).toBe(expected);
  });

  test("a trusted-host workspace honors execution only for the people it names", () => {
    const policy = new SharingPolicy(
      world({
        grants: [
          { to: ANA, at: TEAM, caps: EDITOR },
          { to: CREW, at: TEAM, caps: EDITOR },
        ],
      }),
    );
    const canWrite = (personId: string) =>
      policy.allows({ personId, place: TRUSTED, capability: "files.write" });

    expect(canWrite(ANA)).toBe(true);
    expect(canWrite(BEN)).toBe(false);
    expect(policy.effectiveCapabilities({ personId: BEN, place: TRUSTED })).toEqual(
      EDITOR.filter((capability) => !EXECUTION_CAPABILITIES.includes(capability)),
    );
    expect(policy.effectiveCapabilities({ personId: DEE, place: TRUSTED })).toEqual([]);
  });

  test("the order of evaluation does not change the outcome of a grant cycle", () => {
    const policy = new SharingPolicy(world({ grants: [benToAna, anaToBenAtTeam, ownerRootsBen] }));
    const benFirst = policy.effectiveCapabilities({ personId: BEN, place: OPEN });
    const anaThen = policy.effectiveCapabilities({ personId: ANA, place: OPEN });
    const fresh = new SharingPolicy(world({ grants: [ownerRootsBen, anaToBenAtTeam, benToAna] }));
    expect(fresh.effectiveCapabilities({ personId: ANA, place: OPEN })).toEqual(anaThen);
    expect(fresh.effectiveCapabilities({ personId: BEN, place: OPEN })).toEqual(benFirst);
    expect(anaThen).toEqual(["place.read", "place.share"]);
  });

  test("issuing needs place.share and every capability, without the execution stripping", () => {
    const policy = new SharingPolicy(
      world({ grants: [{ to: ANA, at: TEAM, caps: [...EDITOR, "place.share"] }, anaShares] }),
    );
    const issue = (issuerPrincipalId: string, place: PlaceRef, capabilities: ShareCapability[]) =>
      policy.canIssueGrant({ issuerPrincipalId, place, capabilities });

    expect(policy.allows({ personId: ANA, place: OPEN, capability: "files.write" })).toBe(false);
    expect(issue(`person:${ANA}`, TEAM, ["place.read", "files.write"])).toBe(true);
    expect(issue(`person:${ANA}`, OPEN, ["place.read", "files.write"])).toBe(false);
    expect(issue(`person:${ANA}`, TRUSTED, ["place.read", "files.write"])).toBe(true);
    expect(issue(`person:${ANA}`, OPEN, ["place.read", "files.read"])).toBe(true);
    expect(issue(`person:${ANA}`, OPEN, ["place.read", "thing.wipe"])).toBe(false);
    expect(issue(`person:${ANA}`, SECRET, ["place.read"])).toBe(false);
    expect(issue(`person:${DEE}`, OPEN, ["place.read"])).toBe(false);
    for (const impostor of ["service:lanes", "service:owner", "Owner", `Person:${ANA}`]) {
      expect(issue(impostor, OPEN, ["place.read"])).toBe(false);
    }
    expect(issue("owner", SECRET, ["place.read"])).toBe(true);
    expect(issue("owner", workspace("looped"), ["place.read"])).toBe(false);
  });

  test("a person's tree starts at the topmost places they can read", () => {
    const policy = new SharingPolicy(
      world({
        grants: [
          { to: ANA, at: SUB, caps: VIEWER },
          { to: ANA, at: TRUSTED, caps: EDITOR },
          { to: ANA, at: thread("t-open"), caps: VIEWER },
          { to: ANA, at: workspace("looped"), caps: VIEWER },
          { to: CREW, at: TEAM, caps: VIEWER },
          { to: BEN, at: SECRET, caps: VIEWER },
        ],
      }),
    );
    expect(policy.visibleRoots(ANA)).toEqual([SUB, thread("t-open")]);
    expect(policy.visibleRoots(BEN)).toEqual([TEAM]);
    expect(policy.visibleRoots(DEE)).toEqual([]);

    const underPrivateSpace = new SharingPolicy(
      world({
        grants: [
          { to: ANA, at: ROOT, caps: VIEWER },
          { to: ANA, at: TRUSTED, caps: VIEWER },
        ],
        alsoPrivate: [SUB],
      }),
    );
    expect(underPrivateSpace.visibleRoots(ANA)).toEqual([ROOT, TRUSTED]);
  });

  test("previewing a move reports what each person gains and loses", () => {
    const input = world({
      grants: [
        { to: ANA, at: TEAM, caps: VIEWER },
        { to: BEN, at: OPEN, caps: ["place.read"] },
        { to: BEN, at: thread("t-open"), caps: ["place.read", "thread.read"] },
      ],
    });

    expect(previewMove({ ...input, move: { moved: LOOSE, toSpaceId: idOf(TEAM) } })).toEqual({
      status: "ok",
      vouchingChanges: [],
      changes: [{ personId: ANA, place: LOOSE, gained: [...VIEWER], lost: [] }],
    });
    expect(previewMove({ ...input, move: { moved: OPEN, toSpaceId: null } })).toEqual({
      status: "ok",
      vouchingChanges: [],
      changes: [
        { personId: ANA, place: OPEN, gained: [], lost: [...VIEWER] },
        { personId: ANA, place: thread("t-open"), gained: [], lost: [...VIEWER] },
      ],
    });
    const latent: ShareCapability[] = ["place.read", "files.write", "terminal.use", "place.share"];
    const hidden = world({ grants: [{ to: ANA, at: TEAM, caps: latent }] });
    expect(previewMove({ ...hidden, move: { moved: LOOSE, toSpaceId: idOf(TEAM) } })).toEqual({
      status: "ok",
      vouchingChanges: [],
      changes: [{ personId: ANA, place: LOOSE, gained: latent, lost: [] }],
    });
    // Ana keeps `terminal.use` on paper, but only through Ben, whom the workspace does
    // not trust with the Host, so she can no longer use it there.
    const trustPath = world({
      grants: [
        { to: ANA, at: TEAM, caps: ["place.read", "terminal.use"] },
        { to: BEN, at: SUB, caps: ["place.read", "place.share", "terminal.use"] },
        { to: ANA, at: SUB, caps: ["place.read", "terminal.use"], by: BEN },
      ],
    });
    expect(previewMove({ ...trustPath, move: { moved: SUB, toSpaceId: null } })).toEqual({
      status: "ok",
      // At the space nothing is usable either way, but her terminal now rests on Ben alone.
      vouchingChanges: [{ personId: ANA, place: SUB, capabilities: ["terminal.use"] }],
      changes: [{ personId: ANA, place: TRUSTED, gained: [], lost: ["terminal.use"] }],
    });
    // Ben holds `terminal.use` before and after, and can use it in neither case, so no
    // capability changes. But it stops resting on Ana and starts resting on Dee, which
    // decides whether trusting Ben with the Host later hands him a terminal.
    const sharer: ShareCapability[] = ["place.read", "terminal.use", "place.share"];
    const revouched = world({
      grants: [
        { to: ANA, at: TEAM, caps: sharer },
        { to: BEN, at: TEAM, caps: ["place.read", "terminal.use"], by: ANA },
        { to: DEE, at: SUB, caps: sharer },
        { to: BEN, at: SUB, caps: ["place.read", "terminal.use"], by: DEE },
      ],
      alsoPrivate: [SUB],
    });
    expect(previewMove({ ...revouched, move: { moved: OPEN, toSpaceId: idOf(SUB) } })).toEqual({
      status: "ok",
      changes: [
        { personId: ANA, place: OPEN, gained: [], lost: sharer },
        { personId: DEE, place: OPEN, gained: sharer, lost: [] },
      ],
      vouchingChanges: [{ personId: BEN, place: OPEN, capabilities: ["terminal.use"] }],
    });
    expect(previewMove({ ...input, move: { moved: TEAM, toSpaceId: idOf(SUB) } })).toEqual({
      status: "refused",
      reason: "cycle",
    });
    expect(previewMove({ ...input, move: { moved: LOOSE, toSpaceId: idOf(ARCHIVED) } })).toEqual({
      status: "refused",
      reason: "place_not_found",
    });
  });
});
