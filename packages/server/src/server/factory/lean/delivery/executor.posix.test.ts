import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createDeliveryCheckout, createGitRunner, type GitRunner } from "./adapters.js";
import { artifactFixture } from "./test-utils/artifact-fixture.js";
import { createNativeDeliveryProvider } from "../delivery-native.js";
import { createLeanStateStore } from "../state.js";
import { projectFactoryStatePath } from "../../project/state.js";
import { createPersistedProjectRecord } from "../../../workspace-registry.js";

describe("delivery step adapters", () => {
  it("requires stable private custody at native checkout admission and on both sides of artifact reads", async () => {
    const home = await mkdtemp(path.join(await realpath(homedir()), ".delivery-custody-"));
    try {
      const repository = "fixture/mira";
      const projectId = "mira";
      const target = path.join(home, "artifacts", "Syn3h-stable");
      await mkdir(target, { recursive: true, mode: 0o700 });
      await mkdir(path.join(target, "beta"));
      await mkdir(path.dirname(projectFactoryStatePath(home)), { mode: 0o700 });
      await writeFile(
        projectFactoryStatePath(home),
        JSON.stringify({
          schemaVersion: 1,
          projects: {
            [projectId]: {
              mode: "lean",
              repository,
              enabled: true,
              paused: false,
              roles: {},
              workers: { workerProfileId: null, reviewerProfileId: null },
              home: { environment: "host", projectId },
            },
          },
        }),
        { mode: 0o600 },
      );
      const record = createPersistedProjectRecord({
        projectId,
        rootPath: home,
        kind: "git",
        displayName: "Mira",
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
      });
      const authorizeArtifactDirectory = vi.fn(async () => true);
      const native = createNativeDeliveryProvider({
        paseoHome: home,
        projects: { get: async () => record },
        isManagedHost: async () => true,
        canRun: () => true,
        authorizeArtifactDirectory,
        notifyOwner: async () => {},
        unavailable: () => {},
      });
      const project: Parameters<typeof native>[0] = {
        projectId,
        repository,
        state: createLeanStateStore(home),
        github: {
          async rest(method, route) {
            expect(method).toBe("GET");
            return {
              status: 200,
              body:
                route === "user"
                  ? { login: "fixture", id: 12 }
                  : { full_name: repository, default_branch: "main" },
            };
          },
        },
        authorizeGitPush: async () => {
          throw new Error("Unexpected Git push");
        },
        readPrimary: async () => null,
        readOwnerDelivery: async () => ({
          checkout: {
            name: "Syn3h-factory",
            links: [{ name: "Syn3h-stable", target }],
          },
        }),
      };
      const noLinks = await native({
        ...project,
        readOwnerDelivery: async () => ({
          checkout: { name: "Syn3h-factory", links: [] },
        }),
      });
      expect(await noLinks?.ready?.()).toBe(true);
      expect(authorizeArtifactDirectory).not.toHaveBeenCalled();
      await chmod(target, 0o750);
      expect(await native(project)).toBeNull();
      await chmod(target, 0o700);
      await chmod(path.dirname(target), 0o770);
      expect(await native(project)).toBeNull();
      await chmod(path.dirname(target), 0o700);
      authorizeArtifactDirectory.mockResolvedValueOnce(false);
      expect(await native(project)).toBeNull();

      const ports = await native(project);
      const checkout = ports?.deliveryCheckouts.host;
      if (!checkout || !ports?.ready) throw new Error("Native fixture needs Delivery ports.");
      expect(checkout.artifactDirectoryIdentity).toMatch(/^[a-f0-9]{64}$/u);
      const request = { link: "Syn3h-stable", artifact: "beta", exclude: [], dependencies: null };
      expect(await checkout.artifactEvidence(request)).toHaveProperty("notStarted");
      await symlink(target, path.join(path.dirname(checkout.path), "Syn3h-stable"), "dir");
      await writeFile(path.join(target, "beta", "build"), "synthetic build");
      expect(await checkout.artifactEvidence(request)).toHaveProperty("digest");
      authorizeArtifactDirectory.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      expect(await checkout.artifactEvidence(request)).toHaveProperty("notStarted");

      const host = ports.adapters.host;
      if (!host) throw new Error("Native fixture needs the Host step adapter.");
      const pool = path.join(path.dirname(checkout.path), "repo.git");
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("/usr/bin/git", ["-C", cwd, ...args], {
          env: {
            HOME: home,
            PATH: "/usr/bin:/bin",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_AUTHOR_NAME: "Fixture",
            GIT_AUTHOR_EMAIL: "fixture@example.invalid",
            GIT_COMMITTER_NAME: "Fixture",
            GIT_COMMITTER_EMAIL: "fixture@example.invalid",
          },
          encoding: "utf8",
          input: "",
        }).trim();
      git(home, "init", "--quiet", "--bare", pool);
      git(pool, "config", "remote.origin.url", "https://github.com/fixture/mira.git");
      const tree = git(pool, "hash-object", "-w", "-t", "tree", "--stdin");
      const commit = git(pool, "commit-tree", tree, "-m", "Fixture");
      git(pool, "worktree", "add", "--quiet", "--detach", checkout.path, commit);
      authorizeArtifactDirectory.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      const authorizeLaunch = vi.fn(async () => true);
      const onSpawned = vi.fn(async () => {});
      expect(
        await host.run({
          commit,
          records: [],
          command: "exit 0",
          env: {},
          timeoutMs: 1_000,
          heavy: false,
          outputPath: path.join(ports.logDir, "blocked.log"),
          authorizeLaunch,
          onSpawned,
        }),
      ).toBeNull();
      expect(authorizeLaunch).not.toHaveBeenCalled();
      expect(onSpawned).not.toHaveBeenCalled();

      await rename(target, target + "-retained");
      await mkdir(target, { mode: 0o700 });
      expect(await ports.ready()).toBe(false);
      expect(await checkout.artifactEvidence(request)).toHaveProperty("notStarted");
      const reopened = await native(project);
      expect(reopened?.deliveryCheckouts.host?.artifactDirectoryIdentity).not.toBe(
        checkout.artifactDirectoryIdentity,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("reads frozen artifact evidence without executing anything: a file whose name holds a newline", async () => {
    const { copy, before, deps, read } = await artifactFixture();
    await writeFile(path.join(copy, "dist", "a\nfile b - x"), "");
    const after = await read();
    if ("notStarted" in after) throw new Error(after.notStarted);
    expect(after.digest).not.toBe(before.digest);
    expect(after.dependencies?.target).toBe(deps);
    expect(after.dependencies?.lockfile).toBe(before.dependencies?.lockfile);
  });

  it("reads frozen artifact evidence without executing anything: a FIFO inside the copy", async () => {
    const { copy, read } = await artifactFixture();
    execFileSync("mkfifo", [path.join(copy, "dist", "pipe")]);
    expect(await read()).toHaveProperty("notStarted");
  });
});

interface RealRepo {
  root: string;
  pool: string;
  stable: string;
  remote: string;
  trunk: string;
  factory: string;
  git(cwd: string, ...args: string[]): string;
  write(cwd: string, file: string, text: string): void;
  commitAll(cwd: string, message: string): string;
}

const RECORD = "release-notes/betas.tsv";
const identity = { name: "Factory Test", email: "factory-test@example.invalid" };

async function realRepo(): Promise<RealRepo> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "lean-delivery-git-")));
  const home = path.join(root, "home");
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };
  function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" }).trim();
  }
  function write(cwd: string, file: string, text: string): void {
    const target = path.join(cwd, file);
    execFileSync("mkdir", ["-p", path.dirname(target)]);
    execFileSync("tee", [target], { input: text, stdio: ["pipe", "ignore", "inherit"] });
  }
  function commitAll(cwd: string, message: string): string {
    git(cwd, "add", "-A");
    git(cwd, "commit", "--quiet", "-m", message);
    return git(cwd, "rev-parse", "HEAD");
  }
  const remote = path.join(root, "remote.git");
  const trunk = path.join(root, "Syn3h");
  execFileSync("mkdir", ["-p", home]);
  execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote], { env });
  execFileSync("git", ["clone", "--quiet", remote, trunk], { env });
  write(trunk, RECORD, "# version\tcommit\nv1\taaaa\n");
  write(trunk, "src/game.ts", "export const game = 1;\n");
  commitAll(trunk, "Seed");
  git(trunk, "push", "--quiet", "origin", "HEAD:main");
  const stable = path.join(root, "stable-releases");
  execFileSync("mkdir", ["-p", stable]);
  const checkouts = path.join(root, "home", "factory", "lean", "delivery-checkouts", "mira");
  return {
    root,
    pool: path.join(checkouts, "repo.git"),
    stable,
    remote,
    trunk,
    factory: path.join(checkouts, "Syn3h-factory"),
    git,
    write,
    commitAll,
  };
}

