import { execFileSync } from "node:child_process";

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";

import { tmpdir } from "node:os";

import path from "node:path";

import pino, { type Logger } from "pino";

import { afterEach, describe, expect, test, vi } from "vitest";

import type { ForgeService } from "../services/forge-service.js";

import { createRealpathAwarePathMatcher } from "../utils/path.js";

import { getPaseoWorktreeMetadataPath } from "../utils/worktree-metadata.js";

import { archiveCommand } from "./worktree/commands.js";

import { createWorktree, listPaseoWorktrees, type WorktreeConfig } from "../utils/worktree.js";

import { AgentManager, type ManagedAgent } from "./agent/agent-manager.js";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";

import { AgentStorage, type StoredAgentRecord } from "./agent/agent-storage.js";
import {
  createPersistedWorkspaceRecord,
  FileBackedWorkspaceRegistry,
} from "./workspace-registry.js";
import { createWorkspaceLifecycleLock } from "./workspace-lifecycle/lock.js";

import type { WorkspaceGitService } from "./workspace-git-service.js";

import { PreviewBrokerRestarter } from "./preview-broker-restart.js";
import type { PreviewBrokerStatus } from "./preview-broker-status.js";
import { PreviewsService } from "./previews/service.js";
import { PreviewStore } from "./previews/store.js";
import {
  archiveByScope,
  type ActiveWorkspaceRef,
  type ArchiveDependencies,
  type ArchiveResult,
  resolveWorkspaceIdAtPath,
  type WorktreeFilesPolicy,
} from "./workspace-archive-service.js";

import { WorkspaceAutomationBlockedError } from "./workspace-automation-gate.js";

const cleanupPaths: string[] = [];

afterEach(() => {
  for (const target of cleanupPaths.splice(0)) {
    rmSync(target, { recursive: true, force: true });
  }
});

function createLogger(): Logger {
  const logger = pino({ level: "silent" });
  vi.spyOn(logger, "info").mockImplementation(() => undefined);
  vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  vi.spyOn(logger, "error").mockImplementation(() => undefined);
  return logger;
}

function createGitHubServiceStub(): ForgeService {
  return {
    listPullRequests: async () => [],
    listIssues: async () => [],
    searchIssuesAndPrs: async () => ({
      items: [],
      featuresEnabled: true,
      githubFeaturesEnabled: true,
    }),
    getPullRequest: async ({ number }) => ({
      number,
      title: `PR ${number}`,
      url: `https://github.com/acme/repo/pull/${number}`,
      state: "OPEN",
      body: null,
      baseRefName: "main",
      headRefName: `pr-${number}`,
      labels: [],
    }),
    getPullRequestHeadRef: async ({ number }) => `pr-${number}`,
    getPullRequestCheckoutTarget: async ({ number }) => ({
      number,
      baseRefName: "main",
      headRefName: `pr-${number}`,
      headOwnerLogin: null,
      headRepositorySshUrl: null,
      headRepositoryUrl: null,
      isCrossRepository: false,
    }),
    getCurrentPullRequestStatus: async () => null,
    createPullRequest: async () => ({
      number: 1,
      url: "https://github.com/acme/repo/pull/1",
    }),
    mergePullRequest: async () => ({ success: true }),
    isAuthenticated: async () => true,
    invalidate: () => {},
  };
}

