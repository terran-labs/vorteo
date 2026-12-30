import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { Person, ShareInvite } from "@getpaseo/protocol/sharing";
import {
  SharingStore,
  type IssuingAuthority,
  type NewGrant,
  type NewInvite,
  type SharingSnapshotRead,
  type SignInIdentity,
} from "./sharing-store.js";

const OWNER: IssuingAuthority = { principalId: "owner", canIssue: () => true };
const WORKSPACE = { kind: "workspace", id: "ws-1" } as const;

function signIn(overrides: Partial<SignInIdentity> = {}): SignInIdentity {
  return {
    provider: "google",
    issuer: "https://accounts.google.com",
    subject: "subject-1",
    email: "Ada@Example.com",
    emailVerified: true,
    displayName: "Ada",
    avatarUrl: null,
    ...overrides,
  };
}

function inviteInput(overrides: Partial<NewInvite> = {}): NewInvite {
  return {
    place: WORKSPACE,
    capabilities: ["thread.read", "place.read", "place.read"],
    preset: null,
    groupId: null,
    emailAllowlist: null,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    maxUses: 1,
    ...overrides,
  };
}

/** People exist only through invitations, so tests admit them the same way. */
async function admit(sharing: SharingStore, identity: SignInIdentity = signIn()): Promise<Person> {
  const { token } = await sharing.createInvite(inviteInput(), OWNER);
  return (await sharing.redeemInvite(token, identity)).person;
}

interface Attempt {
  token: string;
  identity?: SignInIdentity;
  clockSkewMs?: number;
}

interface RefusalCase {
  name: string;
  invite?: Partial<NewInvite>;
  arrange(sharing: SharingStore, token: string, invite: ShareInvite): Promise<Attempt>;
}

const REFUSALS: RefusalCase[] = [
  {
    name: "a wrong secret",
    arrange: async (_sharing, token) => ({ token: `${token.slice(0, -4)}AAAA` }),
  },
  {
    name: "an unknown invitation",
    arrange: async (_sharing, token) => ({
      token: `pvsi.0000000000000000.${token.split(".")[2]}`,
    }),
  },
  { name: "a malformed token", arrange: async () => ({ token: "pvsi.nope" }) },
  {
    name: "a revoked invitation",
    arrange: async (sharing, token, invite) => {
      await sharing.revokeInvite(invite.id, "owner");
      return { token };
    },
  },
  {
    name: "an expired invitation",
    arrange: async (_sharing, token) => ({ token, clockSkewMs: 120_000 }),
  },
  {
    name: "an exhausted invitation",
    arrange: async (sharing, token) => {
      await sharing.redeemInvite(token, signIn({ subject: "someone-else" }));
      return { token };
    },
  },
  {
    name: "an unverified email",
    arrange: async (_sharing, token) => ({ token, identity: signIn({ emailVerified: false }) }),
  },
  {
    name: "an email outside the allowlist",
    invite: { emailAllowlist: ["grace@example.com"] },
    arrange: async (_sharing, token) => ({ token }),
  },
  {
    name: "a disabled person",
    arrange: async (sharing, token) => {
      const person = await admit(sharing);
      await sharing.disablePerson(person.id, "owner");
      return { token };
    },
  },
];

interface HostileInput {
  name: string;
  run(sharing: SharingStore, dir: string): Promise<void>;
}

