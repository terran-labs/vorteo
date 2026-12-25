import { execFile, execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, openSync, rmSync, writeFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Logger } from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";

import { MADE_BY_THREAD_FILE } from "../../utils/worktree-listing.js";
import { writePaseoWorktreeMetadata } from "../../utils/worktree-metadata.js";
import { VORTEO_WORKTREE_LOCK_REASON } from "../../utils/worktree.js";
import { projectDirNameFromCwd, type StoredAgentRecord } from "../agent/agent-storage.js";
import type {
  ActiveWorkspaceRef,
  ArchiveByScopeRequest,
  ArchiveResult,
} from "../workspace-archive-service.js";
import type { WorkspaceGitRuntimeSnapshot } from "../workspace-git-service.js";
import { createWorkspaceLifecycleLock } from "../workspace-lifecycle/lock.js";
import { findWorktreeLoss } from "../worktree-loss.js";
import {
  examineWorktree,
  readRepository,
  readSurroundings,
  type KeepReason,
  type SurroundingsInput,
  type WorkspacePlace,
} from "../worktree-storage/examine.js";
import {
  openMergedWorktrees,
  type MergedWorktreesOptions,
} from "../worktree-storage/remove-merged.js";
import { readStorageReport } from "../worktree-storage/report.js";
import { ASIDE_SUFFIX, openRemovals, type Removal } from "../worktree-storage/set-aside.js";
import { createMeasure } from "../worktree-storage/sizes.js";
import { placeOfThread, readSavedThreads } from "../worktree-storage/threads.js";
import {
  releaseWorktreeIfUnused,
  worksInside,
  type ReleaseDependencies,
  type ReleaseOptions,
  type ReleaseOutcome,
} from "./release.js";

const WORKSPACE_ID = "ws-worktree";
const CWD = "/tmp/paseo/worktrees/repo/branch";
const PASEO_HOME = "/tmp/paseo";

function createWorkspace(overrides?: Partial<ActiveWorkspaceRef>): ActiveWorkspaceRef {
  return {
    workspaceId: WORKSPACE_ID,
    cwd: CWD,
    kind: "worktree",
    worktreeRoot: CWD,
    isPaseoOwnedWorktree: true,
    mainRepoRoot: "/tmp/repo",
    ...overrides,
  };
}

function createRecord(overrides: Partial<StoredAgentRecord> & { id: string }): StoredAgentRecord {
  return {
    cwd: "/tmp/elsewhere",
    archivedAt: null,
    ...overrides,
  } as StoredAgentRecord;
}

function createSnapshot(
  overrides?: Partial<WorkspaceGitRuntimeSnapshot["git"]>,
): WorkspaceGitRuntimeSnapshot {
  return {
    cwd: CWD,
    git: {
      isGit: true,
      repoRoot: "/tmp/repo",
      mainRepoRoot: "/tmp/repo",
      currentBranch: "feature",
      headSha: "head",
      remoteUrl: "https://github.com/acme/repo.git",
      isPaseoOwnedWorktree: true,
      isDirty: false,
      baseRef: "main",
      aheadBehind: { ahead: 0, behind: 0 },
      upstreamRef: "origin/feature",
      aheadOfOrigin: 0,
      behindOfOrigin: 0,
      hasRemote: true,
      diffStat: { additions: 0, deletions: 0 },
      ...overrides,
    },
    forge: {
      featuresEnabled: true,
      authState: "authenticated",
      pullRequest: null,
      error: null,
    },
  };
}

function createLogger(): Logger {
  const logger = {
    child: () => logger,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  };
  return logger as unknown as Logger;
}

interface HarnessInput {
  threadFoldersEnabled?: (() => boolean) | null;
  workspaces?: ActiveWorkspaceRef[];
  retainedFactory?: ActiveWorkspaceRef[];
  records?: StoredAgentRecord[];
  recordsOnSecondList?: StoredAgentRecord[];
  recordsOnThirdList?: StoredAgentRecord[];
  workspaceLock?: null;
  getSnapshot?: () => Promise<WorkspaceGitRuntimeSnapshot | null>;
  ownershipAllowed?: boolean;
  realpath?: (path: string) => Promise<string>;
  findWorktreeLoss?: ReleaseDependencies["findWorktreeLoss"];
  archiveByScope?: () => Promise<ArchiveResult>;
  list?: () => Promise<StoredAgentRecord[]>;
  liveAgents?: Array<{ id: string; cwd: string; workspaceId?: string; internal: boolean }>;
}

function createHarness(input: HarnessInput = {}) {
  const records = input.records ?? [];
  let listCalls = 0;
  const list = vi.fn(async () => {
    if (input.list) return input.list();
    listCalls += 1;
    if (listCalls > 2 && input.recordsOnThirdList) {
      return input.recordsOnThirdList;
    }
    if (listCalls > 1 && input.recordsOnSecondList) {
      return input.recordsOnSecondList;
    }
    return records;
  });
  // Set only when the fake archive passed the lock hook and tore the record down.
  const teardown = { done: false };
  const getSnapshot = vi.fn(input.getSnapshot ?? (async () => createSnapshot()));
  const options: ReleaseOptions = {
    paseoHome: PASEO_HOME,
    daemonConfigStore: {} as ReleaseOptions["daemonConfigStore"],
    workspaceGitService: { getSnapshot } as unknown as ReleaseOptions["workspaceGitService"],
    github: {} as ReleaseOptions["github"],
    agentManager: {
      listAgents: vi.fn(() => input.liveAgents ?? []),
    } as unknown as ReleaseOptions["agentManager"],
    assertWorkspaceAutomationAllowed: vi.fn(async () => undefined),
    stopWorkspaceSetup: vi.fn(async () => undefined),
    agentStorage: { list } as unknown as ReleaseOptions["agentStorage"],
    terminalManager: {} as ReleaseOptions["terminalManager"],
    findWorkspaceIdForCwd: vi.fn(async () => null),
    listActiveWorkspaces: vi.fn(async () => input.workspaces ?? [createWorkspace()]),
    ...(input.retainedFactory
      ? { listRetainedFactoryWorkspaces: vi.fn(async () => input.retainedFactory ?? []) }
      : {}),
    getAutoArchivedChangeRequestUrl: vi.fn(async () => null),
    archiveWorkspaceRecord: vi.fn(async () => undefined),
    markWorkspaceArchiving: vi.fn(),
    clearWorkspaceArchiving: vi.fn(),
    emitWorkspaceUpdatesForWorkspaceIds: vi.fn(async () => undefined),
    ...(input.workspaceLock === null
      ? {}
      : {
          workspaceLock: {
            withLock: <T>(_workspaceId: string, fn: () => Promise<T>) => fn(),
          },
        }),
    ...(input.threadFoldersEnabled === null
      ? {}
      : { threadFoldersEnabled: input.threadFoldersEnabled ?? (() => true) }),
  };
  const archiveByScope = vi.fn(
    input.archiveByScope ??
      (async (_dependencies: unknown, request: ArchiveByScopeRequest): Promise<ArchiveResult> => {
        // As archiveByScope does: the hook runs under the lock, before any teardown.
        await request.assertNoThreads?.(WORKSPACE_ID);
        teardown.done = true;
        return {
          archivedAgentIds: [],
          archivedWorkspaceIds: [WORKSPACE_ID],
          removedDirectory: true,
        };
      }),
  );
  const isPaseoOwnedWorktreeCwd = vi.fn(async () => ({
    allowed: input.ownershipAllowed ?? true,
  }));
  const deps: ReleaseDependencies = {
    archiveByScope: archiveByScope as unknown as ReleaseDependencies["archiveByScope"],
    isPaseoOwnedWorktreeCwd:
      isPaseoOwnedWorktreeCwd as unknown as ReleaseDependencies["isPaseoOwnedWorktreeCwd"],
    killTerminalsForWorkspace:
      vi.fn() as unknown as ReleaseDependencies["killTerminalsForWorkspace"],
    realpath: vi.fn(input.realpath ?? (async (path: string) => path)),
    findWorktreeLoss: input.findWorktreeLoss ?? (async () => null),
  };
  const log = createLogger();
  return {
    archiveByScope,
    deps,
    getSnapshot,
    isPaseoOwnedWorktreeCwd,
    list,
    log,
    options,
    teardown,
  };
}