function createGitRepo(): { tempDir: string; repoDir: string } {
  const tempDir = mkdtempSync(path.join(tmpdir(), "workspace-archive-service-"));
  cleanupPaths.push(tempDir);
  const repoDir = path.join(tempDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@getpaseo.local"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "user.name", "Paseo Test"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "initial"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  return { tempDir, repoDir };
}

function runGit(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
  return execFileSync("git", [...identity, "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "pipe",
  }).toString();
}

async function createPaseoOwnedWorktree(
  repoDir: string,
  paseoHome: string,
  worktreeSlug: string,
): Promise<WorktreeConfig> {
  return createWorktree({
    cwd: repoDir,
    worktreeSlug,
    source: {
      kind: "branch-off",
      baseBranch: "main",
      branchName: worktreeSlug,
    },

    paseoHome,
  });
}

interface ArchiveDepsInput {
  paseoHome: string;
  activeWorkspaces: ActiveWorkspaceRef[];
  paseoWorktreesBaseRoot?: string;
  findWorkspaceIdForCwd?: (cwd: string) => Promise<string | null>;
}

interface ArchiveTestDependencies extends ArchiveDependencies {
  activeWorkspaces: ActiveWorkspaceRef[];
  archivedAgentIds: string[];
  archivedSnapshotIds: string[];
}

function createArchiveDeps(input: ArchiveDepsInput): ArchiveTestDependencies {
  const archivedWorkspaceIds = new Set<string>();
  const active = [...input.activeWorkspaces];
  const archivedAgentIds: string[] = [];
  const archivedSnapshotIds: string[] = [];

  return {
    paseoHome: input.paseoHome,
    paseoWorktreesBaseRoot: input.paseoWorktreesBaseRoot,
    github: createGitHubServiceStub(),
    workspaceGitService: {
      getSnapshot: vi.fn(async () => null),
      invalidateWorktrees: () => {},
    } as unknown as Pick<WorkspaceGitService, "getSnapshot" | "invalidateWorktrees">,
    agentManager: {
      listAgents: () => [],
      getAgent: () => null,
      archiveAgent: vi.fn(async (agentId: string) => {
        archivedAgentIds.push(agentId);
        return { archivedAt: new Date().toISOString() };
      }),
      archiveSnapshot: vi.fn(async (agentId: string, _archivedAt: string) => {
        archivedSnapshotIds.push(agentId);
        return {};
      }),
    },
    agentStorage: {
      listByWorkspace: async (): Promise<StoredAgentRecord[]> => [],
    } as Pick<AgentStorage, "listByWorkspace">,
    findWorkspaceIdForCwd: input.findWorkspaceIdForCwd ?? vi.fn(async () => null),
    listActiveWorkspaces: async () =>
      active.filter((workspace) => !archivedWorkspaceIds.has(workspace.workspaceId)),
    archiveWorkspaceRecord: async (workspaceId: string) => {
      archivedWorkspaceIds.add(workspaceId);
      const index = active.findIndex((workspace) => workspace.workspaceId === workspaceId);
      if (index !== -1) {
        active.splice(index, 1);
      }
    },
    emitWorkspaceUpdatesForWorkspaceIds: vi.fn(async () => {}),
    markWorkspaceArchiving: vi.fn(),
    clearWorkspaceArchiving: vi.fn(),
    killTerminalsForWorkspace: vi.fn(async () => {}),
    sessionLogger: createLogger(),
    activeWorkspaces: active,
    archivedAgentIds,
    archivedSnapshotIds,
  };
}

function assertArchiveResult(
  result: ArchiveResult,
  expected: {
    archivedWorkspaceIds: string[];
    removedDirectory: boolean;
  },
): void {
  expect(result.archivedWorkspaceIds).toEqual(expected.archivedWorkspaceIds);
  expect(result.removedDirectory).toBe(expected.removedDirectory);
}

describe("archiveByScope", () => {
  test.each(["workspace", "worktree"] as const)(
    "%s archive preserves a restored external worktree despite its marker",
    async (kind) => {
      const { tempDir, repoDir } = createGitRepo();
      const paseoHome = path.join(tempDir, ".paseo");
      const recordedPath = path.join(tempDir, "external");
      execFileSync("git", ["worktree", "add", "-b", "external", recordedPath], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["worktree", "remove", recordedPath], { cwd: repoDir, stdio: "pipe" });
      const restored = await createWorktree({
        cwd: repoDir,
        paseoHome,
        worktreeSlug: "external",
        worktreePath: recordedPath,
        source: { kind: "restore", branchName: "external", baseRef: "main" },
      });
      expect(existsSync(await getPaseoWorktreeMetadataPath(restored.worktreePath))).toBe(true);
      const workspaceId = "external-workspace";
      const result = await archiveByScope(
        createArchiveDeps({
          paseoHome,
          activeWorkspaces: [
            {
              workspaceId,
              cwd: restored.worktreePath,
              kind: "worktree",
              worktreeRoot: restored.worktreePath,
              mainRepoRoot: repoDir,
              isPaseoOwnedWorktree: false,
            },
          ],
        }),
        {
          scope:
            kind === "workspace"
              ? { kind, workspaceId }
              : { kind, targetPath: restored.worktreePath },
          requestId: "archive-external",
        },
      );
      expect(result.removedDirectory).toBe(false);
      expect(existsSync(restored.worktreePath)).toBe(true);
      expect(result.archivedWorkspaceIds).toEqual([workspaceId]);
    },
  );

  test("workspace scope archives the record and removes the directory on last reference", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "last-ref-workspace");
    const workspaceId = "ws-last-ref";

    const result = await archiveByScope(
      createArchiveDeps({
        paseoHome,
        activeWorkspaces: [
          {
            workspaceId,
            cwd: worktree.worktreePath,
            kind: "worktree",
          },
        ],
      }),
      {
        scope: { kind: "workspace", workspaceId },
        requestId: "req-last-ref-workspace",
      },
    );

    assertArchiveResult(result, {
      archivedWorkspaceIds: [workspaceId],
      removedDirectory: true,
    });
    expect(existsSync(worktree.worktreePath)).toBe(false);
  });

  // A tracked "a.txt", and ignored places to put things in.
  async function createWorktreeWithIgnoreRules() {
    const { tempDir, repoDir } = createGitRepo();
    writeFileSync(path.join(repoDir, ".gitignore"), ".env\nnode_modules/\ntarget/\nvenv/\n");
    writeFileSync(path.join(repoDir, "a.txt"), "a");
    runGit(repoDir, "add", ".");
    runGit(repoDir, "commit", "-m", "files");
    const paseoHome = path.join(tempDir, ".paseo");
    const { worktreePath } = await createPaseoOwnedWorktree(repoDir, paseoHome, "work");
    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [{ workspaceId: "ws", cwd: worktreePath, kind: "worktree" }],
    });
    const archive = (worktreeFiles?: WorktreeFilesPolicy) =>
      archiveByScope(deps, {
        scope: { kind: "workspace", workspaceId: "ws" },
        requestId: "req-loss",
        worktreeFiles,
      });
    return { deps, repoDir, worktreePath, archive };
  }

  test.each<[string, string, (worktree: string) => void]>([
    ["an ignored file", ".env", (worktree) => writeFileSync(path.join(worktree, ".env"), "A=1")],
    ["a new file", "new.txt", (worktree) => writeFileSync(path.join(worktree, "new.txt"), "x")],
    ["an edit", "a.txt", (worktree) => writeFileSync(path.join(worktree, "a.txt"), "changed")],
    [
      "an edit Git was told to overlook",
      "a.txt",
      (worktree) => {
        runGit(worktree, "update-index", "--skip-worktree", "a.txt");
        writeFileSync(path.join(worktree, "a.txt"), "local");
      },
    ],
    [
      "a commit on no branch",
      "1 commit(s) on no branch",
      (worktree) => {
        runGit(worktree, "checkout", "--detach");
        runGit(worktree, "commit", "--allow-empty", "-m", "only here");
      },
    ],
    [
      "a repository of its own",
      ".git/",
      (worktree) => {
        rmSync(path.join(worktree, ".git"));
        runGit(worktree, "init");
        runGit(worktree, "add", ".");
        runGit(worktree, "commit", "-m", "only here");
      },
    ],
    [
      "an ignored file beside a branch without commits",
      ".env",
      (worktree) => {
        runGit(worktree, "checkout", "--orphan", "empty");
        writeFileSync(path.join(worktree, ".env"), "A=1");
      },
    ],
    [
      "changes a merge set aside",
      "autostash",
      (worktree) => {
        runGit(worktree, "commit", "--allow-empty", "-m", "ours");
        runGit(worktree, "branch", "theirs", "HEAD~1");
        runGit(worktree, "checkout", "theirs");
        runGit(worktree, "commit", "--allow-empty", "-m", "theirs");
        runGit(worktree, "checkout", "work");
        writeFileSync(path.join(worktree, "a.txt"), "set aside");
        runGit(worktree, "merge", "--autostash", "--no-commit", "-s", "ours", "theirs");
      },
    ],
    [
      "an ignored folder whose cache mark is not the standard's",
      "target/",
      (worktree) => {
        mkdirSync(path.join(worktree, "target"));
        writeFileSync(path.join(worktree, "target", "CACHEDIR.TAG"), "mine");
      },
    ],
    [
      "a repository inside it",
      "tool/",
      (worktree) => {
        const nested = path.join(worktree, "tool");
        mkdirSync(nested);
        runGit(nested, "init");
        writeFileSync(path.join(nested, "file"), "x");
      },
    ],
  ])("archives the record and keeps a worktree with %s", async (_what, named, arrange) => {
    const { worktreePath, archive } = await createWorktreeWithIgnoreRules();
    arrange(worktreePath);

    const result = await archive();

    assertArchiveResult(result, { archivedWorkspaceIds: ["ws"], removedDirectory: false });
    expect(result.directoryLeftBehind?.reason).toContain(named);
    expect(existsSync(worktreePath)).toBe(true);
  });

  test("removes a worktree that holds only what a tool makes again and keeps its branch", async () => {
    const { repoDir, worktreePath, archive } = await createWorktreeWithIgnoreRules();
    for (const [directory, file, content] of [
      ["node_modules", "index.js", "x"],
      ["target", "CACHEDIR.TAG", "Signature: 8a477f597d28d172789f06886806bc55\n"],
      ["target", "program", "x"],
      ["venv", "pyvenv.cfg", "home = /usr/bin\nversion = 3.14.0\n"],
      ["venv", "python", "x"],
    ] as const) {
      mkdirSync(path.join(worktreePath, directory), { recursive: true });
      writeFileSync(path.join(worktreePath, directory, file), content);
    }
    // A submodule left out by a sparse checkout has no folder.
    const head = runGit(worktreePath, "rev-parse", "HEAD").trim();
    runGit(worktreePath, "update-index", "--add", "--cacheinfo", `160000,${head},library`);
    runGit(worktreePath, "commit", "-m", "submodule");
    runGit(worktreePath, "update-index", "--skip-worktree", "library");

    assertArchiveResult(await archive("require_safe"), {
      archivedWorkspaceIds: ["ws"],
      removedDirectory: true,
    });
    expect(existsSync(worktreePath)).toBe(false);
    expect(runGit(repoDir, "branch", "--list", "work")).toContain("work");
  });

  test("refuses before archiving anything, and deletes the files only when told to", async () => {
    const { deps, worktreePath, archive } = await createWorktreeWithIgnoreRules();
    writeFileSync(path.join(worktreePath, ".env"), "A=1");

    await expect(archive("require_safe")).rejects.toThrow(/\.env.*nothing was archived/);
    expect(deps.activeWorkspaces).toHaveLength(1);
    expect(existsSync(path.join(worktreePath, ".env"))).toBe(true);

    assertArchiveResult(await archive("discard"), {
      archivedWorkspaceIds: ["ws"],
      removedDirectory: true,
    });
    expect(existsSync(worktreePath)).toBe(false);
  });

  test("keeps even a clean worktree when asked to", async () => {
    const { worktreePath, archive } = await createWorktreeWithIgnoreRules();

    assertArchiveResult(await archive("keep"), {
      archivedWorkspaceIds: ["ws"],
      removedDirectory: false,
    });
    expect(existsSync(worktreePath)).toBe(true);
  });

  test("workspace scope archives the record but leaves a plugin-placed directory whose marker is gone", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "unproven-workspace",
      source: { kind: "branch-off", baseBranch: "main", branchName: "unproven-workspace" },
      paseoHome,
      worktreePath: path.join(tempDir, "placed-worktree"),
    });
    // Remove the ownership marker: no proof remains for this path.
    rmSync(await getPaseoWorktreeMetadataPath(worktree.worktreePath), { force: true });
    const workspaceId = "ws-unproven";

    const logs: Array<{ targetPath: string; msg: string }> = [];
    const dependencies = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [{ workspaceId, cwd: worktree.worktreePath, kind: "worktree" }],
    });
    dependencies.sessionLogger = pino(
      { level: "warn" },
      {
        write(message) {
          logs.push(JSON.parse(message));
        },
      },
    );
    const result = await archiveByScope(dependencies, {
      scope: { kind: "workspace", workspaceId },
      requestId: "req-unproven-workspace",
    });

    assertArchiveResult(result, { archivedWorkspaceIds: [workspaceId], removedDirectory: false });
    expect(result.directoryLeftBehind?.path).toBe(worktree.worktreePath);
    expect(result.directoryLeftBehind?.reason).toContain("no ownership proof");
    expect(existsSync(worktree.worktreePath)).toBe(true);
    expect(logs).toContainEqual(
      expect.objectContaining({
        targetPath: worktree.worktreePath,
        msg: expect.stringContaining("no ownership proof"),
      }),
    );
  });

  test("archives a plugin-placed worktree by its discovered directory name", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktreePath = path.join(tempDir, "sibling-feature");
    await createWorktree({
      cwd: repoDir,
      paseoHome,
      worktreePath,
      worktreeSlug: "original-slug",
      source: { kind: "branch-off", branchName: "feature", baseBranch: "main" },
    });
    const dependencies = createArchiveDeps({ paseoHome, activeWorkspaces: [] });
    const result = await archiveCommand(
      {
        ...dependencies,
        workspaceGitService: {
          ...dependencies.workspaceGitService,
          listWorktrees: (cwd) => listPaseoWorktrees({ cwd, paseoHome }),
        },
      },
      {
        repoRoot: repoDir,
        worktreeSlug: "sibling-feature",
        scope: "worktree",
        requestId: "slug-archive",
      },
    );
    expect(result).toEqual({ ok: true, removedAgents: [] });
    expect(existsSync(worktreePath)).toBe(false);
  });

  test("workspace scope deletes a plugin-placed directory on registry proof even with the marker gone", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "registry-proven-workspace",
      source: {
        kind: "branch-off",
        baseBranch: "main",
        branchName: "registry-proven-workspace",
      },
      paseoHome,
      worktreePath: path.join(tempDir, "placed-worktree"),
    });
    rmSync(await getPaseoWorktreeMetadataPath(worktree.worktreePath), { force: true });
    const workspaceId = "ws-registry-proven";

    const result = await archiveByScope(
      createArchiveDeps({
        paseoHome,
        activeWorkspaces: [
          {
            workspaceId,
            cwd: worktree.worktreePath,
            kind: "worktree",
            isPaseoOwnedWorktree: true,
            worktreeRoot: worktree.worktreePath,
            mainRepoRoot: repoDir,
          },
        ],
      }),
      { scope: { kind: "workspace", workspaceId }, requestId: "req-registry-proven-workspace" },
    );

    assertArchiveResult(result, { archivedWorkspaceIds: [workspaceId], removedDirectory: true });
    expect(result.directoryLeftBehind).toBeUndefined();
    expect(existsSync(worktree.worktreePath)).toBe(false);
  });

  test("a workspace restored before its folder is removed keeps the folder", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "restored-mid-archive");
    const workspaceId = "ws-restored-mid-archive";
    const record: ActiveWorkspaceRef = {
      workspaceId,
      cwd: worktree.worktreePath,
      kind: "worktree",
      worktreeRoot: worktree.worktreePath,
      isPaseoOwnedWorktree: true,
    };
    const workspaceLock = createWorkspaceLifecycleLock();
    let state: "active" | "archived" | "restored" = "active";
    const dependencies = createArchiveDeps({ paseoHome, activeWorkspaces: [record] });

    const result = await archiveByScope(
      {
        ...dependencies,
        workspaceLock,
        listActiveWorkspaces: async () => (state === "archived" ? [] : [record]),
        archiveWorkspaceRecord: async () => {
          state = "archived";
        },
        // A second device restores the workspace after it is archived, while the archive goes on.
        cleanupWorkspacePreviews: () =>
          workspaceLock.withLock(workspaceId, async () => {
            state = "restored";
          }),
      },
      { scope: { kind: "workspace", workspaceId }, requestId: "req-restored-mid-archive" },
    );

    expect(result.archivedWorkspaceIds).toEqual([workspaceId]);
    expect(result.removedDirectory).toBe(false);
    expect(existsSync(worktree.worktreePath)).toBe(true);
  });

  test("workspace scope runs teardown while keeping a directory referenced by a sibling", async () => {
    const { tempDir, repoDir } = createGitRepo();
    writeFileSync(
      path.join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          teardown: [
            "node -e \"require('fs').writeFileSync(process.env.PASEO_SOURCE_CHECKOUT_PATH + '/shared-teardown.log', 'ok')\"",
          ],
        },
      }),
    );
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "shared teardown"], {
      cwd: repoDir,
      stdio: "pipe",
    });
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "sibling-workspace");
    const workspaceA = "ws-sibling-a";
    const workspaceB = "ws-sibling-b";

    const result = await archiveByScope(
      createArchiveDeps({
        paseoHome,
        activeWorkspaces: [
          { workspaceId: workspaceA, cwd: worktree.worktreePath, kind: "worktree" },
          { workspaceId: workspaceB, cwd: worktree.worktreePath, kind: "local_checkout" },
        ],
      }),
      {
        scope: { kind: "workspace", workspaceId: workspaceA },
        requestId: "req-sibling-workspace",
      },
    );

    assertArchiveResult(result, {
      archivedWorkspaceIds: [workspaceA],
      removedDirectory: false,
    });
    expect(existsSync(worktree.worktreePath)).toBe(true);
    expect(readFileSync(path.join(repoDir, "shared-teardown.log"), "utf8")).toBe("ok");
  });

  test("workspace scope skips teardown while repository automation is blocked", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const marker = path.join(repoDir, "blocked-teardown.log");
    writeFileSync(
      path.join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          teardown: [`node -e "require('fs').writeFileSync('${marker}', 'unsafe')"`],
        },
      }),
    );
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "blocked teardown"], {
      cwd: repoDir,
      stdio: "pipe",
    });
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "blocked-teardown");
    const workspaceId = "ws-blocked-teardown";
    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [
        {
          workspaceId,
          cwd: worktree.worktreePath,
          kind: "worktree",
          worktreeRoot: worktree.worktreePath,
          isPaseoOwnedWorktree: true,
          mainRepoRoot: repoDir,
        },
      ],
    });
    deps.assertWorkspaceAutomationAllowed = async () => {
      throw new WorkspaceAutomationBlockedError({
        kind: "change_request",
        forge: "github",
        number: 42,
        headRepository: "contributor/paseo",
      });
    };

    const result = await archiveByScope(deps, {
      scope: { kind: "workspace", workspaceId },
      requestId: "req-blocked-teardown",
    });

    expect(result.archivedWorkspaceIds).toEqual([workspaceId]);
    expect(existsSync(marker)).toBe(false);
  });

  test("workspace scope keeps a worktree for an active workspace in a subdirectory", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "subdirectory-sibling");
    const sourceWorkspaceId = "ws-subdirectory-source";
    const siblingWorkspaceId = "ws-subdirectory-sibling";
    const siblingDirectory = path.join(worktree.worktreePath, "packages", "app");
    mkdirSync(siblingDirectory, { recursive: true });

    const result = await archiveByScope(
      createArchiveDeps({
        paseoHome,
        activeWorkspaces: [
          {
            workspaceId: sourceWorkspaceId,
            cwd: worktree.worktreePath,
            kind: "worktree",
            worktreeRoot: worktree.worktreePath,
            isPaseoOwnedWorktree: true,
          },
          {
            workspaceId: siblingWorkspaceId,
            cwd: siblingDirectory,
            kind: "worktree",
            worktreeRoot: worktree.worktreePath,
            isPaseoOwnedWorktree: true,
          },
        ],
      }),
      {
        scope: { kind: "workspace", workspaceId: sourceWorkspaceId },
        requestId: "req-subdirectory-sibling",
      },
    );

    assertArchiveResult(result, {
      archivedWorkspaceIds: [sourceWorkspaceId],
      removedDirectory: false,
    });
    expect(existsSync(worktree.worktreePath)).toBe(true);
  });

  test("archiving a subdirectory workspace keeps its active worktree root", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "subdirectory-target");
    const rootWorkspaceId = "ws-subdirectory-root";
    const subdirectoryWorkspaceId = "ws-subdirectory-target";
    const subdirectory = path.join(worktree.worktreePath, "packages", "app");
    mkdirSync(subdirectory, { recursive: true });

    const result = await archiveByScope(
      createArchiveDeps({
        paseoHome,
        activeWorkspaces: [
          {
            workspaceId: rootWorkspaceId,
            cwd: worktree.worktreePath,
            kind: "worktree",
            worktreeRoot: worktree.worktreePath,
            isPaseoOwnedWorktree: true,
          },
          {
            workspaceId: subdirectoryWorkspaceId,
            cwd: subdirectory,
            kind: "worktree",
            worktreeRoot: worktree.worktreePath,
            isPaseoOwnedWorktree: true,
          },
        ],
      }),
      {
        scope: { kind: "workspace", workspaceId: subdirectoryWorkspaceId },
        requestId: "req-subdirectory-target",
      },
    );

    assertArchiveResult(result, {
      archivedWorkspaceIds: [subdirectoryWorkspaceId],
      removedDirectory: false,
    });
    expect(existsSync(worktree.worktreePath)).toBe(true);
  });

  test("workspace scope runs teardown from the exact nested workspace before deleting its worktree", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const nestedRelative = path.join("packages", "app");
    const sourceNested = path.join(repoDir, nestedRelative);
    mkdirSync(sourceNested, { recursive: true });
    writeFileSync(
      path.join(sourceNested, "paseo.json"),
      JSON.stringify({
        worktree: {
          teardown: [
            "node -e \"require('fs').writeFileSync(process.env.PASEO_SOURCE_CHECKOUT_PATH + '/nested-teardown.log', process.cwd())\"",
          ],
        },
      }),
    );
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "nested teardown"], {
      cwd: repoDir,
      stdio: "pipe",
    });

    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "nested-teardown");
    const workspaceCwd = path.join(worktree.worktreePath, nestedRelative);
    const matchesWorkspaceCwd = createRealpathAwarePathMatcher(workspaceCwd);
    const workspaceId = "ws-nested-teardown";

    const result = await archiveByScope(
      createArchiveDeps({
        paseoHome,
        activeWorkspaces: [
          {
            workspaceId,
            cwd: workspaceCwd,
            kind: "worktree",
            worktreeRoot: worktree.worktreePath,
            isPaseoOwnedWorktree: true,
            mainRepoRoot: repoDir,
          },
        ],
      }),
      {
        scope: { kind: "workspace", workspaceId },
        requestId: "req-nested-teardown",
      },
    );

    assertArchiveResult(result, {
      archivedWorkspaceIds: [workspaceId],
      removedDirectory: true,
    });
    expect(existsSync(worktree.worktreePath)).toBe(false);
    expect(
      matchesWorkspaceCwd(readFileSync(path.join(repoDir, "nested-teardown.log"), "utf8")),
    ).toBe(true);
  });

  test("worktree scope archives root and subdirectory workspaces before removing the backing worktree", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const nestedRelative = path.join("packages", "app");
    const sourceNested = path.join(repoDir, nestedRelative);
    mkdirSync(sourceNested, { recursive: true });
    writeFileSync(
      path.join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          teardown: [
            "node -e \"const fs=require('fs');const out=process.env.PASEO_SOURCE_CHECKOUT_PATH+'/root-scope-teardown.log';if(fs.existsSync(out))process.exit(2);fs.writeFileSync(out,'ok')\"",
          ],
        },
      }),
    );
    writeFileSync(
      path.join(sourceNested, "paseo.json"),
      JSON.stringify({
        worktree: {
          teardown: [
            "node -e \"require('fs').writeFileSync(process.env.PASEO_SOURCE_CHECKOUT_PATH+'/nested-scope-teardown.log','ok')\"",
          ],
        },
      }),
    );
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "scope teardown"], {
      cwd: repoDir,
      stdio: "pipe",
    });
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "worktree-scope");
    const workspaceA = "ws-worktree-a";
    const workspaceB = "ws-worktree-b";
    const workspaceC = "ws-worktree-subdirectory";
    const subdirectory = path.join(worktree.worktreePath, nestedRelative);

    const result = await archiveByScope(
      createArchiveDeps({
        paseoHome,
        activeWorkspaces: [
          {
            workspaceId: workspaceA,
            cwd: worktree.worktreePath,
            kind: "worktree",
            worktreeRoot: worktree.worktreePath,
            isPaseoOwnedWorktree: true,
          },
          {
            workspaceId: workspaceB,
            cwd: worktree.worktreePath,
            kind: "worktree",
            worktreeRoot: worktree.worktreePath,
            isPaseoOwnedWorktree: true,
          },
          {
            workspaceId: workspaceC,
            cwd: subdirectory,
            kind: "worktree",
            worktreeRoot: worktree.worktreePath,
            isPaseoOwnedWorktree: true,
          },
        ],
      }),
      {
        scope: { kind: "worktree", targetPath: worktree.worktreePath },
        requestId: "req-worktree-scope",
      },
    );

    expect(result.archivedWorkspaceIds).toEqual(
      expect.arrayContaining([workspaceA, workspaceB, workspaceC]),
    );
    expect(result.archivedWorkspaceIds).toHaveLength(3);
    expect(result.removedDirectory).toBe(true);
    expect(existsSync(worktree.worktreePath)).toBe(false);
    expect(readFileSync(path.join(repoDir, "root-scope-teardown.log"), "utf8")).toBe("ok");
    expect(readFileSync(path.join(repoDir, "nested-scope-teardown.log"), "utf8")).toBe("ok");
  });

  test("workspace scope never removes a non-Paseo-owned directory", async () => {
    const { tempDir } = createGitRepo();
    const localCheckoutDir = mkdtempSync(path.join(tempDir, "local-checkout-"));
    const workspaceId = "ws-local-checkout";

    const result = await archiveByScope(
      createArchiveDeps({
        paseoHome: path.join(tempDir, ".paseo"),
        activeWorkspaces: [{ workspaceId, cwd: localCheckoutDir, kind: "local_checkout" }],
      }),
      {
        scope: { kind: "workspace", workspaceId },
        requestId: "req-local-checkout",
      },
    );

    assertArchiveResult(result, {
      archivedWorkspaceIds: [workspaceId],
      removedDirectory: false,
    });
    expect(existsSync(localCheckoutDir)).toBe(true);
  });

  test("worktree scope keeps the directory when one record teardown fails", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "partial-failure");
    const workspaceA = "ws-partial-a";
    const workspaceB = "ws-partial-b";

    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [
        { workspaceId: workspaceA, cwd: worktree.worktreePath, kind: "worktree" },
        { workspaceId: workspaceB, cwd: worktree.worktreePath, kind: "worktree" },
      ],
    });
    const originalArchiveWorkspaceRecord = deps.archiveWorkspaceRecord;
    deps.archiveWorkspaceRecord = async (workspaceId: string) => {
      if (workspaceId === workspaceA) {
        throw new Error("intentional teardown failure");
      }
      return originalArchiveWorkspaceRecord(workspaceId);
    };

    const result = await archiveByScope(deps, {
      scope: { kind: "worktree", targetPath: worktree.worktreePath },
      requestId: "req-partial-failure",
    });

    expect(result.archivedWorkspaceIds).toEqual([workspaceB]);
    expect(result.archivedWorkspaceIds).not.toContain(workspaceA);
    expect(result.removedDirectory).toBe(false);
    expect(existsSync(worktree.worktreePath)).toBe(true);
  });

  test("workspace scope with unknown workspace id is a clean no-op", async () => {
    const { tempDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");

    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [],
    });
    const originalArchiveWorkspaceRecord = deps.archiveWorkspaceRecord;
    deps.archiveWorkspaceRecord = vi.fn(async (workspaceId: string) => {
      return originalArchiveWorkspaceRecord(workspaceId);
    });

    const result = await archiveByScope(deps, {
      scope: { kind: "workspace", workspaceId: "ws-does-not-exist" },
      requestId: "req-unknown-workspace",
    });

    assertArchiveResult(result, {
      archivedWorkspaceIds: [],
      removedDirectory: false,
    });
    expect(deps.markWorkspaceArchiving).not.toHaveBeenCalled();
    expect(deps.archiveWorkspaceRecord).not.toHaveBeenCalled();
    expect(deps.emitWorkspaceUpdatesForWorkspaceIds).not.toHaveBeenCalled();
  });

  test.each(["intact", "missing"] as const)(
    "worktree scope removes an owned directory with zero matching records and %s Git administration",
    async (gitAdministration) => {
      const { tempDir, repoDir } = createGitRepo();
      const paseoHome = path.join(tempDir, ".paseo");
      const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "zero-records");
      if (gitAdministration === "missing") {
        const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
          cwd: worktree.worktreePath,
        })
          .toString()
          .trim();
        rmSync(gitDir, { recursive: true, force: true });
      }
      const dependencies = createArchiveDeps({ paseoHome, activeWorkspaces: [] });
      const invalidateWorktrees = vi.fn();
      dependencies.workspaceGitService.invalidateWorktrees = invalidateWorktrees;

      const result = await archiveByScope(dependencies, {
        scope: { kind: "worktree", targetPath: worktree.worktreePath },
        requestId: "req-zero-records",
      });

      assertArchiveResult(result, {
        archivedWorkspaceIds: [],
        removedDirectory: true,
      });
      expect(existsSync(worktree.worktreePath)).toBe(false);
      expect(invalidateWorktrees).toHaveBeenCalledTimes(1);
    },
  );

  test("marks archiving, emits an upsert carrying the archiving state, then clears it and emits a remove", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "lifecycle");
    const workspaceId = "ws-lifecycle";

    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [{ workspaceId, cwd: worktree.worktreePath, kind: "worktree" }],
    });

    const archivingByWorkspaceId = new Map<string, string>();
    type LifecycleEvent =
      | { type: "mark"; workspaceIds: string[]; archivingAt: string }
      | {
          type: "emit";
          workspaceIds: string[];
          updates: Array<{
            kind: "upsert" | "remove";
            workspaceId: string;
            archivingAt: string | null;
          }>;
        }
      | { type: "archive"; workspaceId: string }
      | { type: "clear"; workspaceIds: string[] };
    const events: LifecycleEvent[] = [];

    const originalArchiveWorkspaceRecord = deps.archiveWorkspaceRecord;
    deps.archiveWorkspaceRecord = async (id: string) => {
      await originalArchiveWorkspaceRecord(id);
      events.push({ type: "archive", workspaceId: id });
    };
    deps.markWorkspaceArchiving = vi.fn((workspaceIds: Iterable<string>, archivingAt: string) => {
      for (const id of workspaceIds) {
        archivingByWorkspaceId.set(id, archivingAt);
      }
      events.push({ type: "mark", workspaceIds: Array.from(workspaceIds), archivingAt });
    });
    deps.clearWorkspaceArchiving = vi.fn((workspaceIds: Iterable<string>) => {
      for (const id of workspaceIds) {
        archivingByWorkspaceId.delete(id);
      }
      events.push({ type: "clear", workspaceIds: Array.from(workspaceIds) });
    });
    deps.emitWorkspaceUpdatesForWorkspaceIds = vi.fn(async (workspaceIds: Iterable<string>) => {
      const ids = Array.from(workspaceIds);
      const activeIds = new Set<string>();
      for (const workspace of deps.activeWorkspaces) {
        activeIds.add(workspace.workspaceId);
      }
      const updates: Array<{
        kind: "upsert" | "remove";
        workspaceId: string;
        archivingAt: string | null;
      }> = [];
      for (const id of ids) {
        const archivingAt = archivingByWorkspaceId.get(id) ?? null;
        if (archivingAt && activeIds.has(id)) {
          updates.push({ kind: "upsert", workspaceId: id, archivingAt });
        } else {
          updates.push({ kind: "remove", workspaceId: id, archivingAt: null });
        }
      }
      events.push({ type: "emit", workspaceIds: ids, updates });
    });

    await archiveByScope(deps, {
      scope: { kind: "workspace", workspaceId },
      requestId: "req-lifecycle",
    });

    expect(events.map((event) => event.type)).toEqual(["mark", "emit", "archive", "clear", "emit"]);

    const firstEmit = events[1] as Extract<LifecycleEvent, { type: "emit" }>;
    expect(firstEmit.workspaceIds).toEqual([workspaceId]);
    expect(firstEmit.updates).toEqual([
      { kind: "upsert", workspaceId, archivingAt: expect.any(String) },
    ]);

    const secondEmit = events[4] as Extract<LifecycleEvent, { type: "emit" }>;
    expect(secondEmit.workspaceIds).toEqual([workspaceId]);
    expect(secondEmit.updates).toEqual([{ kind: "remove", workspaceId, archivingAt: null }]);
  });

  test("archives stored snapshots only for the target workspace", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "snapshot-scope");
    const targetWorkspaceId = "ws-snapshot-target";
    const otherWorkspaceId = "ws-snapshot-other";
    const liveAgentId = "agent-live";
    const targetStoredAgentId = "agent-stored-target";
    const otherStoredAgentId = "agent-stored-other";

    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [
        { workspaceId: targetWorkspaceId, cwd: worktree.worktreePath, kind: "worktree" },
      ],
    });
    const storedByWorkspace = new Map<string, StoredAgentRecord[]>([
      [
        targetWorkspaceId,
        [
          { id: targetStoredAgentId, workspaceId: targetWorkspaceId, archivedAt: null },
        ] as StoredAgentRecord[],
      ],
      [
        otherWorkspaceId,
        [
          { id: otherStoredAgentId, workspaceId: otherWorkspaceId, archivedAt: null },
        ] as StoredAgentRecord[],
      ],
    ]);
    const liveAgents = new Map<string, ManagedAgent>([
      [liveAgentId, { id: liveAgentId, workspaceId: targetWorkspaceId } as ManagedAgent],
    ]);
    deps.agentManager = {
      listAgents: () => [...liveAgents.values()],
      getAgent: (agentId: string) => liveAgents.get(agentId) ?? null,
      archiveAgent: vi.fn(async (agentId: string) => {
        deps.archivedAgentIds.push(agentId);
        liveAgents.delete(agentId);
        return { archivedAt: new Date().toISOString() };
      }),
      archiveSnapshot: vi.fn(async (agentId: string, archivedAt: string) => {
        deps.archivedSnapshotIds.push(agentId);
        for (const records of storedByWorkspace.values()) {
          for (const record of records) {
            if (record.id === agentId) record.archivedAt = archivedAt;
          }
        }
        return {};
      }),
    };
    deps.agentStorage = {
      listByWorkspace: async (workspaceId: string) => storedByWorkspace.get(workspaceId) ?? [],
    } as Pick<AgentStorage, "listByWorkspace">;

    const result = await archiveByScope(deps, {
      scope: { kind: "workspace", workspaceId: targetWorkspaceId },
      requestId: "req-snapshot-scope",
    });

    assertArchiveResult(result, {
      archivedWorkspaceIds: [targetWorkspaceId],
      removedDirectory: true,
    });
    expect(result.archivedAgentIds).toContain(liveAgentId);
    expect(result.archivedAgentIds).toContain(targetStoredAgentId);
    expect(result.archivedAgentIds).not.toContain(otherStoredAgentId);
    expect(deps.archivedSnapshotIds).toEqual([targetStoredAgentId]);
    expect(existsSync(worktree.worktreePath)).toBe(false);
  });

  test("archives the durable snapshot when an observed live agent closes before teardown", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const workspaceId = "ws-live-teardown-race";
    const agentId = "agent-live-teardown-race";
    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [{ workspaceId, cwd: repoDir, kind: "local_checkout" }],
    });
    const raceStored = [{ id: agentId, workspaceId, archivedAt: null }] as StoredAgentRecord[];
    let liveClosed = false;
    deps.agentManager = {
      listAgents: () => (liveClosed ? [] : ([{ id: agentId, workspaceId }] as ManagedAgent[])),
      getAgent: () => {
        liveClosed = true;
        return null;
      },
      archiveAgent: vi.fn(async () => ({ archivedAt: new Date().toISOString() })),
      archiveSnapshot: vi.fn(async (id: string, archivedAt: string) => {
        deps.archivedSnapshotIds.push(id);
        for (const record of raceStored) {
          if (record.id === id) record.archivedAt = archivedAt;
        }
        return {};
      }),
    };
    deps.agentStorage = {
      listByWorkspace: async () => raceStored,
    } as Pick<AgentStorage, "listByWorkspace">;

    const result = await archiveByScope(deps, {
      scope: { kind: "workspace", workspaceId },
      requestId: "req-live-teardown-race",
    });

    expect(result.archivedAgentIds).toContain(agentId);
    expect(deps.archivedSnapshotIds).toEqual([agentId]);
    expect(deps.agentManager.archiveAgent).not.toHaveBeenCalled();
  });

  test("worktree scope archives three workspaces on the directory and removes it", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "worktree-scope-n3");
    const workspaceA = "ws-worktree-n3-a";
    const workspaceB = "ws-worktree-n3-b";
    const workspaceC = "ws-worktree-n3-c";

    const result = await archiveByScope(
      createArchiveDeps({
        paseoHome,
        activeWorkspaces: [
          { workspaceId: workspaceA, cwd: worktree.worktreePath, kind: "worktree" },
          { workspaceId: workspaceB, cwd: worktree.worktreePath, kind: "worktree" },
          { workspaceId: workspaceC, cwd: worktree.worktreePath, kind: "local_checkout" },
        ],
      }),
      {
        scope: { kind: "worktree", targetPath: worktree.worktreePath },
        requestId: "req-worktree-scope-n3",
      },
    );

    expect(result.archivedWorkspaceIds).toEqual(
      expect.arrayContaining([workspaceA, workspaceB, workspaceC]),
    );
    expect(result.archivedWorkspaceIds).toHaveLength(3);
    expect(result.removedDirectory).toBe(true);
    expect(existsSync(worktree.worktreePath)).toBe(false);
  });

  test.each(["workspace", "worktree"] as const)(
    "schedule guard refuses %s archival before side effects",
    async (kind) => {
      const { repoDir } = createGitRepo();
      const deps = createArchiveDeps({
        activeWorkspaces: [{ workspaceId: "scheduled", cwd: repoDir, kind: "local_checkout" }],
      });
      deps.stopWorkspaceSetup = vi.fn(async () => {});
      const guarded = {
        ...deps,
        agentManager: {
          ...deps.agentManager,
          assertWorkspaceArchiveAllowed: async () => {
            throw new Error("Remove schedules to archive");
          },
        },
      };
      const scope =
        kind === "workspace" ? { kind, workspaceId: "scheduled" } : { kind, targetPath: repoDir };
      await expect(
        archiveByScope(guarded, { scope, requestId: "scheduled-guard" }),
      ).rejects.toThrow("Remove schedules to archive");
      expect(deps.stopWorkspaceSetup).not.toHaveBeenCalled();
      expect(deps.markWorkspaceArchiving).not.toHaveBeenCalled();
      expect(deps.killTerminalsForWorkspace).not.toHaveBeenCalled();
      expect(deps.archivedAgentIds).toEqual([]);
      expect(existsSync(repoDir)).toBe(true);
    },
  );

  test.each(["workspace", "worktree"] as const)(
    "Factory %s archive refuses before touching agents, terminals or backing directory",
    async (kind) => {
      const { tempDir, repoDir } = createGitRepo();
      const dependencies = createArchiveDeps({
        paseoHome: path.join(tempDir, ".paseo"),
        activeWorkspaces: [
          {
            workspaceId: "managed-member",
            cwd: repoDir,
            kind: "local_checkout",
            protected: false,
            factoryMembership: {
              installationId: "project-factory:project",
              projectId: "project",
              serverId: "server",
              role: "worker",
            },
          },
        ],
      });
      const scope =
        kind === "workspace"
          ? { kind, workspaceId: "managed-member" }
          : { kind, targetPath: repoDir };
      await expect(
        archiveByScope(dependencies, { scope, requestId: "factory-archive" }),
      ).rejects.toThrow("Factory");
      expect(dependencies.markWorkspaceArchiving).not.toHaveBeenCalled();
      expect(dependencies.killTerminalsForWorkspace).not.toHaveBeenCalled();
      expect(dependencies.archivedAgentIds).toEqual([]);
      expect(dependencies.activeWorkspaces.map((workspace) => workspace.workspaceId)).toEqual([
        "managed-member",
      ]);
      expect(existsSync(repoDir)).toBe(true);
    },
  );

  test("a membership left by the retired Factory controller no longer blocks archive", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const dependencies = createArchiveDeps({
      paseoHome: path.join(tempDir, ".paseo"),
      activeWorkspaces: [
        {
          workspaceId: "retired-member",
          cwd: repoDir,
          kind: "local_checkout",
          protected: false,
          factoryMembership: {
            installationId: "controller-installation",
            projectId: "project",
            serverId: "server",
            role: "worker",
          },
        },
      ],
    });
    const result = await archiveByScope(dependencies, {
      scope: { kind: "workspace", workspaceId: "retired-member" },
      requestId: "retired-archive",
    });
    expect(result.archivedWorkspaceIds).toEqual(["retired-member"]);
  });

  test.each(["archived-only", "shared-path", "shared-workspace", "registry-only-path"] as const)(
    "Factory retained backing refuses %s before ordinary archive mutation",
    async (scenario) => {
      const { tempDir, repoDir } = createGitRepo();
      const paseoHome = path.join(tempDir, ".paseo");
      const worktree = await createWorktree({
        cwd: repoDir,
        paseoHome,
        worktreeSlug: "retained-member",
        source: { kind: "branch-off", baseBranch: "main", branchName: "retained-member" },
        ...(scenario === "registry-only-path"
          ? { worktreePath: path.join(tempDir, "placed-worktree") }
          : {}),
      });
      if (scenario === "registry-only-path")
        rmSync(await getPaseoWorktreeMetadataPath(worktree.worktreePath), { force: true });
      const retained: ActiveWorkspaceRef = {
        workspaceId: "archived-factory",
        cwd: worktree.worktreePath,
        kind: "worktree",
        worktreeRoot: worktree.worktreePath,
        mainRepoRoot: repoDir,
        isPaseoOwnedWorktree: true,
        protected: false,
        factoryMembership: {
          installationId: "project-factory:project",
          serverId: "server",
          projectId: "project",
          role: "builds",
        },
      };
      const { factoryMembership: membership, ...ordinary } = retained;
      expect(membership).toBeDefined();
      const dependencies = createArchiveDeps({
        paseoHome,
        activeWorkspaces:
          scenario === "archived-only" ? [] : [{ ...ordinary, workspaceId: "ordinary-sibling" }],
      });
      dependencies.listRetainedFactoryWorkspaces = vi.fn(async () => [retained]);
      dependencies.stopWorkspaceSetup = vi.fn(async () => {});
      const scope =
        scenario === "shared-workspace"
          ? { kind: "workspace" as const, workspaceId: "ordinary-sibling" }
          : { kind: "worktree" as const, targetPath: worktree.worktreePath };
      await expect(
        archiveByScope(dependencies, { scope, requestId: "retained-path" }),
      ).rejects.toThrow("Factory");
      expect(dependencies.stopWorkspaceSetup).not.toHaveBeenCalled();
      expect(dependencies.markWorkspaceArchiving).not.toHaveBeenCalled();
      expect(dependencies.killTerminalsForWorkspace).not.toHaveBeenCalled();
      expect(dependencies.archivedAgentIds).toEqual([]);
      expect(dependencies.activeWorkspaces).toHaveLength(scenario === "archived-only" ? 0 : 1);
      expect(existsSync(worktree.worktreePath)).toBe(true);
    },
  );

  test.each(["active-member", "retained-member", "retained-member-by-path"] as const)(
    "an ordinary workspace sharing a local checkout with a Factory member archives: %s",
    async (scenario) => {
      const { tempDir, repoDir } = createGitRepo();
      const member: ActiveWorkspaceRef = {
        workspaceId: "factory-role",
        cwd: repoDir,
        kind: "local_checkout",
        isPaseoOwnedWorktree: false,
        protected: true,
        factoryMembership: {
          installationId: "project-factory:project",
          serverId: "server",
          projectId: "project",
          role: "factory-triage",
        },
      };
      const dependencies = createArchiveDeps({
        paseoHome: path.join(tempDir, ".paseo"),
        activeWorkspaces: [
          ...(scenario === "active-member" ? [member] : []),
          { workspaceId: "ordinary", cwd: repoDir, kind: "local_checkout", protected: false },
        ],
      });
      dependencies.listRetainedFactoryWorkspaces = vi.fn(async () => [member]);
      const result = await archiveByScope(dependencies, {
        scope:
          scenario === "retained-member-by-path"
            ? { kind: "worktree", targetPath: repoDir }
            : { kind: "workspace", workspaceId: "ordinary" },
        requestId: "shared-checkout",
      });
      expect(result.archivedWorkspaceIds).toEqual(["ordinary"]);
      expect(result.removedDirectory).toBe(false);
      expect(dependencies.activeWorkspaces.map((workspace) => workspace.workspaceId)).toEqual(
        scenario === "active-member" ? ["factory-role"] : [],
      );
      expect(existsSync(repoDir)).toBe(true);
    },
  );

  test("Factory final retained backing check refuses deletion after a new ownership hold", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "late-retained-member");
    const dependencies = createArchiveDeps({ paseoHome, activeWorkspaces: [] });
    let reads = 0;
    dependencies.listRetainedFactoryWorkspaces = async () =>
      ++reads < 3
        ? []
        : [
            {
              workspaceId: "retained-factory",
              cwd: worktree.worktreePath,
              kind: "worktree",
              worktreeRoot: worktree.worktreePath,
              mainRepoRoot: repoDir,
              isPaseoOwnedWorktree: true,
              factoryMembership: {
                installationId: "project-factory:project",
                serverId: "server",
                projectId: "project",
                role: "factory",
              },
            },
          ];
    await expect(
      archiveByScope(dependencies, {
        scope: { kind: "worktree", targetPath: worktree.worktreePath },
        requestId: "late-hold",
      }),
    ).rejects.toThrow("Factory");
    expect(reads).toBe(3);
    expect(existsSync(worktree.worktreePath)).toBe(true);
  });
});