function realCheckout(
  repo: RealRepo,
  links = [{ name: "Syn3h-stable", target: repo.stable }],
  authorizeGitPush = async () => "fixture-viewer",
  wrapGit = (git: GitRunner) => git,
) {
  const gitBinary = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const home = path.join(repo.root, "home");
  return createDeliveryCheckout({
    pool: repo.pool,
    path: repo.factory,
    links,
    remoteUrl: repo.remote,
    git: wrapGit(createGitRunner(gitBinary, { HOME: home, GIT_CONFIG_NOSYSTEM: "1" })),
    authorizeGitPush,
    defaultBranch: "main",
    identity,
  });
}

interface RealCase {
  name: string;
  /** Changes the checkout or the remote after prepare; returns the head the records push expects. */
  change(repo: RealRepo, prepared: string): string;
  committed: boolean;
  /** Part of the refusal sentence, so a refusal for the wrong reason fails. */
  because?: string;
  unknown?: boolean;
}

const appendRow = (repo: RealRepo) =>
  repo.write(repo.factory, RECORD, "# version\tcommit\nv1\taaaa\nv2\tbbbb\n");

const realCases: RealCase[] = [
  {
    name: "an appended row is committed and pushed fast-forward",
    change(repo, prepared) {
      appendRow(repo);
      return prepared;
    },
    committed: true,
  },
  {
    name: "an edited row is refused",
    change(repo, prepared) {
      repo.write(repo.factory, RECORD, "# version\tcommit\nv1\tzzzz\nv2\tbbbb\n");
      return prepared;
    },
    committed: false,
    because: "other than by appended rows",
  },
  {
    name: "a dirty source file is refused",
    change(repo, prepared) {
      appendRow(repo);
      repo.write(repo.factory, "src/game.ts", "export const game = 2;\n");
      return prepared;
    },
    committed: false,
    because: "not release records",
  },
  {
    name: "rows that changed upstream are refused",
    change(repo) {
      appendRow(repo);
      repo.git(repo.trunk, "pull", "--quiet", "origin", "main");
      repo.write(repo.trunk, RECORD, "# version\tcommit\nv1\taaaa\nv9\t9999\n");
      const upstream = repo.commitAll(repo.trunk, "Someone else's record");
      repo.git(repo.trunk, "push", "--quiet", "origin", "HEAD:main");
      return upstream;
    },
    committed: false,
    because: "changed on the default branch",
  },
  {
    name: "a stale expected head is refused by the fast-forward push",
    change(repo, prepared) {
      appendRow(repo);
      repo.git(repo.trunk, "pull", "--quiet", "origin", "main");
      repo.write(repo.trunk, "src/other.ts", "export const other = 1;\n");
      repo.commitAll(repo.trunk, "An unrelated merge");
      repo.git(repo.trunk, "push", "--quiet", "origin", "HEAD:main");
      return prepared;
    },
    committed: false,
    because: "did not confirm the records push",
    unknown: true,
  },
];

