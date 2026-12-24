import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import * as privateFiles from "../../../private-files.js";
import { createLeanGitHubClient } from "../github-client.js";
import {
  createDurableGitHubWriteBudget,
  createGitHubWriteBudget,
  readGitHubWriteMachineCount,
} from "../github-write-budget.js";
import { createGitClaimStore } from "./claim-git.js";
import { createClosedClaimCleanup } from "./claim-cleanup.js";
import {
  CLAIM_TTL_MS,
  createMachineLeasePort,
  createUnsignedHostLeasePort,
  type ClaimRefStore,
} from "./claims.js";

const base = "a".repeat(40);
const work = "b".repeat(40);
const provider = "codex";

function fixture(enrolled = true) {
  let now = Date.parse("2026-11-27T12:00:00Z");
  let head: string | null = null;
  const bodies = new Map<number, { revision: string; body: string }>();
  const keys = {
    host_a: generateKeyPairSync("ed25519"),
    host_b: generateKeyPairSync("ed25519"),
  };
  let writes = 0;
  const refs: ClaimRefStore = {
    async read(issue) {
      return bodies.get(issue) ?? null;
    },
    async compareAndSwap(issue, expected, body) {
      if ((bodies.get(issue)?.revision ?? null) !== expected) return false;
      if (body === null) bodies.delete(issue);
      else bodies.set(issue, { revision: String(++writes), body });
      return true;
    },
  };
  const pushSavedWork = vi.fn(async () => {
    head = work;
    return work;
  });
  const ensureWorkBranch = vi.fn(async () => {
    head ??= base;
  });
  function port(installation: keyof typeof keys) {
    return createMachineLeasePort({
      repository: "owner/repo",
      installation,
      refs,
      now: () => new Date(now),
      sign: (bytes) => sign(null, bytes, keys[installation].privateKey).toString("base64"),
      verify: (holder, bytes, signature) => {
        const key = keys[holder as keyof typeof keys]?.publicKey;
        return Boolean(
          enrolled && key && verify(null, bytes, key, Buffer.from(signature, "base64")),
        );
      },
      prepare: async () => ({ brief: "Issue brief", checkedHeadSha: null }),
      readWorkHead: async () => head,
      ensureWorkBranch,
      pushSavedWork,
      isPrimary: () => installation === "host_a",
    });
  }
  return {
    a: port("host_a"),
    b: port("host_b"),
    bodies,
    ensureWorkBranch,
    pushSavedWork,
    advance: (ms: number) => {
      now += ms;
    },
    setHead: (sha: string) => {
      head = sha;
    },
  };
}