describe("resolveWorkspaceIdAtPath", () => {
  test("prefers the worktree-kind record on an exact cwd tie", async () => {
    const targetPath = "/worktrees/repo/feature";

    const result = await resolveWorkspaceIdAtPath(
      {
        listActiveWorkspaces: async () => [
          { workspaceId: "ws-local", cwd: targetPath, kind: "local_checkout" },
          { workspaceId: "ws-worktree", cwd: targetPath, kind: "worktree" },
        ],
        findWorkspaceIdForCwd: vi.fn(async () => "ws-local"),
      },
      targetPath,
    );

    expect(result).toBe("ws-worktree");
  });

  test("falls back to the path resolver when there is no exact match", async () => {
    const targetPath = "/worktrees/repo/feature";

    const result = await resolveWorkspaceIdAtPath(
      {
        listActiveWorkspaces: async () => [
          { workspaceId: "ws-nested", cwd: "/worktrees/repo", kind: "worktree" },
        ],
        findWorkspaceIdForCwd: vi.fn(async () => "ws-nested"),
      },
      targetPath,
    );

    expect(result).toBe("ws-nested");
  });
});

function makeDisposableBrokerChannel(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "archive-preview-broker-"));
  cleanupPaths.push(dir);
  mkdirSync(path.join(dir, "inbox"), { recursive: true });
  mkdirSync(path.join(dir, "receipts"), { recursive: true });
  writeFileSync(path.join(dir, "installed.json"), "{}");
  return dir;
}