describe("delivery checkout against real git", () => {
  it.each(realCases)("$name", async ({ change, committed, because, unknown }) => {
    const repo = await realRepo();
    const checkout = realCheckout(repo);
    const base = repo.git(repo.remote, "rev-parse", "main");
    const prepared = await checkout.prepare({ commit: base, records: [RECORD], importTags: [] });
    expect(prepared).toEqual({ head: base });
    expect(repo.git(repo.factory, "rev-parse", "--path-format=absolute", "--git-common-dir")).toBe(
      repo.pool,
    );
    expect(await realpath(path.join(path.dirname(repo.factory), "Syn3h-stable"))).toBe(repo.stable);
    const trunkHead = repo.git(repo.trunk, "rev-parse", "HEAD");
    void trunkHead;

    const expectedHead = change(repo, base);
    const remoteBefore = repo.git(repo.remote, "rev-parse", "main");
    const result = await checkout.commitRecords({
      base,
      expectedHead,
      records: [RECORD],
      message: "Record Factory release v2 (run-1)",
      authorizePush: async () => true,
    });
    const remoteAfter = repo.git(repo.remote, "rev-parse", "main");

    if (!committed) {
      expect(result).toEqual({
        [unknown ? "unknown" : "refused"]: expect.stringContaining(because ?? ""),
      });
      expect(repo.git(repo.trunk, "status", "--porcelain")).toBe("");
      expect(remoteAfter).toBe(remoteBefore);
      return;
    }
    expect(result).toEqual({ commit: remoteAfter, parent: base, paths: [RECORD] });
    expect(repo.git(repo.remote, "rev-parse", "main^")).toBe(base);
    expect(repo.git(repo.remote, "diff-tree", "--no-commit-id", "--name-only", "-r", "main")).toBe(
      RECORD,
    );
    expect(repo.git(repo.remote, "show", `main:${RECORD}`)).toBe(
      "# version\tcommit\nv1\taaaa\nv2\tbbbb",
    );

    // The rows are upstream now, so the next prepare may discard them and move on.
    const next = await checkout.prepare({ commit: remoteAfter, records: [RECORD], importTags: [] });
    expect(next).toEqual({ head: remoteAfter });
    expect(repo.git(repo.factory, "status", "--porcelain")).toBe("");
  });

  it("recovers an exact remote commit after a lost push response without reserving a second write", async () => {
    const repo = await realRepo();
    const budget = vi.fn(async () => "fixture-viewer");
    const authorizePush = vi.fn(async () => true);
    const checkout = realCheckout(repo, undefined, budget, (git) => ({
      async run(cwd, args, env) {
        const output = await git.run(cwd, args, env);
        if (args[0] === "push") throw Object.assign(new Error("Lost push response."), { code: 1 });
        return output;
      },
    }));
    const base = repo.git(repo.remote, "rev-parse", "main");
    await checkout.prepare({ commit: base, records: [RECORD], importTags: [] });
    appendRow(repo);
    const request = {
      base,
      expectedHead: base,
      records: [RECORD],
      message: "Record Factory release v2 (run-1)",
      authorizePush,
    };
    expect(await checkout.commitRecords(request)).toEqual({
      unknown: expect.stringContaining("did not confirm"),
    });
    const pushed = repo.git(repo.remote, "rev-parse", "main");
    expect(pushed).not.toBe(base);
    const retry = { ...request, expectedHead: pushed, previousPush: pushed };
    expect(await checkout.commitRecords(retry)).toEqual({
      recovered: { commit: pushed, parent: base, paths: [RECORD] },
    });
    repo.git(repo.remote, "update-ref", "refs/heads/main", base, pushed);
    expect(await checkout.commitRecords(retry)).toEqual({
      refused: expect.stringContaining("no longer proves"),
    });
    expect(await checkout.commitRecords({ ...retry, expectedHead: base })).toEqual({
      refused: expect.stringContaining("no longer proves"),
    });
    repo.write(repo.trunk, RECORD, "# version\tcommit\nv1\taaaa\nv9\tffff\n");
    const replacement = repo.commitAll(repo.trunk, request.message);
    repo.git(repo.trunk, "push", "--quiet", "origin", "HEAD:main");
    expect(await checkout.commitRecords({ ...retry, expectedHead: replacement })).toEqual({
      refused: expect.stringContaining("no longer proves"),
    });
    expect(budget).toHaveBeenCalledTimes(1);
    expect(authorizePush).toHaveBeenCalledTimes(1);
    expect(repo.git(repo.remote, "rev-parse", "main")).toBe(replacement);
  });

  it.each(["disjoint", "conflicting"] as const)(
    "reconciles an unknown records push when main advanced with %s changes",
    async (scenario) => {
      const repo = await realRepo();
      const budget = vi.fn(async () => "fixture-viewer");
      const authorizePush = vi.fn(
        async (_input: {
          commit: string;
          parent: string;
          expectedHead: string;
          replaces?: string;
        }) => true,
      );
      let advanced: string | undefined;
      const checkout = realCheckout(repo, undefined, budget, (git) => ({
        async run(cwd, args, env) {
          if (args[0] === "push" && !advanced) {
            if (scenario === "conflicting") {
              repo.write(repo.trunk, RECORD, "# version\tcommit\nv1\taaaa\nv9\tcccc\n");
            } else {
              repo.write(repo.trunk, "src/game.ts", "export const game = 2;\n");
            }
            advanced = repo.commitAll(repo.trunk, "Concurrent default-branch update");
            repo.git(repo.trunk, "push", "--quiet", "origin", "HEAD:main");
          }
          return git.run(cwd, args, env);
        },
      }));
      const base = repo.git(repo.remote, "rev-parse", "main");
      await checkout.prepare({ commit: base, records: [RECORD], importTags: [] });
      appendRow(repo);
      const request = {
        base,
        expectedHead: base,
        records: [RECORD],
        message: "Record Factory release v2 (run-1)",
        authorizePush,
      };
      expect(await checkout.commitRecords(request)).toHaveProperty("unknown");
      const previousPush = authorizePush.mock.calls[0][0].commit;
      const expectedHead = repo.git(repo.remote, "rev-parse", "main");
      expect(expectedHead).toBe(advanced);
      const recovery = { ...request, expectedHead, previousPush };
      expect(await checkout.commitRecords(recovery)).toHaveProperty("refused");
      expect(budget).toHaveBeenCalledTimes(1);
      // A rebuilt commit must use the originally attempted bytes, even after local edits.
      repo.write(repo.factory, RECORD, "# version\tcommit\nv1\taaaa\nv8\tdddd\n");
      const result = await checkout.commitRecords({ ...recovery, retryAbsent: true });
      if (scenario === "conflicting") {
        expect(result).toHaveProperty(
          "refused",
          expect.stringContaining("did not merge or overwrite"),
        );
        expect(repo.git(repo.remote, "rev-parse", "main")).toBe(expectedHead);
        expect(budget).toHaveBeenCalledTimes(1);
        return;
      }
      const pushed = repo.git(repo.remote, "rev-parse", "main");
      expect(result).toEqual({ commit: pushed, parent: expectedHead, paths: [RECORD] });
      expect(authorizePush).toHaveBeenLastCalledWith({
        commit: pushed,
        parent: expectedHead,
        expectedHead,
        replaces: previousPush,
      });
      expect(repo.git(repo.remote, "show", `main:${RECORD}`)).toBe(
        "# version\tcommit\nv1\taaaa\nv2\tbbbb",
      );
      expect(repo.git(repo.remote, "show", "main:src/game.ts")).toBe("export const game = 2;");
      expect(repo.git(repo.remote, "rev-list", "--count", `${base}..main`)).toBe("2");
      expect(
        await checkout.commitRecords({
          ...recovery,
          expectedHead: pushed,
          previousPush: pushed,
          earlierPushes: [previousPush],
        }),
      ).toEqual({ recovered: { commit: pushed, parent: expectedHead, paths: [RECORD] } });
      expect(budget).toHaveBeenCalledTimes(2);
    },
  );

  it("refuses an existing directory that is not this repository's worktree and leaves it alone", async () => {
    const repo = await realRepo();
    execFileSync("mkdir", ["-p", path.dirname(repo.factory)]);
    execFileSync("git", ["init", "--quiet", repo.factory]);
    const before = readdirSyncNames(repo.factory);
    const prepared = await realCheckout(repo).prepare({
      commit: repo.git(repo.remote, "rev-parse", "main"),
      records: [RECORD],
      importTags: [],
    });
    expect(prepared).toHaveProperty("notStarted");
    expect(readdirSyncNames(repo.factory)).toEqual(before);
  });

  it.each([
    { name: "a link to another directory", existing: "other-link" },
    { name: "a real directory where the link belongs", existing: "directory" },
  ] as const)("refuses $name and leaves it in place", async ({ existing }) => {
    const repo = await realRepo();
    const beside = path.join(path.dirname(repo.factory), "Syn3h-stable");
    execFileSync("mkdir", ["-p", path.dirname(repo.factory)]);
    if (existing === "other-link") await symlink(repo.root, beside, "dir");
    else execFileSync("mkdir", ["-p", beside]);
    const before = existing === "other-link" ? await realpath(beside) : "directory";
    const prepared = await realCheckout(repo).prepare({
      commit: repo.git(repo.remote, "rev-parse", "main"),
      records: [RECORD],
      importTags: [],
    });
    expect(prepared).toEqual({ notStarted: expect.stringContaining("Syn3h-stable") });
    const after = existing === "other-link" ? await realpath(beside) : "directory";
    expect(after).toBe(before);
  });

  it("refuses a link target reached through another symlink", async () => {
    const repo = await realRepo();
    const chained = path.join(repo.root, "chained-stable");
    await symlink(repo.stable, chained, "dir");
    const prepared = await realCheckout(repo, [{ name: "Syn3h-stable", target: chained }]).prepare({
      commit: repo.git(repo.remote, "rev-parse", "main"),
      records: [RECORD],
      importTags: [],
    });
    expect(prepared).toEqual({ notStarted: expect.stringContaining("its own real path") });
  });

  it.each([
    { name: "a new tag is pushed atomically", remoteHasOther: false, published: true },
    {
      name: "a tag the origin holds on another object is refused",
      remoteHasOther: true,
      published: false,
    },
  ])("publishes tags without force: $name", async ({ remoteHasOther, published }) => {
    const repo = await realRepo();
    const authorizeGitPush = vi.fn(async () => "fixture-viewer");
    const checkout = realCheckout(repo, undefined, authorizeGitPush);
    const base = repo.git(repo.remote, "rev-parse", "main");
    await checkout.prepare({ commit: base, records: [RECORD], importTags: [] });
    if (remoteHasOther) {
      repo.write(repo.trunk, "src/other.ts", "export const other = 1;\n");
      const other = repo.commitAll(repo.trunk, "Other");
      repo.git(repo.trunk, "push", "--quiet", "origin", `${other}:refs/tags/release-136`);
    }
    repo.git(repo.factory, "tag", "release-136", base);
    repo.git(repo.factory, "tag", "release-137", base);
    const before = repo.git(repo.remote, "for-each-ref", "refs/tags");
    const authorizePush = vi.fn(async () => true);
    authorizeGitPush.mockRejectedValueOnce(new Error("Write budget unavailable."));
    await expect(
      checkout.pushTags({ names: ["release-136", "release-137"], authorizePush }),
    ).rejects.toThrow("Write budget unavailable.");
    expect(authorizePush).not.toHaveBeenCalled();
    expect(repo.git(repo.remote, "for-each-ref", "refs/tags")).toBe(before);
    authorizeGitPush.mockClear();
    const result = await checkout.pushTags({
      names: ["release-136", "release-137"],
      authorizePush,
    });
    expect(authorizeGitPush).toHaveBeenCalledTimes(1);
    const after = repo.git(repo.remote, "for-each-ref", "refs/tags");
    if (!published) {
      expect(result).toHaveProperty("refused");
      expect(after).toBe(before);
      return;
    }
    expect(result).toEqual({
      pushed: [
        { name: "release-136", object: base },
        { name: "release-137", object: base },
      ],
    });
    expect(repo.git(repo.remote, "rev-parse", "refs/tags/release-136")).toBe(base);
  });

  it("proves a lost atomic tag reply and refuses a partial remote set without charging again", async () => {
    const repo = await realRepo();
    const budget = vi.fn(async () => "fixture-viewer");
    const authorizePush = vi.fn(async () => true);
    const sends = vi.fn();
    const checkout = realCheckout(repo, undefined, budget, (git) => ({
      async run(cwd, args, env) {
        const output = await git.run(cwd, args, env);
        if (args[0] === "push") {
          sends();
          throw Object.assign(new Error("Lost tag push response."), { code: 1 });
        }
        return output;
      },
    }));
    const base = repo.git(repo.remote, "rev-parse", "main");
    await checkout.prepare({ commit: base, records: [RECORD], importTags: [] });
    repo.git(
      repo.factory,
      "-c",
      "user.name=Factory",
      "-c",
      "user.email=fixture@example.test",
      "tag",
      "-a",
      "-m",
      "release fixture",
      "release-136",
      base,
    );
    repo.git(repo.factory, "tag", "release-137", base);
    const annotated = repo.git(repo.factory, "rev-parse", "refs/tags/release-136");
    const tags = [
      { name: "release-136", object: annotated },
      { name: "release-137", object: base },
    ];
    const request = { names: tags.map(({ name }) => name), authorizePush };
    expect(await checkout.pushTags(request)).toEqual({ pushed: tags });
    const retry = { ...request, recovery: { tags, retryAbsent: false } };
    expect(await checkout.pushTags(retry)).toEqual({ recovered: tags });
    repo.git(repo.remote, "update-ref", "-d", "refs/tags/release-137", base);
    expect(await checkout.pushTags({ ...retry, recovery: { tags, retryAbsent: true } })).toEqual({
      unknown: expect.stringContaining("did not confirm the full release tag set"),
    });
    repo.git(repo.remote, "update-ref", "refs/tags/release-136", base, annotated);
    expect(await checkout.pushTags(retry)).toEqual({
      refused: expect.stringContaining("different object"),
    });
    expect(budget).toHaveBeenCalledTimes(1);
    expect(authorizePush).toHaveBeenCalledExactlyOnceWith(tags);
    expect(sends).toHaveBeenCalledTimes(1);

    repo.git(repo.remote, "update-ref", "-d", "refs/tags/release-136", base);
    expect(await checkout.pushTags(retry)).toEqual({
      unknown: expect.stringContaining("did not confirm the full release tag set"),
    });
    expect(budget).toHaveBeenCalledTimes(1);
    authorizePush.mockImplementationOnce(async () => {
      repo.git(repo.factory, "update-ref", "refs/tags/release-136", base, annotated);
      return true;
    });
    expect(await checkout.pushTags({ ...retry, recovery: { tags, retryAbsent: true } })).toEqual({
      pushed: tags,
    });
    expect(budget).toHaveBeenCalledTimes(2);
    expect(sends).toHaveBeenCalledTimes(2);
  });

  it("imports origin release tags but never lets one retarget a local tag", async () => {
    const repo = await realRepo();
    const base = repo.git(repo.remote, "rev-parse", "main");
    repo.git(repo.trunk, "push", "--quiet", "origin", `${base}:refs/tags/release-135`);
    const checkout = realCheckout(repo);
    const first = await checkout.prepare({
      commit: base,
      records: [RECORD],
      importTags: ["release-*"],
    });
    expect(first).toEqual({ head: base });
    expect(repo.git(repo.factory, "rev-parse", "refs/tags/release-135")).toBe(base);

    repo.write(repo.trunk, "src/other.ts", "export const other = 1;\n");
    const other = repo.commitAll(repo.trunk, "Other");
    repo.git(repo.trunk, "push", "--quiet", "--force", "origin", `${other}:refs/tags/release-135`);
    const second = await checkout.prepare({
      commit: base,
      records: [RECORD],
      importTags: ["release-*"],
    });
    expect(second).toEqual({ notStarted: expect.stringContaining("release-*") });
    expect(repo.git(repo.factory, "rev-parse", "refs/tags/release-135")).toBe(base);
  });
});

function readdirSyncNames(dir: string): string[] {
  return execFileSync("ls", ["-A", dir], { encoding: "utf8" }).trim().split("\n");
}