describe("machine leases", () => {
  it("leaves the issue available when the local signing key is not enrolled", async () => {
    const f = fixture(false);
    await expect(f.a.acquire(3)).rejects.toThrow("not enrolled");
    expect(f.bodies.size).toBe(0);
    expect(f.ensureWorkBranch).not.toHaveBeenCalled();
  });
  it("allows one acquisition and recovers a claim whose work branch creation failed", async () => {
    const f = fixture();
    f.ensureWorkBranch.mockRejectedValueOnce(new Error("branch creation unavailable"));
    const attempts = await Promise.allSettled([f.a.acquire(3), f.b.acquire(3)]);
    expect(attempts).toContainEqual(expect.objectContaining({ status: "rejected" }));
    expect(attempts).toContainEqual(
      expect.objectContaining({
        status: "fulfilled",
        value: expect.objectContaining({ outcome: "foreign" }),
      }),
    );
    const record = await f.a.readClaim(3);
    const owner = record?.record.installation === "host_a" ? f.a : f.b;
    expect(await owner.acquire(3)).toMatchObject({ outcome: "held" });
  });

  it("checks the lease again after recovering a missing work branch", async () => {
    const f = fixture();
    f.ensureWorkBranch.mockRejectedValueOnce(new Error("branch creation unavailable"));
    await expect(f.a.acquire(3)).rejects.toThrow("branch creation unavailable");
    f.ensureWorkBranch.mockImplementationOnce(async () => {
      f.advance(CLAIM_TTL_MS);
      f.setHead(base);
    });
    await expect(f.a.acquire(3)).rejects.toThrow("could not confirm the claim");
  });

  it("refuses an existing unsigned work branch and rejects replay on another issue", async () => {
    const f = fixture();
    await f.a.acquire(3);
    f.bodies.set(4, f.bodies.get(3)!);
    await expect(f.b.readClaim(4)).rejects.toThrow("signature is invalid");
    expect(await f.b.acquire(5)).toMatchObject({
      outcome: "refused",
      code: "unsigned-work-branch",
    });
  });

  it("waits for the work head to settle on the reader clock, then takes over in place", async () => {
    const f = fixture();
    await f.a.acquire(3);
    const before = (await f.a.readClaim(3))!;
    await f.b.readClaim(3);
    f.advance(CLAIM_TTL_MS - 1000);
    f.setHead(work);
    await f.b.readClaim(3);
    f.advance(1000);
    expect(await f.b.acquire(3)).toMatchObject({ outcome: "foreign" });
    f.advance(CLAIM_TTL_MS - 1000);
    expect(await f.b.acquire(3)).toMatchObject({
      outcome: "claimed",
      continueFrom: "factory/issue-3",
      lease: { installation: "host_b" },
    });
    await expect(f.a.registerSubmission(3, before.revision, work, provider)).rejects.toThrow(
      "no longer holds",
    );
    expect(await f.b.readSubmission(3, work)).toBeNull();
  });

  // The graph engine refuses a job claim like this. A live Factory claim must not change meaning.
  it("believes a claim's date however far ahead it is", async () => {
    const f = fixture();
    const year = 365 * 24 * 60 * 60 * 1000;
    f.advance(year);
    await f.a.acquire(3);
    f.advance(-year);
    expect(await f.b.acquire(3)).toMatchObject({ outcome: "foreign" });
    f.advance(CLAIM_TTL_MS);
    expect(await f.b.acquire(3)).toMatchObject({ outcome: "foreign" });
    expect(await f.a.acquire(3)).toMatchObject({ outcome: "held" });
  });

  it("holds the claim through a failed save and releases only after the expected push", async () => {
    const f = fixture();
    await f.a.acquire(3);
    const before = (await f.a.readClaim(3))!;
    f.pushSavedWork.mockRejectedValueOnce(new Error("push failed"));
    await expect(f.a.release(3, "pause")).rejects.toThrow("push failed");
    expect(await f.a.readClaim(3)).toEqual(before);
    f.pushSavedWork.mockResolvedValueOnce(work);
    await expect(f.a.release(3, "pause")).rejects.toThrow("could not confirm the saved work head");
    expect(await f.a.readClaim(3)).toEqual(before);
    await f.a.release(3, "pause");
    expect(f.pushSavedWork).toHaveBeenLastCalledWith(3, {
      claimRevision: before.revision,
      workHead: base,
    });
    expect(await f.b.acquire(3)).toMatchObject({
      outcome: "claimed",
      continueFrom: "factory/issue-3",
    });
  });

  it("authenticates the pinned submission provider and quarantines later pushes", async () => {
    const f = fixture();
    await f.a.acquire(3);
    const before = (await f.a.readClaim(3))!;
    f.setHead(work);
    await f.a.registerSubmission(3, before.revision, work, provider);
    expect(await f.b.readSubmission(3, work)).toMatchObject({
      record: { submission: { head: work, builderProviderType: provider } },
    });
    await expect(f.a.registerSubmission(3, before.revision, work, provider)).rejects.toThrow(
      "no longer matches",
    );
    const beforeRenewal = (await f.a.readClaim(3))!;
    await f.a.renew(3);
    expect(await f.b.readSubmission(3, work)).toMatchObject({
      record: { generation: beforeRenewal.record.generation },
    });
    const signed = f.bodies.get(3)!;
    f.bodies.set(3, { ...signed, body: signed.body.replace('"codex"', '"claude"') });
    await expect(f.b.readSubmission(3, work)).rejects.toThrow("signature is invalid");
    f.bodies.set(3, signed);
    f.setHead(base);
    expect(await f.b.readSubmission(3, work)).toBeNull();
    expect(await f.b.readSubmission(3, base)).toBeNull();
    const { revision } = (await f.a.readClaim(3))!;
    await expect(f.b.deleteCompletedClaim(3, revision)).rejects.toThrow("primary");
    expect(await f.a.deleteCompletedClaim(3, before.revision)).toBe(false);
    expect(await f.a.deleteCompletedClaim(3, revision)).toBe(true);
  });
});

