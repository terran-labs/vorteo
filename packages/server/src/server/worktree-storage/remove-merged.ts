import { join } from "node:path";
import type { Logger } from "pino";

import type { TerminalManager } from "../../terminal/terminal-manager.js";
import { withTimeout } from "../../utils/promise-timeout.js";
import type { ListedWorktree } from "../../utils/published-work.js";
import { removeUnchangedWorktree } from "../../utils/worktree.js";
import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import { withWorkspaceLocks, type WorkspaceLifecycleLock } from "../workspace-lifecycle/lock.js";
import type { ProjectRegistry, WorkspaceRegistry } from "../workspace-registry.js";
import {
  examinePlace,
  examineWorktree,
  readRepository,
  readSurroundings,
  type Surroundings,
  type WorktreeFacts,
} from "./examine.js";
import { placeOfThread, readSavedThreads, type ThreadPlace } from "./threads.js";

// Removes worktrees whose work is on the remote main branch, once nothing in them is unsaved, no
// listed thread or open workspace uses them and they were idle for some days. The branch stays,
// and no thread or workspace record changes. Whatever cannot be read keeps the worktree.

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** Also the wait before the first look, which gives restart recovery time to pick work up. */
const LOOK_EVERY_MS = HOUR_MS;
/** A shutdown does not wait longer than this for a removal that had already begun. */
const STOP_TIMEOUT_MS = 5_000;

export interface MergedWorktreesOptions {
  /** Null or absent turns this off. */
  idleDays: number | null | undefined;
  paseoHome: string;
  worktreesRoot?: string;
  projects: Pick<ProjectRegistry, "list">;
  workspaces: Pick<WorkspaceRegistry, "list">;
  workspaceLock: WorkspaceLifecycleLock;
  agentStorage: Pick<AgentStorage, "list">;
  agentManager: Pick<AgentManager, "listAgents" | "isRestartDraining">;
  terminals: Pick<TerminalManager, "listDirectories" | "getUnavailableError">;
  onRemoved(path: string): void;
  logger: Pick<Logger, "info" | "warn">;
  now?: () => number;
}

export interface MergedWorktrees {
  start(): void;
  /** One look at every worktree. Returns the paths it removed. */
  look(): Promise<string[]>;
  /** Begins no removal from here on, and waits a moment for one already under way. */
  stop(): Promise<void>;
}