function findArchiveInboxJson(channelDir: string): string | undefined {
  return readdirSync(path.join(channelDir, "inbox")).find((name) => name.endsWith(".json"));
}

async function seedArchivePreviewFixture(workspaceId: string) {
  const { tempDir, repoDir } = createGitRepo();
  const paseoHome = path.join(tempDir, ".paseo");
  const previews = new PreviewsService({
    store: new PreviewStore(path.join(paseoHome, "previews")),
    describeAgent: (id) => (id === "agent-1" ? { workspaceId } : null),
    onChanged: () => undefined,
    loopbackBaseUrl: () => null,
    warn: () => undefined,
  });
  const htmlPath = path.join(tempDir, "snap.html");
  writeFileSync(htmlPath, "<p>snapshot</p>");
  const brokerUrl = await previews.publish(
    {
      title: "Broker App",
      kind: "url",
      lineage: "broker",
      url: "https://lab.example.ts.net:32790/",
    },
    "agent-1",
  );
  const standaloneUrl = await previews.publish(
    { title: "External Demo", kind: "url", lineage: "standalone", url: "https://example.com/demo" },
    "agent-1",
  );
  const snapshot = await previews.publish(
    { title: "Frozen Snap", kind: "web", lineage: "snap", path: htmlPath },
    "agent-1",
  );
  const deps = createArchiveDeps({
    paseoHome,
    activeWorkspaces: [
      { workspaceId, cwd: repoDir, kind: "local_checkout", mainRepoRoot: repoDir },
    ],
  });
  deps.agentManager.previews = previews;
  return { previews, deps, brokerUrl, standaloneUrl, snapshot };
}

