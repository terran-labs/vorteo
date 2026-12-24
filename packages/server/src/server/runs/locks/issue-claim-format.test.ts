import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { createGitClaimStore } from "../../factory/lean/machines/claim-git.js";
import {
  createMachineLeasePort,
  createUnsignedHostLeasePort,
  type ClaimRefStore,
  type MachineClaimOptions,
} from "../../factory/lean/machines/claims.js";

/**
 * Live issue claims on GitHub must keep verifying across an upgrade and a rollback. The expected
 * text here was captured from the claim code before its lock logic was shared with the graph
 * engine. If this fails, the code is wrong, not the expectation.
 */
const base = "a".repeat(40);
const work = "b".repeat(40);
const start = Date.parse("2026-11-27T12:00:00Z");
const FIRST_EXPIRY = 1795788000;
const RENEWED_EXPIRY = 1795788060;

/** Stands in for a real signature: 64 bytes that depend on every byte signed. */
const seal = (bytes: Uint8Array) => createHash("sha512").update(bytes).digest("base64");

function fixture() {
  let now = start;
  let head: string | null = null;
  let writes = 0;
  const bodies = new Map<number, { revision: string; body: string }>();
  const signed: string[] = [];
  const refs: ClaimRefStore = {
    read: async (issue) => bodies.get(issue) ?? null,
    async compareAndSwap(issue, expected, body) {
      if ((bodies.get(issue)?.revision ?? null) !== expected || body === null) return false;
      bodies.set(issue, { revision: String(++writes), body });
      return true;
    },
    async compareAndSwapWork(issue, expected, body, update) {
      await update.authorize();
      if (head !== update.expectedHead || !(await refs.compareAndSwap(issue, expected, body)))
        return false;
      head = update.head;
      return true;
    },
  };
  const options: MachineClaimOptions = {
    repository: "Owner/Repo",
    installation: "host_a",
    refs,
    now: () => new Date(now),
    sign(payload) {
      signed.push(Buffer.from(payload).toString("utf8"));
      return seal(payload);
    },
    verify: (_holder, payload, signature) => seal(payload) === signature,
    prepare: async () => ({ brief: "Issue brief", checkedHeadSha: null, workBase: base }),
    readWorkHead: async () => head,
    async ensureWorkBranch() {
      head ??= base;
    },
    pushSavedWork: async () => work,
    isPrimary: () => true,
  };
  return {
    options,
    signed,
    advance(ms: number) {
      now += ms;
    },
    stored() {
      const { revision, body } = bodies.get(3)!;
      const { nonce, generation } = JSON.parse(body).record;
      return { revision, body, nonce, generation };
    },
  };
}

it("signs and stores an issue claim exactly as before", async () => {
  const f = fixture();
  const port = createMachineLeasePort(f.options);

  function expectStored(expiresAt: number, released: boolean, submission: string | null) {
    const { body, nonce, generation } = f.stored();
    const bytes = `["vorteo/factory/claim/v1","owner/repo",3,"host_a","${generation}","${nonce}",${expiresAt},${released},${submission ? `["${submission}","codex"]` : "null"}]`;
    expect(f.signed.at(-1)).toBe(bytes);
    const saved = submission ? `{"head":"${submission}","builderProviderType":"codex"}` : "null";
    expect(body).toBe(
      `{"record":{"version":1,"installation":"host_a","generation":"${generation}","nonce":"${nonce}","expiresAt":${expiresAt},"released":${released},"submission":${saved}},"signature":"${seal(Buffer.from(bytes))}"}`,
    );
    return generation;
  }

  await port.acquire(3);
  const generation = expectStored(FIRST_EXPIRY, false, null);
  f.advance(60_000);
  await port.renew(3);
  expect(expectStored(RENEWED_EXPIRY, false, null)).toBe(generation);
  await port.publishWork({
    issue: 3,
    claimRevision: f.stored().revision,
    claimGeneration: generation,
    expectedHead: base,
    head: work,
    builderProviderType: "codex",
    authorize: async () => {},
  });
  expect(expectStored(RENEWED_EXPIRY, false, work)).toBe(generation);
  await port.release(3, "done");
  expect(expectStored(RENEWED_EXPIRY, true, null)).toBe(generation);
});

it("stores an unsigned Host issue claim exactly as before", async () => {
  const f = fixture();
  const port = createUnsignedHostLeasePort({ ...f.options, verifyWorkBase: async () => true });

  function expectStored(expiresAt: number, released: boolean, workFields: string) {
    const { body, nonce, generation } = f.stored();
    expect(body).toBe(
      `{"kind":"unsigned-host","repository":"owner/repo","issue":3,"record":{"version":1,"installation":"host_a","generation":"${generation}",${workFields}"nonce":"${nonce}","expiresAt":${expiresAt},"released":${released},"submission":null}}`,
    );
    return generation;
  }

  await port.acquire(3);
  const generation = expectStored(FIRST_EXPIRY, false, `"workBase":"${base}",`);
  f.advance(60_000);
  await port.publishWork({
    issue: 3,
    claimRevision: f.stored().revision,
    claimGeneration: generation,
    expectedHead: base,
    head: work,
    builderProviderType: "codex",
    authorize: async () => {},
  });
  const published = `"workBase":"${base}","publishedHead":"${work}",`;
  expectStored(FIRST_EXPIRY, false, published);
  await port.renew(3);
  expect(expectStored(RENEWED_EXPIRY, false, published)).toBe(generation);
  await port.release(3, "done");
  expect(expectStored(RENEWED_EXPIRY, true, "")).toBe(generation);
});

it("keeps the Git refs and the stored object of an issue claim", async () => {
  const directory = mkdtempSync(join(tmpdir(), "vorteo-claim-format-"));
  const remote = join(directory, "remote");
  const local = join(directory, "local");
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  try {
    git("init", "--quiet", "--bare", remote);
    git("init", "--quiet", "--bare", local);
    git("-C", local, "remote", "add", "origin", remote);
    const claims = createGitClaimStore({
      cwd: local,
      repository: "test/factory",
      localRemote: remote,
      chargeMutation: async () => {},
    });
    await claims.compareAndSwap(3, null, "claim");
    const { revision } = (await claims.read(3))!;
    await claims.compareAndSwapWork!(3, revision, "claim and work", {
      expectedHead: null,
      head: revision,
      authorize: async () => {},
    });
    expect(git("-C", remote, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(
      [
        "refs/heads/factory/issue-3 4ec2d099106122d396ac587f695e70bea0046136",
        "refs/vorteo/claims/3 3e3bd3ee9c4105ecce32643286252dba8faddb17",
      ].join("\n"),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  // Git is slow to start on a busy machine.
}, 60_000);