export function openMergedWorktrees(options: MergedWorktreesOptions): MergedWorktrees {
  const { idleDays, paseoHome, agentManager, logger, now = Date.now } = options;
  if (typeof idleDays !== "number") {
    return { start() {}, look: async () => [], async stop() {} };
  }
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<string[]> | null = null;

  const mayRemove = () => !stopped && !agentManager.isRestartDraining();
  const rules = () => ({ now: now(), idleMs: idleDays * DAY_MS });

  /** Everybody a worktree could belong to, at this moment. */
  async function readNow(): Promise<Surroundings> {
    const unavailable = options.terminals.getUnavailableError?.();
    if (unavailable) throw unavailable;
    const [saved, stored, workspaces, projects] = await Promise.all([
      readSavedThreads(join(paseoHome, "agents")),
      options.agentStorage.list(),
      options.workspaces.list(),
      options.projects.list(),
    ]);
    return readSurroundings({
      paseoHome,
      worktreesRoot: options.worktreesRoot,
      projectRoots: projects
        .filter((project) => project.kind === "git" && !project.archivedAt)
        .map((project) => project.rootPath),
      // Both, because the daemon may hold a change that is not saved yet. The stricter one wins.
      threads: [...stored.map(placeOfThread), ...saved.records.map(placeOfThread), ...loaded()],
      damaged: saved.damaged,
      workspaces,
      foldersInUse: [...options.terminals.listDirectories(), process.cwd(), import.meta.dirname],
    });
  }

  /** A loaded thread counts as listed, whatever its record says. */
  function loaded(): ThreadPlace[] {
    return agentManager.listAgents({ includeInternal: true }).map((agent) => ({
      id: agent.id,
      title: null,
      cwd: agent.cwd,
      workspaceId: agent.workspaceId,
      listed: true,
      unfinished: agent.lifecycle !== "idle",
      factory: false,
      lastUsedAt: now(),
    }));
  }

  /**
   * Checks everything again and removes the worktree, holding the lock of every workspace that was
   * ever opened on it. Restoring one comes first and keeps the folder, or waits until it is gone.
   */
  async function removeIfStillFree(root: string, first: WorktreeFacts): Promise<boolean> {
    const workspaceIds = first.workspaces.map((workspace) => workspace.workspaceId);
    return withWorkspaceLocks(options.workspaceLock, workspaceIds, async () => {
      const repository = await readRepository(root);
      const worktree = repository.worktrees.find((candidate) => candidate.path === first.path);
      if (!worktree) return false;
      const again = { ...rules(), onlyIfItCouldGo: true };
      const { facts, reason } = await examineWorktree(worktree, repository, await readNow(), again);
      if (reason !== null) return false;
      // Reading its files and commits took a while. Somebody may have come meanwhile.
      const last = await examinePlace(worktree, repository, await readNow(), rules());
      if (last.reason !== null || !mayRemove()) return false;
      await removeUnchangedWorktree(repository.primary, worktree.path);
      logRemoval(worktree, facts, repository.remoteMain);
      options.onRemoved(worktree.path);
      return true;
    });
  }

  function logRemoval(worktree: ListedWorktree, facts: WorktreeFacts, mergedInto: string | null) {
    logger.info(
      {
        path: worktree.path,
        branch: worktree.branch,
        head: worktree.head,
        mergedInto,
        lastUsedAt: facts.lastUsedAt === null ? null : new Date(facts.lastUsedAt).toISOString(),
        idleDays,
        archivedThreads: [...new Set(facts.threads.map((thread) => thread.id))],
        archivedWorkspaces: facts.workspaces.map((workspace) => workspace.workspaceId),
        checked: "made by Vorteo, merged, nothing unsaved, nobody in it, idle long enough",
      },
      "Removed a merged worktree and kept its branch",
    );
  }

  async function lookAtRepository(
    root: string,
    seen: Set<string>,
    removed: string[],
  ): Promise<void> {
    const repository = await readRepository(root);
    if (seen.has(repository.commonDir)) return;
    seen.add(repository.commonDir);
    const surroundings = await readNow();
    for (const worktree of repository.worktrees) {
      if (!mayRemove()) return;
      try {
        const quick = { ...rules(), onlyIfItCouldGo: true };
        const { facts, reason } = await examineWorktree(worktree, repository, surroundings, quick);
        if (reason === null && (await removeIfStillFree(root, facts))) removed.push(worktree.path);
      } catch (error) {
        logger.warn({ err: error, path: worktree.path }, "A merged worktree was not removed");
      }
    }
  }

  async function lookAtAll(): Promise<string[]> {
    const removed: string[] = [];
    const seen = new Set<string>();
    for (const root of (await readNow()).projectRoots) {
      await lookAtRepository(root, seen, removed).catch((error: unknown) =>
        logger.warn({ err: error, root }, "A project's worktrees could not be read"),
      );
    }
    return removed;
  }

  function look(): Promise<string[]> {
    running ??= lookAtAll().finally(() => {
      running = null;
    });
    return running;
  }

  return {
    look,
    start() {
      if (stopped || timer) return;
      timer = setInterval(() => {
        look().catch((error: unknown) =>
          logger.warn({ err: error }, "Could not look for merged worktrees"),
        );
      }, LOOK_EVERY_MS);
      timer.unref();
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      if (!running) return;
      const message = "A look for merged worktrees was still under way";
      await withTimeout(running, STOP_TIMEOUT_MS, message).catch((error: unknown) =>
        logger.warn({ err: error }, "Stopped without waiting for merged worktrees"),
      );
    },
  };
}