async function run(harness: ReturnType<typeof createHarness>): Promise<ReleaseOutcome> {
  return releaseWorktreeIfUnused({
    workspaceId: WORKSPACE_ID,
    options: harness.options,
    log: harness.log,
    deps: harness.deps,
  });
}

async function expectKept(input: HarnessInput, reason: string): Promise<void> {
  const harness = createHarness(input);
  const outcome = await run(harness);
  expect(harness.archiveByScope).not.toHaveBeenCalled();
  expect(outcome).toEqual({ kind: "kept", reason });
}

describe("releaseWorktreeIfUnused", () => {
  test("K0: the rule is off when threadFoldersEnabled is absent", async () => {
    await expectKept({ threadFoldersEnabled: null }, "feature-off");
  });

  test("K0: the rule is off when threadFoldersEnabled returns false", async () => {
    await expectKept({ threadFoldersEnabled: () => false }, "feature-off");
  });

  test("K1: a worktree made by hand is kept", async () => {
    await expectKept({ ownershipAllowed: false }, "not-vorteo-made");
  });

  test("K2a: a dirty worktree is kept", async () => {
    await expectKept({ getSnapshot: async () => createSnapshot({ isDirty: true }) }, "dirty");
  });

  test("K2b: a worktree whose dirtiness is unknown is kept", async () => {
    await expectKept({ getSnapshot: async () => createSnapshot({ isDirty: null }) }, "dirty");
  });

  test("K2c: a worktree with unpushed commits is kept", async () => {
    await expectKept(
      { getSnapshot: async () => createSnapshot({ aheadOfOrigin: 2 }) },
      "not-pushed",
    );
  });

  test("K2d: a worktree with no upstream is kept", async () => {
    await expectKept(
      { getSnapshot: async () => createSnapshot({ aheadOfOrigin: null }) },
      "not-pushed",
    );
  });

  test("K3a: another unarchived thread with this workspaceId keeps the worktree", async () => {
    await expectKept(
      { records: [createRecord({ id: "other", workspaceId: WORKSPACE_ID })] },
      "thread-inside",
    );
  });

  test("K3b: an unarchived thread of another record working inside the worktree keeps it", async () => {
    await expectKept(
      {
        records: [createRecord({ id: "planner", workspaceId: "ws-other", cwd: `${CWD}/plans` })],
      },
      "thread-inside",
    );
  });

  test("K3c: a thread in a sibling directory with the same prefix is not inside", async () => {
    const harness = createHarness({
      records: [createRecord({ id: "sibling", workspaceId: "ws-other", cwd: `${CWD}-other` })],
    });
    const outcome = await run(harness);
    expect(outcome).toEqual({ kind: "released" });
    expect(harness.archiveByScope).toHaveBeenCalledTimes(1);
  });

  test("K3d: a thread that appears while git is read keeps the worktree", async () => {
    const harness = createHarness({
      records: [],
      recordsOnSecondList: [createRecord({ id: "late", workspaceId: WORKSPACE_ID })],
    });
    const outcome = await run(harness);
    expect(harness.archiveByScope).not.toHaveBeenCalled();
    expect(outcome).toEqual({ kind: "kept", reason: "thread-inside" });
    expect(harness.list).toHaveBeenCalledTimes(2);
  });

  test("K4: a local checkout record is not a worktree", async () => {
    await expectKept({ workspaces: [createWorkspace({ kind: "local_checkout" })] }, "not-worktree");
  });

  test("K4: a directory record is not a worktree", async () => {
    await expectKept({ workspaces: [createWorkspace({ kind: "directory" })] }, "not-worktree");
  });

  test("K5: a record retained by a factory is kept", async () => {
    await expectKept(
      { retainedFactory: [createWorkspace({ workspaceId: "ws-factory" })] },
      "factory",
    );
  });

  test("K5b: a Factory record with another cwd in the same worktree root keeps it", async () => {
    await expectKept(
      {
        retainedFactory: [
          createWorkspace({ workspaceId: "ws-factory", cwd: `${CWD}/sub`, worktreeRoot: CWD }),
        ],
      },
      "factory",
    );
  });

  test("K6a: a worktree whose git state cannot be read is kept", async () => {
    await expectKept(
      {
        getSnapshot: async () => {
          throw new Error("git failed");
        },
      },
      "git-unreadable",
    );
  });

  test("K6b: a worktree with no snapshot is kept", async () => {
    await expectKept({ getSnapshot: async () => null }, "git-unreadable");
  });

  test("K11: a protected record is kept", async () => {
    await expectKept({ workspaces: [createWorkspace({ protected: true })] }, "protected");
  });

  test("K12: a record that is not active is kept", async () => {
    await expectKept({ workspaces: [] }, "not-found");
  });

  test("K13: a failed archive keeps the worktree and still resolves", async () => {
    const harness = createHarness({
      archiveByScope: async () => {
        throw new Error("archive failed");
      },
    });
    const outcome = await run(harness);
    expect(outcome).toEqual({ kind: "kept", reason: "archive-failed" });
    expect(harness.archiveByScope).toHaveBeenCalledTimes(1);
    expect(harness.log.warn).toHaveBeenCalled();
  });

  test("K14: a clean, pushed, Vorteo-made worktree with no thread inside is released", async () => {
    const harness = createHarness();
    const outcome = await run(harness);
    expect(outcome).toEqual({ kind: "released" });
    expect(harness.archiveByScope).toHaveBeenCalledTimes(1);
    expect(harness.archiveByScope.mock.calls[0]?.[1]).toEqual({
      scope: { kind: "workspace", workspaceId: WORKSPACE_ID },
      requestId: "last-thread-archived",
      assertNoThreads: expect.any(Function),
    });
    expect(harness.teardown.done).toBe(true);
    expect(harness.getSnapshot).toHaveBeenCalledWith(CWD, {
      force: true,
      afterInFlight: true,
      reason: "last-thread-archived",
    });
  });

  test("K15: archived and internal threads with this workspaceId are not inside", async () => {
    const harness = createHarness({
      records: [
        createRecord({
          id: "archived",
          workspaceId: WORKSPACE_ID,
          archivedAt: "2026-12-20T00:00:00Z",
        }),
        createRecord({ id: "internal", workspaceId: WORKSPACE_ID, internal: true }),
      ],
    });
    const outcome = await run(harness);
    expect(outcome).toEqual({ kind: "released" });
    expect(harness.archiveByScope).toHaveBeenCalledTimes(1);
  });

  test("K3e: a thread that appears after the last list and before the archive keeps the worktree", async () => {
    const harness = createHarness({
      records: [],
      recordsOnSecondList: [],
      recordsOnThirdList: [createRecord({ id: "late", workspaceId: WORKSPACE_ID })],
    });
    const outcome = await run(harness);
    expect(outcome).toEqual({ kind: "kept", reason: "thread-inside" });
    expect(harness.teardown.done).toBe(false);
    expect(harness.list).toHaveBeenCalledTimes(3);
  });

  test("K3f: a thread of another record reaching the worktree through a symbolic link keeps it", async () => {
    const harness = createHarness({
      records: [
        createRecord({ id: "linked", workspaceId: "ws-other", cwd: "/tmp/link-to-branch/plans" }),
      ],
      realpath: async (path) => (path === "/tmp/link-to-branch/plans" ? `${CWD}/plans` : path),
    });
    const outcome = await run(harness);
    expect(harness.archiveByScope).not.toHaveBeenCalled();
    expect(outcome).toEqual({ kind: "kept", reason: "thread-inside" });
  });

  test("K3g: a thread whose folder cannot be resolved keeps the worktree", async () => {
    const harness = createHarness({
      records: [createRecord({ id: "gone", workspaceId: "ws-other", cwd: "/tmp/gone" })],
      realpath: async (path) => {
        if (path === "/tmp/gone") throw new Error("ENOENT");
        return path;
      },
    });
    const outcome = await run(harness);
    expect(harness.archiveByScope).not.toHaveBeenCalled();
    expect(outcome).toEqual({ kind: "kept", reason: "thread-inside" });
  });

  test("X2: without the record's lifecycle lock the worktree is kept", async () => {
    await expectKept({ workspaceLock: null }, "no-lock");
  });

  test("K3h: a live thread that storage does not list yet keeps the worktree", async () => {
    await expectKept(
      { liveAgents: [{ id: "live-new", cwd: CWD, workspaceId: WORKSPACE_ID, internal: false }] },
      "thread-inside",
    );
  });

  test("K3i: a thread in another subfolder of the worktree keeps it when the record's cwd is a subfolder", async () => {
    await expectKept(
      {
        workspaces: [createWorkspace({ cwd: `${CWD}/apps/web`, worktreeRoot: CWD })],
        records: [createRecord({ id: "api", workspaceId: "ws-other", cwd: `${CWD}/packages/api` })],
      },
      "thread-inside",
    );
  });

  test("X3: the release passes the automation gate to the archive", async () => {
    const harness = createHarness();
    await run(harness);
    const dependencies = harness.archiveByScope.mock.calls[0]?.[0] as
      | { assertWorkspaceAutomationAllowed?: unknown }
      | undefined;
    expect(dependencies?.assertWorkspaceAutomationAllowed).toBe(
      harness.options.assertWorkspaceAutomationAllowed,
    );
  });

  test("X4: the release passes the setup stop to the archive", async () => {
    const harness = createHarness();
    await run(harness);
    const dependencies = harness.archiveByScope.mock.calls[0]?.[0] as
      | { stopWorkspaceSetup?: unknown }
      | undefined;
    expect(dependencies?.stopWorkspaceSetup).toBe(harness.options.stopWorkspaceSetup);
  });

  test("X5: a second release of the same record while one runs is kept", async () => {
    let releaseGitRead: () => void = () => undefined;
    const gitRead = new Promise<void>((resolveGitRead) => {
      releaseGitRead = resolveGitRead;
    });
    const harness = createHarness({
      getSnapshot: async () => {
        await gitRead;
        return createSnapshot();
      },
    });
    const first = run(harness);
    const second = run(harness);
    releaseGitRead();
    expect(await second).toEqual({ kind: "kept", reason: "already-running" });
    expect(await first).toEqual({ kind: "released" });
    expect(harness.archiveByScope).toHaveBeenCalledTimes(1);
  });

  test("X6: an archive that archived no record reports the record not found", async () => {
    const harness = createHarness({
      archiveByScope: async () => ({
        archivedAgentIds: [],
        archivedWorkspaceIds: [],
        removedDirectory: false,
      }),
    });
    expect(await run(harness)).toEqual({ kind: "kept", reason: "not-found" });
  });

  test("X7: every folder is inside a worktree at the filesystem root", () => {
    expect(worksInside({ cwd: "/foo", archivedAt: null }, { workspaceId: "ws", cwd: "/" })).toBe(
      true,
    );
  });

  test("X8: the rule turned off while git is read keeps the worktree", async () => {
    let enabled = true;
    await expectKept(
      {
        threadFoldersEnabled: () => enabled,
        getSnapshot: async () => {
          enabled = false;
          return createSnapshot();
        },
      },
      "feature-off",
    );
  });

  test("X9: a release asked for while one runs is run again when that one finds a thread inside", async () => {
    // The merged path archives threads back to back: release A reads the list before the last
    // archive, and release B, asked for meanwhile, finds A running.
    let releaseFirstList: () => void = () => undefined;
    const firstList = new Promise<void>((resolveFirstList) => {
      releaseFirstList = resolveFirstList;
    });
    let lists = 0;
    const harness = createHarness({
      list: async () => {
        lists += 1;
        if (lists === 1) {
          await firstList;
          return [createRecord({ id: "last", workspaceId: WORKSPACE_ID })];
        }
        return [];
      },
    });
    const first = run(harness);
    const second = run(harness);
    releaseFirstList();
    expect(await second).toEqual({ kind: "kept", reason: "already-running" });
    expect(await first).toEqual({ kind: "released" });
    expect(harness.archiveByScope).toHaveBeenCalledTimes(1);
  });

  test("K3j: a deleted folder outside the worktree does not keep it; a deleted folder under a linked parent does", async () => {
    function notFound(): Error {
      return Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
    const released = createHarness({
      records: [createRecord({ id: "stale", workspaceId: "ws-other", cwd: "/tmp/gone/deep" })],
      realpath: async (path) => {
        if (path === "/tmp/gone/deep" || path === "/tmp/gone") throw notFound();
        return path;
      },
    });
    expect(await run(released)).toEqual({ kind: "released" });

    const kept = createHarness({
      records: [
        createRecord({ id: "linked", workspaceId: "ws-other", cwd: "/tmp/link-to-branch/deleted" }),
      ],
      realpath: async (path) => {
        if (path === "/tmp/link-to-branch/deleted") throw notFound();
        return path === "/tmp/link-to-branch" ? CWD : path;
      },
    });
    expect(await run(kept)).toEqual({ kind: "kept", reason: "thread-inside" });
  });

  test("X1: a failed read before git is checked keeps the worktree and still resolves", async () => {
    const harness = createHarness();
    harness.options.listActiveWorkspaces = vi.fn(async () => {
      throw new Error("registry unreadable");
    });
    const outcome = await run(harness);
    expect(harness.archiveByScope).not.toHaveBeenCalled();
    expect(outcome).toEqual({ kind: "kept", reason: "check-failed" });
  });
});

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

// A merge needs an identity too, and a build machine has none of its own.
const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", [...IDENTITY, ...args], { cwd, stdio: "pipe" });
}