describe("archiveByScope preview broker cleanup", () => {
  test("preserves broker-backed URLs when broker channel is unavailable while removing demonstrably standalone URLs", async () => {
    const workspaceId = "wks_unavailable";
    const { previews, deps, brokerUrl, snapshot } = await seedArchivePreviewFixture(workspaceId);
    const unavailableDir = mkdtempSync(path.join(tmpdir(), "archive-broker-missing-"));
    cleanupPaths.push(unavailableDir);
    const restarter = new PreviewBrokerRestarter({
      channel: unavailableDir,
      onChange: () => {},
      logger: pino({ level: "silent" }),
      pollMs: 5,
    });
    deps.previewBroker = {
      restarter,
      readStatus: async () => null,
      readWorkspaceOrigins: async () => new Map(),
      nowSeconds: () => 2_000,
    };

    await archiveByScope(deps, {
      scope: { kind: "workspace", workspaceId },
      requestId: "archive-unavailable",
    });

    const remaining = (await previews.galleryFor("agent-1")).versions.map((v) => v.id).sort();
    expect(remaining).toEqual([brokerUrl.id, snapshot.id].sort());
  });

  test("preserves broker-backed URLs when broker status snapshot is stale even with empty services", async () => {
    const workspaceId = "wks_stale";
    const { previews, deps, brokerUrl, snapshot } = await seedArchivePreviewFixture(workspaceId);
    const channelDir = makeDisposableBrokerChannel();
    const restarter = new PreviewBrokerRestarter({
      channel: channelDir,
      onChange: () => {},
      logger: pino({ level: "silent" }),
      pollMs: 5,
    });
    const staleStatus: PreviewBrokerStatus = {
      publishedAt: 1_000,
      lastVisitAt: 1_000,
      supportsRetire: true,
      services: new Map(),
    };
    deps.previewBroker = {
      restarter,
      readStatus: async () => staleStatus,
      readWorkspaceOrigins: async () => new Map(),
      nowSeconds: () => 1_500,
    };

    await archiveByScope(deps, {
      scope: { kind: "workspace", workspaceId },
      requestId: "archive-stale",
    });

    expect(findArchiveInboxJson(channelDir)).toBeUndefined();
    const remaining = (await previews.galleryFor("agent-1")).versions.map((v) => v.id).sort();
    expect(remaining).toEqual([brokerUrl.id, snapshot.id].sort());
  });

  test("preserves broker-backed URLs when retire receipt fails and cleans up after terminal retired confirmation", async () => {
    const failedWorkspace = "wks_retire_fail";
    const failedFixture = await seedArchivePreviewFixture(failedWorkspace);
    const failChannel = makeDisposableBrokerChannel();
    const failRestarter = new PreviewBrokerRestarter({
      channel: failChannel,
      onChange: () => {},
      logger: pino({ level: "silent" }),
      pollMs: 5,
    });
    failedFixture.deps.previewBroker = {
      restarter: failRestarter,
      readStatus: async () => ({
        publishedAt: 2_000,
        lastVisitAt: 2_000,
        supportsRetire: true,
        services: new Map([
          [
            `${failedWorkspace}.web`,
            { workspaceId: failedWorkspace, service: "web", desired: "stopped", checkedAt: 2_000 },
          ],
        ]),
      }),
      readWorkspaceOrigins: async () => new Map([["web", "https://lab.example.ts.net:32790"]]),
      nowSeconds: () => 2_005,
    };

    const failArchive = archiveByScope(failedFixture.deps, {
      scope: { kind: "workspace", workspaceId: failedWorkspace },
      requestId: "archive-fail-retire",
    });
    let failReqFile: string | undefined;
    await vi.waitFor(() => {
      failReqFile = findArchiveInboxJson(failChannel);
      expect(failReqFile).toBeDefined();
    });
    const failReq = JSON.parse(readFileSync(path.join(failChannel, "inbox", failReqFile!), "utf8"));
    expect(failReq).toMatchObject({
      operation: "retire",
      workspaceId: failedWorkspace,
      service: "web",
    });
    writeFileSync(
      path.join(failChannel, "receipts", `${failReq.id}.json`),
      '{"status":"failed","error":"Mapping removal requires administrator review"}',
    );
    await failArchive;
    expect(
      (await failedFixture.previews.galleryFor("agent-1")).versions.map((v) => v.id).sort(),
    ).toEqual([failedFixture.brokerUrl.id, failedFixture.snapshot.id].sort());

    const okWorkspace = "wks_retire_ok";
    const okFixture = await seedArchivePreviewFixture(okWorkspace);
    const okChannel = makeDisposableBrokerChannel();
    const okRestarter = new PreviewBrokerRestarter({
      channel: okChannel,
      onChange: () => {},
      logger: pino({ level: "silent" }),
      pollMs: 5,
    });
    okFixture.deps.previewBroker = {
      restarter: okRestarter,
      readStatus: async () => ({
        publishedAt: 2_000,
        lastVisitAt: 2_000,
        supportsRetire: true,
        services: new Map([
          [
            `${okWorkspace}.web`,
            { workspaceId: okWorkspace, service: "web", desired: "stopped", checkedAt: 2_000 },
          ],
        ]),
      }),
      readWorkspaceOrigins: async () => new Map([["web", "https://lab.example.ts.net:32790"]]),
      nowSeconds: () => 2_005,
    };

    const okArchive = archiveByScope(okFixture.deps, {
      scope: { kind: "workspace", workspaceId: okWorkspace },
      requestId: "archive-ok-retire",
    });
    let okReqFile: string | undefined;
    await vi.waitFor(() => {
      okReqFile = findArchiveInboxJson(okChannel);
      expect(okReqFile).toBeDefined();
    });
    const okReq = JSON.parse(readFileSync(path.join(okChannel, "inbox", okReqFile!), "utf8"));
    expect(okReq).toMatchObject({ operation: "retire", workspaceId: okWorkspace, service: "web" });
    writeFileSync(path.join(okChannel, "receipts", `${okReq.id}.json`), '{"status":"retired"}');
    await okArchive;
    expect((await okFixture.previews.galleryFor("agent-1")).versions.map((v) => v.id)).toEqual([
      okFixture.snapshot.id,
    ]);
  });

  test("preserves unretired newly reserved URLs when origin registry and fresh status disagree, and preserves broker URLs on unreadable origin inventory", async () => {
    // Mixed disagreement: fresh status lists only `web`, while origin registry has `web` and newly reserved `api`.
    const mixedWorkspace = "wks_mixed";
    const mixedFixture = await seedArchivePreviewFixture(mixedWorkspace);
    const secondBrokerUrl = await mixedFixture.previews.publish(
      {
        title: "Second Broker App",
        kind: "url",
        lineage: "broker-api",
        url: "https://lab.example.ts.net:32791/",
      },
      "agent-1",
    );
    const mixedChannel = makeDisposableBrokerChannel();
    const mixedRestarter = new PreviewBrokerRestarter({
      channel: mixedChannel,
      onChange: () => {},
      logger: pino({ level: "silent" }),
      pollMs: 5,
    });
    mixedFixture.deps.previewBroker = {
      restarter: mixedRestarter,
      readStatus: async () => ({
        publishedAt: 2_000,
        lastVisitAt: 2_000,
        supportsRetire: true,
        services: new Map([
          [
            `${mixedWorkspace}.web`,
            { workspaceId: mixedWorkspace, service: "web", desired: "stopped", checkedAt: 2_000 },
          ],
        ]),
      }),
      readWorkspaceOrigins: async () =>
        new Map([
          ["web", "https://lab.example.ts.net:32790"],
          ["api", "https://lab.example.ts.net:32791"],
        ]),
      nowSeconds: () => 2_005,
    };

    const mixedArchive = archiveByScope(mixedFixture.deps, {
      scope: { kind: "workspace", workspaceId: mixedWorkspace },
      requestId: "archive-mixed-disagreement",
    });
    let mixedReqFile: string | undefined;
    await vi.waitFor(() => {
      mixedReqFile = findArchiveInboxJson(mixedChannel);
      expect(mixedReqFile).toBeDefined();
    });
    const mixedReq = JSON.parse(
      readFileSync(path.join(mixedChannel, "inbox", mixedReqFile!), "utf8"),
    );
    expect(mixedReq).toMatchObject({
      operation: "retire",
      workspaceId: mixedWorkspace,
      service: "web",
    });
    writeFileSync(
      path.join(mixedChannel, "receipts", `${mixedReq.id}.json`),
      '{"status":"retired"}',
    );
    await mixedArchive;
    // Positively retired `web` and standalone external URL are removed; unretired `api` and frozen snapshot survive.
    expect(
      (await mixedFixture.previews.galleryFor("agent-1")).versions.map((v) => v.id).sort(),
    ).toEqual([secondBrokerUrl.id, mixedFixture.snapshot.id].sort());

    // Unreadable origin inventory (`null` from checked origin read) preserves broker-backed URLs even when status has 0 entries.
    const unreadableWorkspace = "wks_unreadable_origins";
    const unreadableFixture = await seedArchivePreviewFixture(unreadableWorkspace);
    const unreadableChannel = makeDisposableBrokerChannel();
    const unreadableRestarter = new PreviewBrokerRestarter({
      channel: unreadableChannel,
      onChange: () => {},
      logger: pino({ level: "silent" }),
      pollMs: 5,
    });
    unreadableFixture.deps.previewBroker = {
      restarter: unreadableRestarter,
      readStatus: async () => ({
        publishedAt: 2_000,
        lastVisitAt: 2_000,
        supportsRetire: true,
        services: new Map(),
      }),
      readWorkspaceOrigins: async () => null,
      nowSeconds: () => 2_005,
    };

    await archiveByScope(unreadableFixture.deps, {
      scope: { kind: "workspace", workspaceId: unreadableWorkspace },
      requestId: "archive-unreadable-origins",
    });
    expect(
      (await unreadableFixture.previews.galleryFor("agent-1")).versions.map((v) => v.id).sort(),
    ).toEqual([unreadableFixture.brokerUrl.id, unreadableFixture.snapshot.id].sort());
  });

  test("fails closed without archiving workspace when listByWorkspace or archiveSnapshot throws", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");

    const listFailDeps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [{ workspaceId: "ws-list-fail", cwd: repoDir, kind: "local_checkout" }],
    });
    const listFailRecordSpy = vi.fn(listFailDeps.archiveWorkspaceRecord);
    listFailDeps.archiveWorkspaceRecord = listFailRecordSpy;
    listFailDeps.agentStorage = {
      listByWorkspace: async () => {
        throw new Error("storage read failed");
      },
    };

    await expect(
      archiveByScope(listFailDeps, {
        scope: { kind: "workspace", workspaceId: "ws-list-fail" },
        requestId: "req-list-fail",
      }),
    ).rejects.toThrow(/storage read failed|ws-list-fail/i);
    expect(listFailRecordSpy).not.toHaveBeenCalled();

    const agentFailDeps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [{ workspaceId: "ws-agent-fail", cwd: repoDir, kind: "local_checkout" }],
    });
    const agentFailRecordSpy = vi.fn(agentFailDeps.archiveWorkspaceRecord);
    agentFailDeps.archiveWorkspaceRecord = agentFailRecordSpy;
    agentFailDeps.agentStorage = {
      listByWorkspace: async () =>
        [
          { id: "agent-stuck", workspaceId: "ws-agent-fail", archivedAt: null },
        ] as StoredAgentRecord[],
    };
    agentFailDeps.agentManager.archiveSnapshot = vi.fn(async () => {
      throw new Error("agent archive refused");
    });

    await expect(
      archiveByScope(agentFailDeps, {
        scope: { kind: "workspace", workspaceId: "ws-agent-fail" },
        requestId: "req-agent-fail",
      }),
    ).rejects.toThrow(/agent-stuck|agent archive refused/i);
    expect(agentFailRecordSpy).not.toHaveBeenCalled();
  });

  test("serializes concurrent archiveByScope and unarchiveSnapshot under shared workspaceLock so zero unarchived orphans remain", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const logger = pino({ level: "silent" });
    const workspaceId = "ws-concurrent-lock";
    const storage = new AgentStorage(path.join(paseoHome, "agents"), logger);
    const workspaceRegistry = new FileBackedWorkspaceRegistry(
      path.join(paseoHome, "projects", "workspaces.json"),
      logger,
    );
    await storage.initialize();
    await workspaceRegistry.initialize();
    await workspaceRegistry.upsert(
      createPersistedWorkspaceRecord({
        workspaceId,
        projectId: "prj_concurrent",
        cwd: repoDir,
        kind: "local_checkout",
        displayName: "Concurrent",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      }),
    );
    await storage.upsert({
      id: "agent-race-archived",
      provider: "codex",
      cwd: repoDir,
      workspaceId,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      lastActivityAt: "2026-12-01T00:00:00.000Z",
      lastUserMessageAt: null,
      title: "Race thread",
      labels: {},
      lastStatus: "closed",
      lastModeId: null,
      config: null,
      runtimeInfo: { provider: "codex", sessionId: null },
      persistence: null,
      archivedAt: "2026-12-01T01:00:00.000Z",
    });

    const baseWorkspaceLock = createWorkspaceLifecycleLock();
    let unarchiveWaitingOnLock!: () => void;
    const unarchiveEnteredLock = new Promise<void>((resolve) => {
      unarchiveWaitingOnLock = resolve;
    });
    let lockCalls = 0;
    const workspaceLock = {
      withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
        lockCalls += 1;
        if (lockCalls === 2) {
          unarchiveWaitingOnLock();
        }
        return baseWorkspaceLock.withLock(id, fn);
      },
    };
    const manager = new AgentManager({
      registry: storage,
      logger,
      workspaceLookup: (id) => workspaceRegistry.get(id),
      workspaceLock,
    });

    let releaseArchiveGate!: () => void;
    const archiveEntered = new Promise<void>((resolve) => {
      releaseArchiveGate = resolve;
    });
    let allowArchiveFinish!: () => void;
    const finishArchive = new Promise<void>((resolve) => {
      allowArchiveFinish = resolve;
    });

    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [{ workspaceId, cwd: repoDir, kind: "local_checkout" }],
    });
    deps.workspaceLock = workspaceLock;
    deps.agentManager = manager;
    deps.agentStorage = storage;
    deps.archiveWorkspaceRecord = async (id) => {
      releaseArchiveGate();
      await finishArchive;
      await workspaceRegistry.archive(id, new Date().toISOString());
    };

    const archivePromise = archiveByScope(deps, {
      scope: { kind: "workspace", workspaceId },
      requestId: "req-concurrent-lock",
    });
    await archiveEntered;

    // Concurrent unarchive queues behind workspaceLock while archiveByScope holds it.
    // Capture rejection synchronously so Node never emits an unhandled rejection warning.
    const unarchiveError = manager.unarchiveSnapshot("agent-race-archived").then(
      () => null,
      (err: unknown) => err,
    );
    await unarchiveEnteredLock;
    allowArchiveFinish();

    await archivePromise;
    expect(await unarchiveError).toMatchObject({ code: "agent_workspace_archived" });
    expect((await workspaceRegistry.get(workspaceId))?.archivedAt).toEqual(expect.any(String));
    expect((await storage.get("agent-race-archived"))?.archivedAt).toEqual(expect.any(String));
  });

  test("archives a workspace with live parent, live same-workspace child, and live internal child cleanly without Unknown agent failure", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const workspaceId = "wks_parent_child_teardown";
    const logger = pino({ level: "silent" });
    const storage = new AgentStorage(path.join(paseoHome, "agents"), logger);
    await storage.initialize();
    const workspaceRegistry = new FileBackedWorkspaceRegistry(
      path.join(paseoHome, "projects", "workspaces.json"),
      logger,
    );
    await workspaceRegistry.initialize();
    await workspaceRegistry.upsert(
      createPersistedWorkspaceRecord({
        workspaceId,
        projectId: "prj_parent_child",
        cwd: repoDir,
        kind: "local_checkout",
        displayName: "Parent child workspace",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      }),
    );

    const workspaceLock = createWorkspaceLifecycleLock();
    const manager = new AgentManager({
      clients: createTestAgentClients(),
      registry: storage,
      logger,
      workspaceLookup: (id) => workspaceRegistry.get(id),
      workspaceLock,
    });

    const parent = await manager.createAgent(
      { provider: "codex", cwd: repoDir, title: "Parent" },
      undefined,
      { workspaceId },
    );
    const child = await manager.createAgent(
      {
        provider: "codex",
        cwd: repoDir,
        title: "Public child",
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
      },
      undefined,
      { workspaceId },
    );
    const internalChild = await manager.createAgent(
      {
        provider: "codex",
        cwd: repoDir,
        title: "Internal child",
        internal: true,
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
      },
      undefined,
      { workspaceId },
    );

    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [{ workspaceId, cwd: repoDir, kind: "local_checkout" }],
    });
    deps.workspaceLock = workspaceLock;
    deps.agentManager = manager;
    deps.agentStorage = storage;
    deps.archiveWorkspaceRecord = async (id) => {
      await workspaceRegistry.archive(id, new Date().toISOString());
    };

    const result = await archiveByScope(deps, {
      scope: { kind: "workspace", workspaceId },
      requestId: "req-parent-child-teardown",
    });

    expect(result.archivedWorkspaceIds).toEqual([workspaceId]);
    expect(result.archivedAgentIds).toEqual(
      expect.arrayContaining([parent.id, child.id, internalChild.id]),
    );
    expect(manager.listAgents({ includeInternal: true })).toHaveLength(0);
    expect((await storage.get(parent.id))?.archivedAt).toEqual(expect.any(String));
    expect((await storage.get(child.id))?.archivedAt).toEqual(expect.any(String));
    expect((await workspaceRegistry.get(workspaceId))?.archivedAt).toEqual(expect.any(String));
  });

  test("fails closed when a live public agent remains in agentManager after archive pass", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const workspaceId = "wks_live_postcheck";
    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [{ workspaceId, cwd: repoDir, kind: "local_checkout" }],
    });
    const stuckLiveAgent = { id: "agent-still-live", workspaceId } as ManagedAgent;
    deps.agentManager = {
      listAgents: () => [stuckLiveAgent],
      getAgent: () => stuckLiveAgent,
      archiveAgent: vi.fn(async () => ({ archivedAt: new Date().toISOString() })),
      archiveSnapshot: vi.fn(async () => ({})),
    };
    deps.agentStorage = {
      listByWorkspace: async () => [],
    } as Pick<AgentStorage, "listByWorkspace">;

    await expect(
      archiveByScope(deps, {
        scope: { kind: "workspace", workspaceId },
        requestId: "req-live-postcheck",
      }),
    ).rejects.toMatchObject({
      code: "workspace_archive_failed",
      workspaceId,
      failedAgentIds: ["agent-still-live"],
    });
    expect(deps.activeWorkspaces.map((workspace) => workspace.workspaceId)).toEqual([workspaceId]);
  });

  test("archiveEmptyWorkspace serializes assertEmpty and record archive under workspaceLock", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const workspaceId = "wks_empty_lock_race";
    const workspaceLock = createWorkspaceLifecycleLock();
    const events: string[] = [];
    let workspaceHasThread = false;
    let releaseConcurrentJoin!: () => void;
    const joinedGate = new Promise<void>((resolve) => {
      releaseConcurrentJoin = resolve;
    });
    let concurrentEntered!: () => void;
    const enteredGate = new Promise<void>((resolve) => {
      concurrentEntered = resolve;
    });

    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [{ workspaceId, cwd: repoDir, kind: "local_checkout" }],
    });
    deps.workspaceLock = workspaceLock;

    // A concurrent writer (such as move_agent or createAgent) holds the workspace lock while
    // adding a thread to the workspace.
    const concurrentJoin = workspaceLock.withLock(workspaceId, async () => {
      events.push("join:start");
      concurrentEntered();
      await joinedGate;
      workspaceHasThread = true;
      events.push("join:done");
    });
    await enteredGate;

    const archivePromise = archiveByScope(deps, {
      scope: { kind: "workspace", workspaceId },
      requestId: "req-empty-lock-race",
      assertEmpty: async () => {
        events.push("assertEmpty");
        if (workspaceHasThread) {
          throw new Error("Workspace is no longer empty");
        }
      },
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(events).toEqual(["join:start"]);

    releaseConcurrentJoin();
    await concurrentJoin;
    await expect(archivePromise).rejects.toThrow("Workspace is no longer empty");
    expect(events).toEqual(["join:start", "join:done", "assertEmpty"]);
    expect(deps.activeWorkspaces.map((workspace) => workspace.workspaceId)).toEqual([workspaceId]);
  });

  test("refuses a request carrying both assertEmpty and assertNoThreads before anything changes", async () => {
    const workspaceId = "wks_checks_conflict";
    const deps = createArchiveDeps({
      paseoHome: "/tmp/paseo-checks-conflict",
      activeWorkspaces: [
        { workspaceId, cwd: "/tmp/paseo-checks-conflict/repo", kind: "local_checkout" },
      ],
    });
    const markWorkspaceArchiving = vi.fn();
    deps.markWorkspaceArchiving = markWorkspaceArchiving;

    await expect(
      archiveByScope(deps, {
        scope: { kind: "workspace", workspaceId },
        requestId: "req-checks-conflict",
        assertEmpty: async () => {},
        assertNoThreads: async () => {},
      }),
    ).rejects.toMatchObject({ code: "archive_checks_conflict" });
    expect(markWorkspaceArchiving).not.toHaveBeenCalled();
    expect(deps.activeWorkspaces.map((workspace) => workspace.workspaceId)).toEqual([workspaceId]);
  });
});