const HOSTILE_INPUTS: HostileInput[] = [
  {
    name: "a token that is not a string, or is enormous, is refused like any other",
    run: async (sharing) => {
      const fromWire = JSON.parse('{"token":123}');
      for (const token of [fromWire.token, `pvsi.${"a".repeat(200_000)}`])
        await expect(sharing.redeemInvite(token, signIn())).rejects.toMatchObject({
          code: "invite_refused",
        });
    },
  },
  {
    name: "a lookalike letter never satisfies an email allowlist",
    run: async (sharing) => {
      const kelvin = "\u212Aate@example.com";
      await expect(
        sharing.createInvite(inviteInput({ emailAllowlist: [kelvin] }), OWNER),
      ).rejects.toMatchObject({ code: "invalid_input" });
      const { token } = await sharing.createInvite(
        inviteInput({ emailAllowlist: ["kate@example.com"] }),
        OWNER,
      );
      await expect(sharing.redeemInvite(token, signIn({ email: kelvin }))).rejects.toMatchObject({
        code: "invite_refused",
      });
    },
  },
  {
    name: "invisible characters are stripped from a name, and an empty name becomes the email",
    run: async (sharing) => {
      const ada = await admit(
        sharing,
        signIn({ displayName: "\u202EA\u2028d\u2029a\u0000\u200B" }),
      );
      expect(ada.displayName).toBe("Ada");
      // 121 UTF-16 units: the cut must drop the whole last emoji, not half of it.
      const long = signIn({ displayName: `a${"\u{1F600}".repeat(60)}` });
      expect((await sharing.recordSignIn(long))?.displayName).toBe(`a${"\u{1F600}".repeat(59)}`);
      const blank = signIn({ displayName: "\u200B\u0000 \u202E" });
      expect((await sharing.recordSignIn(blank))?.displayName).toBe(blank.email);
    },
  },
  {
    name: "an issuer that only resembles a known one is refused, not normalized",
    run: async (sharing) => {
      const { token } = await sharing.createInvite(inviteInput({ maxUses: 5 }), OWNER);
      for (const issuer of [
        "http://accounts.google.com",
        "https://accounts.google.com.",
        "https://xn--ccounts-8nf.google.com",
        "https://\u0430ccounts.google.com",
      ])
        await expect(sharing.redeemInvite(token, signIn({ issuer }))).rejects.toMatchObject({
          code: "invalid_input",
        });
      expect((await sharing.snapshot()).snapshot.persons).toEqual([]);
    },
  },
  {
    name: "repeating a grant replaces it, and one sharer's grants are capped",
    run: async (sharing) => {
      const ada = await admit(sharing);
      const asAda: IssuingAuthority = { principalId: `person:${ada.id}`, canIssue: () => true };
      const grantAt = (threadId: string, capabilities: NewGrant["capabilities"]) =>
        sharing.addGrant(
          {
            subject: { kind: "person", id: ada.id },
            place: { kind: "thread", id: threadId },
            capabilities,
            preset: null,
            expiresAt: null,
          },
          asAda,
        );
      const first = await grantAt("thread-0", ["place.read", "thread.read"]);
      for (let repeat = 0; repeat < 3; repeat += 1)
        await expect(grantAt("thread-0", ["place.read"])).resolves.toMatchObject({
          id: first.id,
          capabilities: ["place.read"],
        });
      const issuedByAda = async () =>
        (await sharing.snapshot()).snapshot.grants.filter(
          (grant) => grant.issuerPrincipalId === asAda.principalId,
        ).length;
      expect(await issuedByAda()).toBe(1);

      for (let thread = 1; thread < 100; thread += 1)
        await grantAt(`thread-${thread}`, ["place.read"]);
      await expect(grantAt("thread-100", ["place.read"])).rejects.toMatchObject({
        code: "limit_reached",
      });
      expect(await issuedByAda()).toBe(100);
    },
  },
  {
    name: "a write refuses when another writer changed the file underneath it",
    run: async (sharing, dir) => {
      const ada = await admit(sharing);
      const file = join(dir, "sharing", "sharing.json");
      // The check runs inside the transaction, so this lands exactly mid-write.
      const otherWriter = `${readFileSync(file, "utf8")}\n`;
      const interrupted: IssuingAuthority = {
        principalId: "owner",
        canIssue: () => {
          writeFileSync(file, otherWriter);
          return true;
        },
      };
      await expect(
        sharing.addGrant(
          {
            subject: { kind: "person", id: ada.id },
            place: { kind: "root" },
            capabilities: ["place.read"],
            preset: null,
            expiresAt: null,
          },
          interrupted,
        ),
      ).rejects.toMatchObject({ code: "concurrent_write" });
      expect(readFileSync(file, "utf8")).toBe(otherWriter);
    },
  },
  {
    name: "an avatar is kept only when it is an https URL",
    run: async (sharing) => {
      const ada = await admit(sharing, signIn({ avatarUrl: "https://example.com/a.png" }));
      expect(ada.avatarUrl).toBe("https://example.com/a.png");
      for (const avatarUrl of ["javascript:alert(1)", "http://example.com/a.png", "a.png"])
        await expect(sharing.recordSignIn(signIn({ avatarUrl }))).resolves.toMatchObject({
          avatarUrl: null,
        });
    },
  },
  {
    name: "a store file that cannot be opened admits nobody and refuses writes",
    run: async (sharing, dir) => {
      const isEnforced = process.platform !== "win32" && process.getuid?.() !== 0;
      if (!isEnforced) return;
      await admit(sharing);
      const file = join(dir, "sharing", "sharing.json");
      chmodSync(file, 0o000);
      // A fresh instance has to open the file; one that already read it may keep its copy.
      const reopened = new SharingStore(dir);
      try {
        await expect(reopened.snapshot()).resolves.toMatchObject({
          readable: false,
          snapshot: { persons: [], grants: [] },
        });
        await expect(
          reopened.createSpace({ name: "Shared", parentSpaceId: null }, "owner"),
        ).rejects.toMatchObject({ code: "store_unreadable" });
      } finally {
        chmodSync(file, 0o600);
      }
    },
  },
];