function commit(cwd: string): void {
  git(cwd, "-c", "commit.gpgsign=false", "commit", "-m", "change");
}

async function commitNestedRepository(worktree: string): Promise<void> {
  const tool = join(worktree, "tool");
  await write(tool, "main.txt", "tool");
  git(tool, "init", "-b", "main");
  git(tool, "add", ".");
  commit(tool);
  git(worktree, "add", "tool");
  commit(worktree);
}

async function createRepository(): Promise<{ main: string; worktree: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "worktree-release-")));
  tempDirs.push(root);
  const main = join(root, "main");
  const worktree = join(root, "worktree");
  await mkdir(main);
  git(main, "init", "-b", "main");
  await write(main, ".gitignore", ".env\nnode_modules\ndist\nnotes\n*.local\n");
  await write(main, "build/tracked.txt", "tracked");
  git(main, "add", ".");
  commit(main);
  git(main, "worktree", "add", "-b", "feature", worktree);
  return { main, worktree };
}

async function write(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

describe("ignored files", () => {
  async function release(repository: { main: string; worktree: string }) {
    const harness = createHarness({
      workspaces: [
        createWorkspace({
          cwd: repository.worktree,
          worktreeRoot: repository.worktree,
          mainRepoRoot: repository.main,
        }),
      ],
      getSnapshot: async () => createSnapshot({ mainRepoRoot: repository.main }),
      findWorktreeLoss,
    });
    const outcome = await run(harness);
    expect(harness.teardown.done).toBe(outcome.kind === "released");
    return outcome;
  }

  const KEPT: ReleaseOutcome = { kind: "kept", reason: "ignored-files" };
  const RELEASED: ReleaseOutcome = { kind: "released" };

  interface IgnoredFilesCase {
    name: string;
    arrange: (repository: { main: string; worktree: string }) => Promise<void>;
    expected: ReleaseOutcome;
  }

  const cases: IgnoredFilesCase[] = [
    {
      name: "an .env only in the worktree keeps it",
      arrange: ({ worktree }) => write(worktree, ".env", "A=1"),
      expected: KEPT,
    },
    {
      name: "an .env with the same bytes in the main checkout lets it go",
      arrange: async ({ main, worktree }) => {
        await write(main, ".env", "A=1");
        await write(worktree, ".env", "A=1");
      },
      expected: RELEASED,
    },
    {
      name: "an .env that differs from the main checkout's keeps it",
      arrange: async ({ main, worktree }) => {
        await write(main, ".env", "A=1");
        await write(worktree, ".env", "A=2");
      },
      expected: KEPT,
    },
    {
      name: "generated directories alone let it go",
      arrange: async ({ worktree }) => {
        await write(worktree, "node_modules/pkg/index.js", "code");
        await write(worktree, "packages/app/dist/index.js", "code");
      },
      expected: RELEASED,
    },
    {
      name: "an ignored file beside tracked files in a directory with a generated name keeps it",
      arrange: ({ worktree }) => write(worktree, "build/signing.local", "key"),
      expected: KEPT,
    },
    {
      name: "a file deep in an ignored directory keeps it",
      arrange: async ({ worktree }) => {
        await write(worktree, "notes/node_modules/pkg/index.js", "code");
        await write(worktree, "notes/2026/plan.md", "plan");
      },
      expected: KEPT,
    },
    {
      name: "an ignored link lets it go",
      arrange: async ({ main, worktree }) => {
        await write(main, "../shared.env", "A=1");
        await symlink(join(main, "../shared.env"), join(worktree, ".env"));
      },
      expected: RELEASED,
    },
    {
      name: "a main checkout whose .env is a link to the worktree's keeps it",
      arrange: async ({ main, worktree }) => {
        await write(worktree, ".env", "A=1");
        await symlink(join(worktree, ".env"), join(main, ".env"));
      },
      expected: KEPT,
    },
    {
      name: "a nested repository committed as a link keeps it",
      arrange: ({ worktree }) => commitNestedRepository(worktree),
      expected: KEPT,
    },
    {
      name: "a submodule that was never filled lets it go",
      arrange: async ({ worktree }) => {
        await commitNestedRepository(worktree);
        await rm(join(worktree, "tool"), { recursive: true });
        await mkdir(join(worktree, "tool"));
      },
      expected: RELEASED,
    },
    {
      name: "more ignored bytes than are compared keep it",
      arrange: async ({ main, worktree }) => {
        for (const root of [main, worktree]) {
          await write(root, "database.local", "");
          await truncate(join(root, "database.local"), 33 * 1024 * 1024);
        }
      },
      expected: KEPT,
    },
  ];

  test.each(cases)("$name", async ({ arrange, expected }) => {
    const repository = await createRepository();
    await arrange(repository);
    expect(await release(repository)).toEqual(expected);
  });

  // Root reads every directory, so the case cannot be made there.
  test.skipIf(process.getuid?.() === 0)("an unreadable ignored directory keeps it", async () => {
    const repository = await createRepository();
    const notes = join(repository.worktree, "notes");
    await write(repository.worktree, "notes/plan.md", "plan");
    await chmod(notes, 0o000);
    try {
      expect(await release(repository)).toEqual(KEPT);
    } finally {
      await chmod(notes, 0o700);
    }
  });
});

const DAY_MS = 24 * 60 * 60_000;
const LONG_AGO = "2026-01-02T00:00:00.000Z";
const HOST_ID = "srv_this_host";

function thread(overrides: Partial<StoredAgentRecord>): StoredAgentRecord {
  return {
    id: "thread",
    labels: {},
    lastStatus: "closed",
    updatedAt: LONG_AGO,
    archivedAt: LONG_AGO,
    ...overrides,
  } as StoredAgentRecord;
}

/** The archived record of a workspace that was opened on a worktree. */
function archivedWorkspace(cwd: string): WorkspacePlace {
  return {
    workspaceId: cwd,
    cwd,
    worktreeRoot: cwd,
    updatedAt: LONG_AGO,
    archivedAt: LONG_AGO,
  };
}

interface Arranged {
  main: string;
  worktree: string;
  surroundings: SurroundingsInput;
}

/** Everything Vorteo writes for a worktree it makes. */
async function markAsMade(main: string, worktree: string): Promise<void> {
  git(main, "worktree", "lock", "--reason", VORTEO_WORKTREE_LOCK_REASON, worktree);
  await writePaseoWorktreeMetadata(worktree, { baseRefName: "main", madeBy: HOST_ID });
}

/** A worktree Vorteo made, merged, clean and with one archived thread, eight days later. */
async function arrangeMerged(): Promise<Arranged> {
  const { main, worktree } = await createRepository();
  git(main, "update-ref", "refs/remotes/origin/main", "main");
  await markAsMade(main, worktree);
  await write(worktree, "node_modules/pkg/index.js", "code");
  const surroundings = {
    paseoHome: join(main, "../home"),
    hostId: HOST_ID,
    projectRoots: [main],
    threads: [placeOfThread(thread({ cwd: worktree }))],
    damaged: [],
    workspaces: [archivedWorkspace(worktree)],
    foldersInUse: [],
  };
  return { main, worktree, surroundings };
}

/** Leaves only Vorteo's lock, which the lock script also puts on worktrees made by hand. */
async function forgetWhoMadeIt({ main }: Arranged): Promise<void> {
  await rm(join(main, ".git/worktrees/worktree/paseo"), { recursive: true });
}

async function commitOnRemoteMain(main: string): Promise<void> {
  await write(main, "later.txt", "later");
  git(main, "add", ".");
  commit(main);
  git(main, "update-ref", "refs/remotes/origin/main", "main");
}

describe("examineWorktree", () => {
  async function examine({ main, worktree, surroundings }: Arranged): Promise<KeepReason | null> {
    const repository = await readRepository(main);
    const listed = repository.worktrees.find((candidate) => candidate.path === worktree);
    if (!listed) throw new Error("The worktree is not registered");
    const rules = { now: Date.now() + 8 * DAY_MS, idleMs: 7 * DAY_MS };
    const objects = () => execFileSync("git", ["count-objects", "-v"], { cwd: main }).toString();
    const before = objects();
    const places = await readSurroundings(surroundings);
    const { reason } = await examineWorktree(listed, repository, places, rules);
    // A look is read-only in every case.
    expect(objects()).toBe(before);
    return reason;
  }

  const cases: Array<{
    name: string;
    arrange: (arranged: Arranged) => void | Promise<void>;
    expected: KeepReason | null;
  }> = [
    { name: "a merged, clean, idle worktree may go", arrange: () => undefined, expected: null },
    {
      name: "an untracked file keeps it",
      arrange: ({ worktree }) => write(worktree, "draft.txt", "draft"),
      expected: "unsaved-files",
    },
    {
      name: "build output keeps it, because people keep files of their own there",
      arrange: ({ worktree }) => write(worktree, "dist/results.csv", "results"),
      expected: "ignored-files",
    },
    {
      name: "an ignored log keeps it",
      arrange: async ({ main, worktree }) => {
        await write(main, ".git/info/exclude", "*.log\n");
        await write(worktree, "audit.log", "audit");
      },
      expected: "ignored-files",
    },
    {
      name: "a commit that is not on the remote main keeps it",
      arrange: async ({ main, worktree }) => {
        await commitOnRemoteMain(main);
        await write(worktree, "feature.txt", "feature");
        git(worktree, "add", ".");
        commit(worktree);
      },
      expected: "unmerged",
    },
    {
      name: "a change made only in a merge commit keeps it",
      arrange: async ({ main, worktree }) => {
        await commitOnRemoteMain(main);
        git(worktree, "merge", "--no-ff", "--no-commit", "main");
        await write(worktree, "only-in-the-merge.txt", "edit");
        git(worktree, "add", ".");
        commit(worktree);
      },
      expected: "unmerged",
    },
    {
      name: "no remote main to compare with keeps it",
      arrange: ({ main }) => git(main, "update-ref", "-d", "refs/remotes/origin/main"),
      expected: "unknown",
    },
    {
      name: "a listed thread keeps it",
      arrange: ({ worktree, surroundings }) => {
        surroundings.threads = [placeOfThread(thread({ cwd: worktree, archivedAt: null }))];
      },
      expected: "thread-listed",
    },
    {
      name: "a workspace archived a day ago keeps it",
      arrange: ({ worktree, surroundings }) => {
        const archivedAt = new Date(Date.now() + 7 * DAY_MS).toISOString();
        surroundings.workspaces = [{ ...archivedWorkspace(worktree), archivedAt }];
      },
      expected: "recently-used",
    },
    {
      name: "a thread record that cannot be read keeps the worktree it was in",
      arrange: ({ worktree, surroundings }) => {
        surroundings.damaged = [{ cwd: null, folder: projectDirNameFromCwd(worktree) }];
      },
      expected: "damaged-record",
    },
    {
      name: "a thread record that cannot be read leaves other worktrees alone",
      arrange: ({ main, surroundings }) => {
        surroundings.damaged = [{ cwd: null, folder: projectDirNameFromCwd(main) }];
      },
      expected: null,
    },
    {
      name: "a Factory worker's worktree stays",
      arrange: ({ worktree, surroundings }) => {
        surroundings.threads = [
          placeOfThread(thread({ cwd: worktree, factoryRunnerProjectId: "project" })),
        ];
      },
      expected: "factory",
    },
    {
      name: "a worktree made by hand stays, although it carries Vorteo's lock",
      arrange: forgetWhoMadeIt,
      expected: "not-vorteo-made",
    },
    {
      name: "a worktree another installation made stays, although a workspace was opened on it here",
      arrange: ({ worktree }) =>
        writePaseoWorktreeMetadata(worktree, { baseRefName: "main", madeBy: "srv_another" }),
      expected: "not-vorteo-made",
    },
    {
      name: "a worktree the task script made may go once the thread that asked is archived",
      arrange: async (arranged) => {
        await forgetWhoMadeIt(arranged);
        await write(arranged.main, `.git/worktrees/worktree/${MADE_BY_THREAD_FILE}`, "maker\n");
        arranged.surroundings.threads = [placeOfThread(thread({ id: "maker", cwd: tmpdir() }))];
      },
      expected: null,
    },
    {
      name: "a worktree somebody else locked stays",
      arrange: ({ main, worktree }) => {
        git(main, "worktree", "unlock", worktree);
        git(main, "worktree", "lock", "--reason", "Mechanic hold", worktree);
      },
      expected: "locked",
    },
  ];

  test.each(cases)("$name", async ({ arrange, expected }) => {
    const arranged = await arrangeMerged();
    await arrange(arranged);
    expect(await examine(arranged)).toBe(expected);
  });
});

describe("readStorageReport", () => {
  async function report({ surroundings }: Arranged, stop: AbortSignal) {
    await mkdir(join(surroundings.paseoHome, "agents"), { recursive: true });
    return readStorageReport({ ...surroundings, idleDays: 7, measure: true, stop });
  }

  test("reads nothing after its time is up", async () => {
    const arranged = await arrangeMerged();
    expect(await report(arranged, AbortSignal.abort())).toMatchObject({
      stoppedEarly: true,
      worktrees: [],
      notLookedAt: [arranged.main],
    });
  });

  test("a stop during the look leaves out the answers it cut short", async () => {
    const arranged = await arrangeMerged();
    const stopped = new AbortController();
    const filter = () => {
      stopped.abort();
      return [];
    };
    arranged.surroundings.workspaces = Object.assign([], { filter });
    expect(await report(arranged, stopped.signal)).toMatchObject({
      stoppedEarly: true,
      worktrees: [],
      notLookedAt: [arranged.main, arranged.worktree],
    });
  });

  // Opening a pipe nobody writes to never ends, and an abort signal does not end it either.
  test.skipIf(process.platform === "win32")("a stop ends a read that hangs", async () => {
    const arranged = await arrangeMerged();
    const { main, worktree, surroundings } = arranged;
    const agents = join(surroundings.paseoHome, "agents");
    const pipes = [join(agents, "thread.json"), join(worktree, "node_modules/.package-lock.json")];
    await mkdir(agents, { recursive: true });
    execFileSync("mkfifo", pipes);
    const soon = () => AbortSignal.timeout(200);
    try {
      await expect(readSavedThreads(agents, soon())).rejects.toThrow();
      expect((await createMeasure(soon())(worktree)).installed).toBeNull();
      expect(await report(arranged, AbortSignal.timeout(2_000))).toMatchObject({
        stoppedEarly: true,
        damagedThreadRecords: 0,
        worktrees: [],
        notLookedAt: expect.arrayContaining([main]),
      });
    } finally {
      // Node could not end otherwise.
      for (const pipe of pipes) closeSync(openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK));
    }
  });

  // A read that blocks the whole process would hold up its time limit too.
  test.skipIf(process.platform === "win32")(
    "the command does not wait for a server ID",
    async () => {
      const { main, surroundings } = await arrangeMerged();
      const { paseoHome } = surroundings;
      await mkdir(join(paseoHome, "agents"), { recursive: true });
      await write(paseoHome, "projects/projects.json", "[]");
      await write(paseoHome, "projects/workspaces.json", "[]");
      execFileSync("mkfifo", [join(paseoHome, "server-id")]);
      const cwd = fileURLToPath(new URL("../../../", import.meta.url));
      const command = ["--import", "tsx", "--conditions=source", "scripts/storage-report.ts"];
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [...command, "--home", paseoHome, "--repo", main, "--json"],
        {
          cwd,
          env: { ...process.env, PASEO_SERVER_ID: "" },
          timeout: 25_000,
          killSignal: "SIGKILL",
        },
      );
      const { stoppedEarly, worktrees } = JSON.parse(stdout);
      expect({ stoppedEarly, seen: worktrees.length }).toEqual({ stoppedEarly: false, seen: 2 });
    },
  );
});