it("rechecks primary authority and passes the observed revision when cleaning closed claims", async () => {
  const holdsPrimary = vi.fn(async () => true);
  const remove = vi.fn(async () => false);
  const reconcile = createClosedClaimCleanup({
    now: () => new Date(0),
    holdsPrimary,
    listIssues: async () => [
      { issue: 1, revision: "open" },
      { issue: 2, revision: "replaced" },
      { issue: 3, revision: "fenced" },
    ],
    isClosedIssue: async (issue) => {
      if (issue === 3) holdsPrimary.mockResolvedValue(false);
      return issue !== 1;
    },
    remove,
  });
  await Promise.all([reconcile(), reconcile()]);
  expect(remove.mock.calls).toEqual([[2, "replaced"]]);
});

it("uses expected-old Git pushes for create, update and deletion", async () => {
  const directory = mkdtempSync(join(tmpdir(), "vorteo-claim-git-"));
  const remote = join(directory, "remote");
  const local = join(directory, "local");
  try {
    execFileSync("git", ["init", "--quiet", "--bare", remote]);
    execFileSync("git", ["init", "--quiet", "--bare", local]);
    execFileSync("git", ["-C", local, "remote", "add", "origin", remote]);
    const chargeMutation = vi.fn(async () => {});
    const store = createGitClaimStore({
      cwd: local,
      repository: "test/factory",
      localRemote: remote,
      chargeMutation,
    });
    expect(await store.compareAndSwap(3, null, "first")).toBe(true);
    const first = (await store.read(3))!;
    expect(first.body).toBe("first");
    expect(await store.compareAndSwap(3, null, "competing create")).toBe(false);
    expect(await store.compareAndSwap(3, first.revision, "second")).toBe(true);
    const second = (await store.read(3))!;
    expect(await store.listIssues()).toEqual([{ issue: 3, revision: second.revision }]);
    expect(await store.compareAndSwap(3, first.revision, null)).toBe(false);
    expect(await store.compareAndSwap(3, second.revision, null)).toBe(true);
    expect(await store.read(3)).toBeNull();
    expect(await store.listIssues()).toEqual([]);
    expect(chargeMutation).toHaveBeenCalledTimes(5);
    const other = join(directory, "other");
    execFileSync("git", ["init", "--quiet", "--bare", other]);
    execFileSync("git", ["-C", local, "remote", "set-url", "--push", "origin", other]);
    await expect(store.compareAndSwap(3, null, "blocked")).rejects.toThrow(
      "matching canonical fetch and push URLs",
    );
    expect(execFileSync("git", ["-C", other, "for-each-ref"], { encoding: "utf8" })).toBe("");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("shares HTTP and Smart Git write attempts and refuses missing viewer or roster evidence", async () => {
  const directory = mkdtempSync(join(tmpdir(), "vorteo-claim-budget-"));
  const remote = join(directory, "remote");
  const local = join(directory, "local");
  let token = "";
  let machineCount = 81;
  let rosterAvailable = true;
  let viewerAvailable = true;
  const writes: string[] = [];
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  vi.stubGlobal("fetch", async (url: URL, options: RequestInit) => {
    const auth = new Headers(options.headers).get("Authorization");
    if (url.pathname === "/user") {
      return viewerAvailable
        ? Response.json({ id: auth === "Bearer other" ? 2 : 1 })
        : Response.json({}, { status: 403 });
    }
    if (options.method === "POST") writes.push(url.pathname);
    return Response.json({}, { status: 422 });
  });
  try {
    execFileSync("git", ["init", "--quiet", "--bare", remote]);
    execFileSync("git", ["init", "--quiet", "--bare", local]);
    execFileSync("git", ["-C", local, "remote", "add", "origin", remote]);
    const github = createLeanGitHubClient(
      async () => {
        if (!rosterAvailable) throw new Error("A registered project is missing its roster policy.");
        return machineCount;
      },
      async () => token,
    );
    const route = "repos/test/factory/issues/3/comments";
    const refs = createGitClaimStore({
      cwd: local,
      repository: "test/factory",
      localRemote: remote,
      chargeMutation: github.authorizeGitPush,
    });
    await expect(refs.compareAndSwap(3, null, "claim")).rejects.toThrow(
      "authentication is unavailable",
    );
    token = "first";
    viewerAvailable = false;
    await expect(github.rest("POST", route, {})).rejects.toThrow(
      "could not verify the authenticated",
    );
    viewerAvailable = true;
    rosterAvailable = false;
    await expect(refs.compareAndSwap(3, null, "claim")).rejects.toThrow(
      "missing its roster policy",
    );
    await expect(github.rest("POST", route, {})).rejects.toThrow("missing its roster policy");
    rosterAvailable = true;
    machineCount = 0;
    await expect(refs.compareAndSwap(3, null, "claim")).rejects.toThrow("machine roster");
    machineCount = 81;
    const refRoute = "repos/test/factory/git/refs";
    const refBody = { ref: "refs/heads/factory/issue-3", sha: base };
    const fenced = vi.fn(async () => {
      throw new Error("Claim changed.");
    });
    await expect(github.postReservedRef(refRoute, refBody, fenced)).rejects.toThrow(
      "reached its GitHub write budget",
    );
    expect(fenced).not.toHaveBeenCalled();
    expect(await refs.read(3)).toBeNull();
    expect(writes).toEqual([]);

    machineCount = 40;
    await expect(github.postReservedRef(refRoute, refBody, fenced)).rejects.toThrow(
      "Claim changed",
    );
    expect(writes).toEqual([]);
    expect(await github.postReservedRef(refRoute, refBody, async () => {})).toEqual({
      status: 422,
      body: {},
    });
    await expect(refs.compareAndSwap(3, null, "claim")).rejects.toThrow(
      "reached its GitHub write budget",
    );

    token = "other";
    machineCount = 80;
    vi.setSystemTime(Date.now() + 300_000);
    expect(await refs.compareAndSwap(3, null, "claim")).toBe(true);
    await expect(github.rest("POST", route, {})).rejects.toThrow("reached its GitHub write budget");

    token = "rotated-first";
    vi.setSystemTime(Date.now() + 300_000);
    await expect(github.rest("POST", route, {})).rejects.toThrow("reached its GitHub write budget");
    expect(writes).toEqual(["/" + refRoute]);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("preserves the viewer allowance when the GitHub client restarts", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-write-budget-restart-"));
  const send = vi.fn(async (url: URL, request: RequestInit) => {
    if (url.pathname !== "/user") return Response.json({}, { status: 201 });
    const token = new Headers(request.headers).get("Authorization");
    return Response.json({ id: token === "Bearer other" ? 2 : 1 });
  });
  vi.stubGlobal("fetch", send);
  const route = "repos/test/factory/issues/3/comments";
  let uptime = 3_600_000;
  let machineCount = 81;
  const client = (token = "fixture") =>
    createLeanGitHubClient(
      async () => machineCount,
      async () => token,
      createDurableGitHubWriteBudget(home, () => uptime),
    );
  try {
    await expect(client().rest("POST", route, {})).rejects.toThrow(
      "reached its GitHub write budget",
    );
    machineCount = 80;
    await expect(client().rest("POST", route, {})).resolves.toMatchObject({ status: 201 });
    await expect(client("rotated").authorizeGitPush()).rejects.toThrow(
      "reached its GitHub write budget",
    );
    await expect(client("other").authorizeGitPush()).resolves.toBe("other");
    uptime = 10_000;
    await expect(client().authorizeGitPush()).rejects.toThrow("reached its GitHub write budget");
    uptime += 60_000;
    await expect(client().authorizeGitPush()).rejects.toThrow("reached its GitHub write budget");
    uptime += 1;
    await expect(client().authorizeGitPush()).resolves.toBe("fixture");

    const history = join(home, "github-write-budget", "reservations.json");
    writeFileSync(history, "invalid");
    await expect(client().rest("POST", route, {})).rejects.toThrow(
      "could not read its GitHub write budget",
    );
    rmSync(history);
    await expect(client().authorizeGitPush()).rejects.toThrow(
      "could not read its GitHub write budget",
    );
    expect(
      send.mock.calls.filter(
        ([url, request]) => url.pathname === "/" + route && request.method === "POST",
      ),
    ).toHaveLength(1);
    await expect(client().rest("GET", route)).resolves.toMatchObject({ status: 201 });
  } finally {
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  }
});

it("serializes local reservations and retains the rolling hour when the roster grows", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-write-budget-hour-"));
  try {
    let time = 0;
    const charge = () => createDurableGitHubWriteBudget(home, () => time);
    await charge()(1, 1);
    await expect(charge()(1, 80)).rejects.toThrow("reached its GitHub write budget");
    time = 60_001;
    const concurrent = await Promise.allSettled([charge()(1, 80), charge()(1, 80)]);
    expect(concurrent.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    for (let minute = 2; minute <= 5; minute += 1) {
      time = 60_001 * minute;
      await charge()(1, 80);
    }
    time += 60_001;
    await expect(charge()(1, 80)).rejects.toThrow("reached its GitHub write budget");
    time = 3_600_001;
    await expect(charge()(1, 80)).resolves.toBeUndefined();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("serializes overlapping worker processes and recovers after the holder exits", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-write-budget-workers-"));
  const budgetModule = new URL("../github-write-budget.ts", import.meta.url).href;
  const script = `
    import { once } from "node:events";
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { basename } from "node:path";
    const [module, home, action] = process.argv.slice(1);
    const rename = fs.rename;
    if (action === "hold") {
      fs.rename = async (source, destination) => {
        if (basename(destination) === "reservations.json") {
          const decision = once(process, "message");
          process.send("saving");
          const [message] = await decision;
          if (message === "exit") process.exit(0);
        }
        return rename(source, destination);
      };
      syncBuiltinESMExports();
    }
    const { createDurableGitHubWriteBudget } = await import(module);
    try {
      await createDurableGitHubWriteBudget(home, () => 0)(1, 40);
      process.send("charged");
    } catch (error) {
      process.send(error.message);
    } finally {
      process.disconnect();
    }`;
  const children: ReturnType<typeof worker>[] = [];
  function worker(action: "hold" | "charge") {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", script, budgetModule, home, action],
      { stdio: ["ignore", "ignore", "inherit", "ipc"] },
    );
    const message = once(child, "message", { signal: AbortSignal.timeout(10_000) }).then(
      ([value]: unknown[]) => value,
    );
    const exited = once(child, "exit", { signal: AbortSignal.timeout(10_000) });
    const run = { child, message, exited };
    children.push(run);
    return run;
  }
  try {
    await createDurableGitHubWriteBudget(home, () => 0)(1, 40);
    const holder = worker("hold");
    expect(await holder.message).toBe("saving");
    const overlapping = worker("charge");
    expect(await overlapping.message).toBe(
      "Factory could not acquire its GitHub write budget lock.",
    );
    holder.child.send("exit");
    expect(await holder.exited).toEqual([0, null]);
    const recovered = worker("charge");
    expect(await recovered.message).toBe("charged");
    expect(await recovered.exited).toEqual([0, null]);
    const exhausted = worker("charge");
    expect(await exhausted.message).toBe("Factory reached its GitHub write budget.");
    expect(await exhausted.exited).toEqual([0, null]);

    writeFileSync(join(home, ".github-write-budget-lock.sqlite"), "invalid lock state");
    await expect(createDurableGitHubWriteBudget(home, () => 0)(2, 40)).rejects.toThrow(
      "Factory could not acquire its GitHub write budget lock.",
    );
  } finally {
    for (const { child, message, exited } of children) {
      if (child.connected) child.send("exit", () => {});
      await Promise.allSettled([message, exited]);
    }
    rmSync(home, { recursive: true, force: true });
  }
}, 15_000);

it("retries the first owner enrollment after a budget storage failure", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-write-budget-enrollment-"));
  const write = vi
    .spyOn(privateFiles, "writePrivateFileAtomic")
    .mockRejectedValueOnce(new Error("Disk full"));
  const send = vi.fn(async (url: URL, options: RequestInit) => {
    if (url.pathname === "/user") return Response.json({ id: 1 });
    return Response.json({}, { status: options.method === "POST" ? 201 : 200 });
  });
  vi.stubGlobal("fetch", send);
  let machineCount = 0;
  const client = () =>
    createLeanGitHubClient(
      async () => machineCount,
      async () => "fixture",
      createDurableGitHubWriteBudget(home, () => 0),
    );
  const policyRoute = "repos/test/factory/git/trees";
  const proposal = {
    base_tree: base,
    tree: [
      {
        path: ".github/vorteo-factory.json",
        type: "blob",
        mode: "100644",
        content: "{}",
      },
    ],
  };
  const propose = () =>
    client()
      .ownerPolicyForRepository("test/factory", async () => ({ kind: "known-empty" }))
      .rest("POST", policyRoute, proposal);
  try {
    await expect(propose()).rejects.toThrow("could not save its GitHub write budget");
    expect(existsSync(join(home, "github-write-budget"))).toBe(false);
    expect(send.mock.calls.filter(([, options]) => options.method === "POST")).toHaveLength(0);
    await expect(propose()).resolves.toMatchObject({ status: 201 });
    machineCount = 80;
    await expect(client().authorizeGitPush()).rejects.toThrow("reached its GitHub write budget");
    expect(send.mock.calls.filter(([, options]) => options.method === "POST")).toHaveLength(1);
  } finally {
    write.mockRestore();
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  }
});

it("refuses project A writes when paused project B loses its policy without spending capacity", async () => {
  const known = {
    a: { repository: "test/a", mode: "lean" as const, paused: false },
    b: { repository: "test/b", mode: "lean" as const, paused: true },
  };
  let pausedInstallations: string[] | null = null;
  const mutations: string[] = [];
  vi.useFakeTimers({ toFake: ["performance"] });
  vi.stubGlobal("fetch", async (url: URL, options: RequestInit) => {
    if (url.pathname === "/user") return Response.json({ id: 1 });
    if (options.method === "POST") mutations.push(url.pathname);
    return Response.json({}, { status: 201 });
  });
  try {
    const github = createLeanGitHubClient(
      () =>
        readGitHubWriteMachineCount("local", known, async ({ projectId }) =>
          projectId === "a" ? ["local/a"] : pausedInstallations,
        ),
      async () => "test-viewer",
    );
    const route = "repos/test/a/issues/3/comments";
    await expect(github.rest("POST", route, {})).rejects.toThrow(
      "missing its GitHub write budget policy",
    );
    expect(mutations).toEqual([]);

    pausedInstallations = [
      "local/b",
      ...Array.from({ length: 79 }, (_, index) => `offline-${index}/b`),
    ];
    expect(await github.rest("POST", route, {})).toEqual({ status: 201, body: {} });
    await expect(github.rest("POST", route, {})).rejects.toThrow("reached its GitHub write budget");
    expect(mutations).toEqual(["/" + route]);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("keeps budgets local when two installations have different roster snapshots", () => {
  const chargeA = createGitHubWriteBudget(() => 0);
  const chargeB = createGitHubWriteBudget(() => 0);
  for (let attempt = 0; attempt < 80; attempt += 1) {
    chargeA(1, 1);
    chargeB(1, 1);
  }
  expect(() => chargeA(1, 1)).toThrow("reached its GitHub write budget");
  expect(() => chargeB(1, 1)).toThrow("reached its GitHub write budget");
});

// This case invokes POSIX shell hooks. The other claim and budget cases stay portable.
const test = it.skipIf(process.platform === "win32");
test("atomically creates the Host work branch and fences a stale publisher after takeover", async () => {
  const directory = mkdtempSync(join(tmpdir(), "host-claim-fixture-"));
  const remote = join(directory, "remote");
  const a = join(directory, "a");
  const b = join(directory, "b");
  const isolated = join(directory, "isolated");
  const git = (args: string[], input?: string) =>
    execFileSync("/usr/bin/git", args, {
      cwd: directory,
      input,
      encoding: "utf8",
      env: {
        PATH: "/usr/bin:/bin",
        HOME: directory,
        GIT_ALLOW_PROTOCOL: "file",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    }).trim();
  const workRef = (issue: number) => `refs/heads/factory/issue-${issue}`;
  function workHead(issue: number) {
    const output = git(["ls-remote", "--refs", remote, workRef(issue)]);
    return output ? output.split("\t")[0] : null;
  }
  try {
    for (const dir of [remote, a, b, isolated]) git(["init", "--quiet", "--bare", dir]);
    for (const dir of [a, b]) git(["-C", dir, "remote", "add", "origin", remote]);
    const tree = git(["-C", a, "mktree"], "");
    const initial = git(["-C", a, "commit-tree", tree, "-m", "initial"]);
    const baseSha = git(["-C", a, "commit-tree", tree, "-p", initial, "-m", "base"]);
    git(["-C", a, "push", "--quiet", "origin", `${baseSha}:refs/heads/main`]);
    let now = Date.parse("2026-11-27T12:00:00Z");
    let approvedBase = baseSha;
    let defaultHead = baseSha;
    const storeFor = (cwd: string) =>
      createGitClaimStore({
        cwd,
        repository: "test/factory",
        localRemote: remote,
        chargeMutation: async () => {},
      });
    const port = (cwd: string, installation: string) =>
      createUnsignedHostLeasePort({
        repository: "test/factory",
        installation,
        refs: storeFor(cwd),
        now: () => new Date(now),
        prepare: async () => ({ brief: "fixture", checkedHeadSha: null, workBase: defaultHead }),
        readWorkHead: async (issue) => workHead(issue),
        verifyWorkBase: async (_issue, candidate) => candidate === approvedBase,
        ensureWorkBranch: async () => {
          throw new Error("Host must use atomic branch creation");
        },
        pushSavedWork: async (issue) => workHead(issue)!,
        isPrimary: () => cwd === a,
      });
    const primary = port(a, "host_a");
    const other = port(b, "host_b");
    approvedBase = "0".repeat(40);
    await expect(primary.acquire(3)).rejects.toThrow("base changed");
    expect(await primary.readClaim(3)).toBeNull();
    expect(workHead(3)).toBeNull();
    approvedBase = baseSha;
    const acquired = await Promise.all([primary.acquire(3), other.acquire(3)]);
    expect(acquired.map((entry) => entry.outcome).sort()).toEqual(["claimed", "foreign"]);
    const seen = (await primary.readClaim(3))!;
    expect(workHead(3)).toBe(baseSha);
    const winner = seen.record.installation === "host_a" ? primary : other;
    const peer = winner === primary ? other : primary;
    git(["-C", isolated, "fetch", "--quiet", "--depth=1", `file://${remote}`, baseSha]);
    expect(git(["-C", isolated, "rev-parse", "--is-shallow-repository"])).toBe("true");
    const newHead = git(["-C", isolated, "commit-tree", tree, "-p", baseSha, "-m", "new work"]);
    const publication = {
      issue: 3,
      claimRevision: seen.revision,
      claimGeneration: seen.record.generation,
      expectedHead: baseSha,
      head: newHead,
      sourceGitDirectory: isolated,
      builderProviderType: provider,
    };

    // Model an older reserved claim that never created its initial work branch.
    const oldClaim = JSON.parse((await storeFor(a).read(3))!.body);
    await storeFor(a).compareAndSwap(4, null, JSON.stringify({ ...oldClaim, issue: 4 }));
    expect(await winner.acquire(4)).toMatchObject({ outcome: "held" });
    expect(workHead(4)).toBe(baseSha);
    expect((await primary.readClaim(4))!.record.generation).toBe(seen.record.generation);
    await peer.readClaim(3);

    // A pristine branch advances with its claim, through the real atomic Git transport.
    const nextBase = git(["-C", a, "commit-tree", tree, "-p", baseSha, "-m", "trunk"]);
    git(["-C", a, "push", "--quiet", "origin", nextBase + ":refs/heads/main"]);
    approvedBase = defaultHead = nextBase;
    const nextGeneration = "5c53198d-6a07-4b47-b320-66f8d08a9934";
    await winner.advanceUnstartedBase!(
      4,
      { from: baseSha, to: nextBase, generation: seen.record.generation, nextGeneration },
      async () => {},
    );
    expect(workHead(4)).toBe(nextBase);
    expect((await winner.readClaim(4))?.record).toMatchObject({
      workBase: nextBase,
      generation: nextGeneration,
      submission: null,
    });
    approvedBase = defaultHead = baseSha;

    // A second writer takes ownership during the publisher's final authorization window.
    await expect(
      winner.publishWork({
        ...publication,
        async authorize() {
          now += CLAIM_TTL_MS + 1;
          expect(await peer.acquire(3)).toMatchObject({
            outcome: "claimed",
            continueFrom: "factory/issue-3",
          });
        },
      }),
    ).rejects.toThrow();
    expect(workHead(3)).toBe(baseSha);
    const takeover = (await primary.readClaim(3))!;
    expect(takeover.record.generation).not.toBe(seen.record.generation);
    expect(takeover.record.publishedHead).toBeUndefined();

    await peer.publishWork({
      ...publication,
      claimRevision: takeover.revision,
      claimGeneration: takeover.record.generation,
      authorize: async () => {},
    });
    expect(workHead(3)).toBe(newHead);
    expect((await winner.readClaim(3))?.record.publishedHead).toBe(newHead);
    expect((await winner.readClaim(3))?.revision).not.toBe(takeover.revision);
    expect(await peer.readSubmission(3, newHead)).toBeNull();
    await expect(peer.registerSubmission(3, takeover.revision, newHead, provider)).rejects.toThrow(
      "cannot register",
    );
    await peer.renew(3);
    expect((await winner.readClaim(3))?.record.publishedHead).toBe(newHead);
    await peer.release(3, "pause");
    const released = (await primary.readClaim(3))!;
    expect(released.record).toMatchObject({
      generation: takeover.record.generation,
      released: true,
      submission: null,
    });
    expect(workHead(3)).toBe(newHead);
    await expect(other.deleteCompletedClaim(3, released.revision)).rejects.toThrow("primary");
    expect(await primary.deleteCompletedClaim(3, takeover.revision)).toBe(false);
    expect(await primary.deleteCompletedClaim(3, released.revision)).toBe(true);

    // Move the claim in the receiver after Git has advertised both expected refs.
    await primary.acquire(5);
    const beforeRace = (await primary.readClaim(5))!;
    const contender = JSON.parse((await storeFor(a).read(5))!.body);
    contender.record.installation = "host_b";
    contender.record.generation = "98473355-59d4-4491-bc01-a04f780d81a7";
    const receiverTree = git(["-C", remote, "mktree"], "");
    const contenderTip = git([
      "-C",
      remote,
      "commit-tree",
      receiverTree,
      "-m",
      JSON.stringify(contender),
    ]);
    writeFileSync(
      join(remote, "hooks", "pre-receive"),
      `#!/bin/sh
while read -r old new ref; do
  if [ "$ref" = refs/heads/factory/issue-5 ]; then
    unset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
    /usr/bin/git update-ref refs/vorteo/claims/5 ${contenderTip} ${beforeRace.revision} || exit 1
  fi
done
`,
      { mode: 0o700 },
    );
    await expect(
      primary.publishWork({
        ...publication,
        issue: 5,
        claimRevision: beforeRace.revision,
        claimGeneration: beforeRace.record.generation,
        authorize: async () => {},
      }),
    ).rejects.toThrow("lost the claim or work-branch race");
    expect((await primary.readClaim(5))?.revision).toBe(contenderTip);
    expect(workHead(5)).toBe(baseSha);

    // Git would normally omit an already-current work ref and push just the claim.
    await primary.acquire(6);
    const noOp = (await primary.readClaim(6))!;
    const receive = join(directory, "receive-with-existing-head");
    writeFileSync(
      receive,
      `#!/bin/sh
/usr/bin/git --git-dir="$1" update-ref refs/heads/factory/issue-6 ${newHead} ${baseSha} || exit 1
exec /usr/bin/git-receive-pack "$@"
`,
      { mode: 0o700 },
    );
    git(["-C", a, "config", "--local", "remote.origin.receivepack", receive]);
    await expect(
      primary.publishWork({
        ...publication,
        issue: 6,
        claimRevision: noOp.revision,
        claimGeneration: noOp.record.generation,
        authorize: async () => {},
      }),
    ).rejects.toThrow("lost the claim or work-branch race");
    expect((await primary.readClaim(6))?.revision).toBe(noOp.revision);
    expect(workHead(6)).toBe(newHead);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  // This test starts git more than 200 times and takes about 11 s on an idle machine, so 15 s is
  // missed whenever the machine is busy.
}, 60_000);