describe("sharing store", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  function store() {
    const dir = mkdtempSync(join(tmpdir(), "sharing-store-"));
    dirs.push(dir);
    return { dir, sharing: new SharingStore(dir) };
  }

  test("redeeming an invitation admits the person once, however often it is redeemed", async () => {
    const { dir, sharing } = store();
    const group = await sharing.createGroup({ name: "Reviewers", memberPersonIds: [] }, "owner");
    const { invite, token } = await sharing.createInvite(
      inviteInput({ groupId: group.id, emailAllowlist: [" ADA@example.com "], maxUses: 2 }),
      OWNER,
    );
    expect(token).toMatch(/^pvsi\.[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/);

    const first = await sharing.redeemInvite(token, signIn());
    expect(first.grant).toMatchObject({
      subject: { kind: "person", id: first.person.id },
      place: WORKSPACE,
      capabilities: ["place.read", "thread.read"],
      issuerPrincipalId: "owner",
    });

    const second = await sharing.redeemInvite(token, signIn({ displayName: "Ada L." }));
    expect(second.grant).toBeNull();
    expect(second.person).toMatchObject({ id: first.person.id, displayName: "Ada L." });

    const { snapshot } = await sharing.snapshot();
    expect(snapshot.persons).toHaveLength(1);
    expect(snapshot.grants).toHaveLength(1);
    expect(snapshot.groups[0].memberPersonIds).toEqual([first.person.id]);
    await expect(sharing.listInvites()).resolves.toMatchObject([{ id: invite.id, uses: 1 }]);

    // Neither file can be used to rebuild the token, and the audit log names no email.
    const secret = token.split(".")[2];
    const stored = readFileSync(join(dir, "sharing", "sharing.json"), "utf8");
    const audit = readFileSync(join(dir, "sharing", "audit.jsonl"), "utf8");
    expect(stored).not.toContain(secret);
    expect(audit).not.toContain(secret);
    expect(audit.toLowerCase()).not.toContain("example.com");
    expect(
      audit
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).action),
    ).toEqual(["group.create", "invite.create", "invite.redeem", "person.update"]);
  });

  test.each(REFUSALS)("refuses $name with the one invitation error", async (refusal) => {
    const { sharing } = store();
    const { invite, token } = await sharing.createInvite(inviteInput(refusal.invite), OWNER);
    const attempt = await refusal.arrange(sharing, token, invite);
    const grantsBefore = (await sharing.snapshot()).snapshot.grants.length;

    const realNow = Date.now;
    Date.now = () => realNow() + (attempt.clockSkewMs ?? 0);
    try {
      await expect(
        sharing.redeemInvite(attempt.token, attempt.identity ?? signIn()),
      ).rejects.toMatchObject({
        code: "invite_refused",
        message: "This invitation cannot be used",
      });
    } finally {
      Date.now = realNow;
    }
    expect((await sharing.snapshot()).snapshot.grants).toHaveLength(grantsBefore);
  });

  test("a sign-in nobody invited creates no person and writes nothing", async () => {
    const { dir, sharing } = store();
    await expect(sharing.recordSignIn(signIn())).resolves.toBeNull();
    expect(existsSync(join(dir, "sharing", "sharing.json"))).toBe(false);
    expect(existsSync(join(dir, "sharing", "audit.jsonl"))).toBe(false);

    const ada = await admit(sharing);
    const audit = join(dir, "sharing", "audit.jsonl");
    const auditBefore = readFileSync(audit, "utf8");
    await expect(
      sharing.recordSignIn(signIn({ subject: "subject-2", emailVerified: false })),
    ).rejects.toMatchObject({ code: "unverified_email" });
    // The same verified email under another subject is not Ada, and not anyone.
    await expect(sharing.recordSignIn(signIn({ subject: "subject-2" }))).resolves.toBeNull();
    await expect(
      sharing.findPerson({ issuer: "https://accounts.google.com", subject: "Ada@Example.com" }),
    ).resolves.toBeNull();
    expect(readFileSync(audit, "utf8")).toBe(auditBefore);

    await expect(sharing.recordSignIn(signIn({ email: "ada@new.example" }))).resolves.toMatchObject(
      { id: ada.id, identities: [{ email: "ada@new.example" }] },
    );
    expect((await sharing.snapshot()).snapshot.persons).toHaveLength(1);
  });

  test("one issuer spelled differently is still the same, disabled person", async () => {
    const { dir, sharing } = store();
    const ada = await admit(sharing);
    await sharing.disablePerson(ada.id, "owner");
    const { token } = await sharing.createInvite(inviteInput({ maxUses: 5 }), OWNER);
    for (const issuer of ["accounts.google.com", "HTTPS://Accounts.Google.com/"]) {
      await expect(sharing.redeemInvite(token, signIn({ issuer }))).rejects.toMatchObject({
        code: "invite_refused",
      });
      await expect(sharing.findPerson({ issuer, subject: "subject-1" })).resolves.toMatchObject({
        id: ada.id,
      });
    }
    expect((await sharing.snapshot()).snapshot.persons).toHaveLength(1);

    // A file holding the same identity twice under two spellings is not merged.
    const file = join(dir, "sharing", "sharing.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    const twin = structuredClone(stored.persons[0]);
    twin.id = "per_00000000000000aa";
    twin.identities[0].issuer = "accounts.google.com";
    twin.disabledAt = null;
    stored.persons.push(twin);
    writeFileSync(file, JSON.stringify(stored));
    await expect(new SharingStore(dir).snapshot()).resolves.toMatchObject({ readable: false });
  });

  test("a sharer cannot rewrite a grant somebody else issued", async () => {
    const { sharing } = store();
    const ada = await admit(sharing);
    const grace = await admit(sharing, signIn({ subject: "subject-2" }));
    const asAda: IssuingAuthority = { principalId: `person:${ada.id}`, canIssue: () => true };
    const ownerGrant = (await sharing.snapshot()).snapshot.grants.find(
      (grant) => grant.subject.id === grace.id,
    );
    if (!ownerGrant) throw new Error("the invitation should have granted Grace access");

    await expect(
      sharing.setGrantCapabilities(
        ownerGrant.id,
        { capabilities: ["place.read"], preset: null },
        asAda,
      ),
    ).rejects.toMatchObject({ code: "not_authorized" });
    expect((await sharing.snapshot()).snapshot.grants).toContainEqual(ownerGrant);

    const adaGrant = await sharing.addGrant(
      {
        subject: { kind: "person", id: grace.id },
        place: WORKSPACE,
        capabilities: ["place.read", "files.read"],
        preset: null,
        expiresAt: null,
      },
      asAda,
    );
    await expect(
      sharing.setGrantCapabilities(
        adaGrant.id,
        { capabilities: ["place.read"], preset: null },
        asAda,
      ),
    ).resolves.toMatchObject({
      capabilities: ["place.read"],
      issuerPrincipalId: asAda.principalId,
    });
  });

  test("a second instance never writes from a stale read", async () => {
    const { dir, sharing: first } = store();
    const ada = await admit(first);
    const second = new SharingStore(dir);
    await second.snapshot();
    await first.disablePerson(ada.id, "owner");

    await second.createSpace({ name: "Shared", parentSpaceId: null }, "owner");
    const { snapshot } = await first.snapshot();
    expect(snapshot.spaces).toHaveLength(1);
    expect(snapshot.persons).toMatchObject([{ id: ada.id, disabledAt: expect.any(String) }]);
  });

  test("an unchanged store hands out one frozen snapshot, and a new one after a change", async () => {
    const { sharing } = store();
    const ada = await admit(sharing);
    const before = await sharing.snapshot();
    expect(await sharing.snapshot()).toBe(before);
    expect(Object.isFrozen(before.snapshot.persons[0].identities[0])).toBe(true);

    // A call that changes nothing keeps the same object.
    await sharing.enablePerson(ada.id, "owner");
    expect(await sharing.snapshot()).toBe(before);

    await sharing.disablePerson(ada.id, "owner");
    const after = await sharing.snapshot();
    expect(after.snapshot).not.toBe(before.snapshot);
    expect(before.snapshot.persons[0].disabledAt).toBeNull();
    expect(after.snapshot.persons[0].disabledAt).toEqual(expect.any(String));
  });

  test("listeners hear each commit and each changed re-read, and cannot break a write", async () => {
    const { dir, sharing } = store();
    const heard: SharingSnapshotRead[] = [];
    const failures: unknown[] = [];
    sharing.onChange(
      () => {
        throw new Error("listener failed");
      },
      (error) => failures.push(error),
    );
    const unsubscribe = sharing.onChange((current) => heard.push(current));

    const ada = await admit(sharing);
    // The first read of the missing file, the invitation, then its redemption.
    expect(heard).toHaveLength(3);
    expect(failures).toHaveLength(3);
    expect(heard[2].snapshot.persons).toMatchObject([{ id: ada.id }]);
    expect(await sharing.snapshot()).toBe(heard[2]);
    expect(heard).toHaveLength(3);

    // Another handle's write is announced by the read that notices the file changed.
    await new SharingStore(dir).disablePerson(ada.id, "owner");
    const reread = await sharing.snapshot();
    expect(heard).toHaveLength(4);
    expect(heard[3]).toBe(reread);
    expect(reread.snapshot.persons[0].disabledAt).toEqual(expect.any(String));

    unsubscribe();
    await sharing.enablePerson(ada.id, "owner");
    expect(heard).toHaveLength(4);
  });

  test.each(HOSTILE_INPUTS)("$name", async ({ run }) => {
    const { dir, sharing } = store();
    await run(sharing, dir);
  });

  test("an unreadable store admits nobody and is never overwritten", async () => {
    for (const damaged of ["{ not json", JSON.stringify({ version: 2, persons: [] })]) {
      const { dir, sharing: first } = store();
      const { token } = await first.createInvite(inviteInput(), OWNER);
      await first.redeemInvite(token, signIn());
      const file = join(dir, "sharing", "sharing.json");
      writeFileSync(file, damaged);

      const reopened = new SharingStore(dir);
      await expect(reopened.snapshot()).resolves.toMatchObject({
        readable: false,
        snapshot: { persons: [], grants: [], placements: [] },
      });
      await expect(reopened.findPerson(signIn())).resolves.toBeNull();
      await expect(reopened.listInvites()).resolves.toEqual([]);
      await expect(reopened.recordSignIn(signIn())).rejects.toMatchObject({
        code: "store_unreadable",
      });
      await expect(reopened.redeemInvite(token, signIn())).rejects.toMatchObject({
        code: "store_unreadable",
      });
      expect(readFileSync(file, "utf8")).toBe(damaged);
    }
  });

  test.skipIf(process.platform === "win32")("keeps its files private", async () => {
    const { dir, sharing } = store();
    await sharing.createSpace({ name: "Shared", parentSpaceId: null }, "owner");
    const mode = (name: string) => statSync(join(dir, name)).mode & 0o777;
    expect(mode("sharing")).toBe(0o700);
    expect(mode("sharing/sharing.json")).toBe(0o600);
    expect(mode("sharing/audit.jsonl")).toBe(0o600);
  });

  test("only the owner sets execution, and trusted_host names known people", async () => {
    const { sharing } = store();
    const ada = await admit(sharing);
    await expect(
      sharing.setWorkspaceExecution(
        WORKSPACE.id,
        { mode: "sandboxed", targetId: "box-1" },
        `person:${ada.id}`,
      ),
    ).rejects.toMatchObject({ code: "not_authorized" });
    await expect(
      sharing.setWorkspaceExecution(
        WORKSPACE.id,
        { mode: "trusted_host", personIds: [ada.id, "per_00000000000000aa"] },
        "owner",
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    // A refused choice records nothing, so the workspace stays unreachable.
    expect((await sharing.snapshot()).snapshot.placements).toEqual([]);

    await expect(
      sharing.setWorkspaceExecution(
        WORKSPACE.id,
        { mode: "trusted_host", personIds: [ada.id, ada.id] },
        "owner",
      ),
    ).resolves.toMatchObject({
      execution: { mode: "trusted_host", personIds: [ada.id], acceptedBy: "owner" },
    });
  });

  test("a space cannot move into itself, a descendant or an archived space", async () => {
    const { sharing } = store();
    const top = await sharing.createSpace({ name: "Top", parentSpaceId: null }, "owner");
    const middle = await sharing.createSpace({ name: "Middle", parentSpaceId: top.id }, "owner");
    const leaf = await sharing.createSpace({ name: "Leaf", parentSpaceId: middle.id }, "owner");
    for (const target of [top.id, leaf.id])
      await expect(sharing.moveSpace(top.id, target, "owner")).rejects.toMatchObject({
        code: "space_cycle",
      });

    const attic = await sharing.createSpace({ name: "Attic", parentSpaceId: null }, "owner");
    await sharing.archiveSpace(attic.id, "owner");
    await expect(sharing.moveSpace(leaf.id, attic.id, "owner")).rejects.toMatchObject({
      code: "space_archived",
    });
    await expect(sharing.moveSpace(leaf.id, null, "owner")).resolves.toMatchObject({
      parentSpaceId: null,
    });
  });
});