describe("openMergedWorktrees", () => {
  /** Two merged worktrees Vorteo made, in the order they are looked at, and an archived thread. */
  async function arrangeTwo() {
    const arranged = await arrangeMerged();
    const { main, worktree, surroundings } = arranged;
    const other = join(main, "../other");
    git(main, "worktree", "add", "-b", "other", other);
    await markAsMade(main, other);
    const [, first, second] = (await readRepository(main)).worktrees.map(({ path }) => path);
    if (!first || !second) throw new Error("The worktrees are not registered");
    surroundings.workspaces = [archivedWorkspace(first), archivedWorkspace(second)];
    const agents = join(surroundings.paseoHome, "agents");
    const saved = { ...thread({ cwd: worktree }), provider: "claude", createdAt: "2026-01-01" };
    await write(agents, "project/thread.json", JSON.stringify(saved));
    return { main, surroundings, first, second, agents };
  }

  type Two = Awaited<ReturnType<typeof arrangeTwo>>;

  function open(
    { main, surroundings, agents }: Two,
    {
      listDirectories = () => [],
      ...overrides
    }: Partial<MergedWorktreesOptions> & { listDirectories?: () => string[] } = {},
  ) {
    return openMergedWorktrees({
      idleDays: 7,
      paseoHome: surroundings.paseoHome,
      hostId: HOST_ID,
      projects: {
        list: async () => [{ kind: "git", rootPath: main, archivedAt: null }],
        loadedCleanly: async () => true,
      },
      workspaces: { list: async () => surroundings.workspaces, loadedCleanly: async () => true },
      workspaceLock: createWorkspaceLifecycleLock(),
      agentStorage: { list: async () => (await readSavedThreads(agents)).records },
      agentManager: { listAgents: () => [], isRestartDraining: () => false },
      terminals: { listDirectories, subscribeTerminalsChanged: () => () => undefined },
      onRemoved: () => undefined,
      logger: createLogger(),
      now: () => Date.now() + 8 * DAY_MS,
      ...overrides,
    } as unknown as MergedWorktreesOptions);
  }

  /** Where Git has the worktrees, each with its lock. */
  async function registered({ main }: Two) {
    const [, ...worktrees] = (await readRepository(main)).worktrees;
    return worktrees.map(({ path, lockReason }) => ({ path, lockReason }));
  }

  const inPlace = (path: string) => ({ path, lockReason: VORTEO_WORKTREE_LOCK_REASON });

  // How often a look has asked which folders are in use, at two moments of the first removal.
  const BEFORE_IT_MOVES = 4;
  const LAST_LOOK = 6;

  test("removes the folder, keeps the branch and leaves the thread's record alone", async () => {
    const arranged = await arrangeTwo();
    const record = join(arranged.agents, "project/thread.json");
    const before = await readFile(record, "utf8");
    expect(await open(arranged).look()).toEqual([arranged.first, arranged.second]);
    expect(await registered(arranged)).toEqual([]);
    expect(existsSync(arranged.first)).toBe(false);
    expect(() => git(arranged.main, "rev-parse", "--verify", "feature")).not.toThrow();
    expect(await readFile(record, "utf8")).toBe(before);
  });

  test.each(["projects", "workspaces"] as const)(
    "removes nothing when the saved %s could not be read",
    async (list) => {
      const arranged = await arrangeTwo();
      const unreadable = { list: async () => [], loadedCleanly: async () => false };
      const lists = list === "projects" ? { projects: unreadable } : { workspaces: unreadable };
      const merged = open(arranged, lists);
      await expect(merged.look()).rejects.toThrow("could not be");
      expect(await registered(arranged)).toHaveLength(2);
    },
  );

  test("somebody who comes during the last checks keeps the worktree", async () => {
    const arranged = await arrangeTwo();
    let asked = 0;
    const listDirectories = () => (++asked < LAST_LOOK ? [] : [arranged.first]);
    expect(await open(arranged, { listDirectories }).look()).toEqual([arranged.second]);
    expect(await registered(arranged)).toEqual([inPlace(arranged.first)]);
  });

  // The second one is written by a process that still has the folder open after it moved.
  test.each([
    { when: "before the folder moves", moment: BEFORE_IT_MOVES, suffix: "" },
    { when: "after its files were read there", moment: LAST_LOOK, suffix: ASIDE_SUFFIX },
  ])("an ignored file that comes $when keeps the worktree", async ({ moment, suffix }) => {
    const arranged = await arrangeTwo();
    let asked = 0;
    const listDirectories = () => {
      if (++asked === moment) writeFileSync(join(arranged.first + suffix, ".env"), "KEY=1");
      return [];
    };
    expect(await open(arranged, { listDirectories }).look()).toEqual([arranged.second]);
    expect(await registered(arranged)).toEqual([inPlace(arranged.first)]);
    expect(await readFile(join(arranged.first, ".env"), "utf8")).toBe("KEY=1");
  });

  test("a worktree Git refuses to delete comes back whole", async () => {
    const arranged = await arrangeTwo();
    let asked = 0;
    const listDirectories = () => {
      asked += 1;
      return [];
    };
    // Asked right after the last check, when only Git is left to say no.
    const isRestartDraining = () => {
      const gitFile = join(arranged.first + ASIDE_SUFFIX, ".git");
      if (asked === LAST_LOOK) rmSync(gitFile, { force: true });
      return false;
    };
    const agentManager = { listAgents: () => [], isRestartDraining };
    expect(await open(arranged, { listDirectories, agentManager }).look()).toEqual([
      arranged.second,
    ]);
    expect(await registered(arranged)).toEqual([inPlace(arranged.first)]);
    expect(existsSync(join(arranged.first, ".git"))).toBe(true);
    expect(await readdir(join(arranged.surroundings.paseoHome, "worktree-removals"))).toEqual([]);
  });

  test("a terminal that was closed a day ago keeps the worktree", async () => {
    const arranged = await arrangeTwo();
    let days = 8;
    let terminals = [arranged.first];
    const merged = open(arranged, {
      listDirectories: () => terminals,
      now: () => Date.now() + days * DAY_MS,
    });
    expect(await merged.look()).toEqual([arranged.second]);
    terminals = [];
    days += 1;
    expect(await merged.look()).toEqual([]);
    days += 7;
    expect(await merged.look()).toEqual([arranged.first]);
  });

  test("a worktree that cannot be removed does not stop the look", async () => {
    const arranged = await arrangeTwo();
    await mkdir(arranged.first + ASIDE_SUFFIX);
    expect(await open(arranged).look()).toEqual([arranged.second]);
    expect(await registered(arranged)).toEqual([inPlace(arranged.first)]);
  });

  describe("after a crash", () => {
    /** A Host that starts again, with the setting off unless days are given. */
    async function restart(arranged: Two, idleDays: number | null = null): Promise<void> {
      const merged = open(arranged, { idleDays });
      merged.start();
      await merged.stop();
    }

    const cutOffLastCheck = ({ main, first, surroundings }: Two) =>
      openRemovals(surroundings.paseoHome, createLogger()).setAside(main, first);

    async function noteFile({ surroundings }: Two): Promise<string> {
      const notes = join(surroundings.paseoHome, "worktree-removals");
      const [note = ""] = await readdir(notes);
      return join(notes, note);
    }

    /** Cut off while the folder was being deleted, from the file Git needs to know it on. */
    async function cutOffDeletion(arranged: Two): Promise<Removal> {
      const removal = await cutOffLastCheck(arranged);
      await writeFile(await noteFile(arranged), JSON.stringify({ ...removal, decided: true }));
      await rm(join(removal.aside, ".git"));
      await rm(join(removal.aside, ".gitignore"));
      return removal;
    }

    test("a worktree set aside for its last check goes back", async () => {
      const arranged = await arrangeTwo();
      const { first, second } = arranged;
      await cutOffLastCheck(arranged);
      expect(existsSync(first)).toBe(false);
      await restart(arranged);
      expect(await registered(arranged)).toEqual([inPlace(first), inPlace(second)]);
      expect(await readFile(join(first, "build/tracked.txt"), "utf8")).toBe("tracked");
    });

    const unclear: Array<{ what: string; arrange: (arranged: Two) => Promise<void> }> = [
      {
        what: "somebody else's folder is in the second place, and the worktree never moved",
        arrange: async (arranged) => {
          const { aside, linkFile, link }: Removal = await cutOffLastCheck(arranged);
          await rename(aside, arranged.first);
          await writeFile(linkFile, link);
          await write(aside, "mine.txt", "mine");
        },
      },
      {
        what: "Git no longer knows the worktree",
        arrange: async (arranged) => {
          const { linkFile } = await cutOffLastCheck(arranged);
          await rm(dirname(linkFile), { recursive: true });
        },
      },
      {
        what: "the half-deleted folder belongs to another checkout",
        arrange: async (arranged) => {
          const { aside } = await cutOffDeletion(arranged);
          await writeFile(join(aside, ".git"), await readFile(join(arranged.second, ".git")));
        },
      },
      {
        what: "another folder replaced the half-deleted one",
        arrange: async (arranged) => {
          const { aside } = await cutOffDeletion(arranged);
          await write(`${aside}-new`, "mine.txt", "mine");
          await rm(aside, { recursive: true });
          await rename(`${aside}-new`, aside);
        },
      },
      {
        what: "a link to the worktree is in the second place",
        arrange: async (arranged) => {
          const { aside } = await cutOffLastCheck(arranged);
          await rename(aside, `${aside}-moved`);
          await symlink(`${aside}-moved`, aside);
        },
      },
      {
        what: "a link that leads nowhere is in the usual place",
        arrange: async (arranged) => {
          await cutOffDeletion(arranged);
          await symlink(`${arranged.first}-nowhere`, arranged.first);
        },
      },
      {
        what: "the half-deleted folder is back in the usual place and Git no longer knows it",
        arrange: async (arranged) => {
          const { aside, linkFile } = await cutOffDeletion(arranged);
          await rename(aside, arranged.first);
          await rm(dirname(linkFile), { recursive: true });
        },
      },
    ];

    test.each(unclear)("nothing changes when $what", async ({ arrange }) => {
      const arranged = await arrangeTwo();
      await arrange(arranged);
      const inside = async (folder: string) => existsSync(folder) && (await readdir(folder));
      const state = async () => ({
        listed: await registered(arranged),
        usual: await inside(arranged.first),
        aside: await inside(arranged.first + ASIDE_SUFFIX),
        note: await readFile(await noteFile(arranged), "utf8"),
      });
      const before = await state();
      await restart(arranged, 7);
      expect(await state()).toEqual(before);
    });

    test("a new worktree in the place of a deleted one stays, and the note goes", async () => {
      const arranged = await arrangeTwo();
      const { main, first, surroundings } = arranged;
      const { aside, linkFile } = await cutOffDeletion(arranged);
      git(main, "worktree", "add", "-b", "again", first);
      await rm(aside, { recursive: true });
      await rm(dirname(linkFile), { recursive: true });
      await restart(arranged);
      expect(await readdir(join(surroundings.paseoHome, "worktree-removals"))).toEqual([]);
      expect(await registered(arranged)).toContainEqual(expect.objectContaining({ path: first }));
      expect(await readFile(join(first, "build/tracked.txt"), "utf8")).toBe("tracked");
    });

    test("a half-deleted worktree stays as it is while the setting is off", async () => {
      const arranged = await arrangeTwo();
      const { aside } = await cutOffDeletion(arranged);
      const before = await readdir(aside);
      await restart(arranged);
      expect(await readdir(aside)).toEqual(before);
      expect(await registered(arranged)).toContainEqual(inPlace(aside));
    });

    test("a half-deleted worktree comes back and is checked like any other", async () => {
      const arranged = await arrangeTwo();
      const { aside } = await cutOffDeletion(arranged);
      const unreadable = { list: async () => [], loadedCleanly: async () => false };
      await expect(open(arranged, { workspaces: unreadable }).look()).rejects.toThrow("could not");
      expect(await registered(arranged)).toContainEqual(inPlace(arranged.first));
      expect(await readFile(join(arranged.first, ".gitignore"), "utf8")).toContain("node_modules");
      expect(await open(arranged).look()).toEqual([arranged.first, arranged.second]);
      expect(existsSync(aside)).toBe(false);
    });

    test("a file somebody added to a half-deleted worktree keeps it", async () => {
      const arranged = await arrangeTwo();
      const { aside } = await cutOffDeletion(arranged);
      await write(aside, "notes/new.md", "new");
      expect(await open(arranged).look()).toEqual([arranged.second]);
      expect(await readFile(join(arranged.first, "notes/new.md"), "utf8")).toBe("new");
    });
  });

  test("a workspace that is being restored keeps its worktree", async () => {
    const arranged = await arrangeTwo();
    const workspace = archivedWorkspace(arranged.first);
    arranged.surroundings.workspaces = [workspace, archivedWorkspace(arranged.second)];
    const lock = createWorkspaceLifecycleLock();
    let asked = () => {};
    const waiting = new Promise<void>((resolve) => {
      asked = resolve;
    });
    void lock.withLock(workspace.workspaceId, async () => {
      await waiting;
      workspace.archivedAt = null;
    });
    const workspaceLock: MergedWorktreesOptions["workspaceLock"] = {
      withLock: (workspaceId, fn) => {
        asked();
        return lock.withLock(workspaceId, fn);
      },
    };
    expect(await open(arranged, { workspaceLock }).look()).toEqual([arranged.second]);
  });
});
