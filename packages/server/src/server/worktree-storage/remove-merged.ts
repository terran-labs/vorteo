import { join } from "node:path";
import type { Logger } from "pino";

import type { TerminalManager } from "../../terminal/terminal-manager.js";
import { withTimeout } from "../../utils/promise-timeout.js";
import { samePaths } from "../../utils/worktree.js";
import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import { withWorkspaceLocks, type WorkspaceLifecycleLock } from "../workspace-lifecycle/lock.js";
import type {
  FileBackedProjectRegistry,
  FileBackedWorkspaceRegistry,
} from "../workspace-registry.js";
import {
  examinePlace,
  examineWorktree,
  readRepository,
  readSurroundings,
  type Examined,
  type KeepRules,
  type RepositoryWorktrees,
  type Surroundings,
  type WorktreeFacts,
} from "./examine.js";
import { openRemovals } from "./set-aside.js";
import { noteTerminalUse } from "./terminal-use.js";
import { placeOfThread, readSavedThreads, type ThreadPlace } from "./threads.js";

// Removes worktrees whose work is on the remote main branch, once nothing in them is unsaved, no
// listed thread or open workspace uses them and they were idle for some days. The branch stays,
// and no thread or workspace record changes. Whatever cannot be read keeps the worktree.

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Also the wait before the first look, which gives restart recovery time to pick work up. */
const LOOK_EVERY_MS = 60 * MINUTE_MS;
/** A shutdown does not wait longer than this for a removal that had already begun. */
const STOP_TIMEOUT_MS = 5_000;

export interface MergedWorktreesOptions {
  /** Null or absent turns this off. */
  idleDays: number | null | undefined;
  paseoHome: string;
  /** This installation's server ID, which it writes into every worktree it makes. */
  hostId: string;
  projects: Pick<FileBackedProjectRegistry, "list" | "loadedCleanly">;
  workspaces: Pick<FileBackedWorkspaceRegistry, "list" | "loadedCleanly">;
  workspaceLock: WorkspaceLifecycleLock;
  agentStorage: Pick<AgentStorage, "list">;
  agentManager: Pick<AgentManager, "listAgents" | "isRestartDraining">;
  terminals: Pick<
    TerminalManager,
    "listDirectories" | "getUnavailableError" | "subscribeTerminalsChanged"
  >;
  onRemoved(path: string): void;
  logger: Pick<Logger, "info" | "warn">;
  now?: () => number;
}

export interface MergedWorktrees {
  /** Brings back what a crash cut off. While this is off, only a worktree that is still whole. */
  start(): void;
  /** One look at every worktree. Returns the paths it removed. */
  look(): Promise<string[]>;
  /** Begins no removal from here on, and waits a moment for one already under way. */
  stop(): Promise<void>;
}

export function openMergedWorktrees(options: MergedWorktreesOptions): MergedWorktrees {
  const { idleDays, paseoHome, hostId, agentManager, logger, now = Date.now } = options;
  const enabled = typeof idleDays === "number";
  const removals = openRemovals(paseoHome, logger);
  const stopped = new AbortController();
  const stop = stopped.signal;
  let timer: NodeJS.Timeout | null = null;
  let unsubscribe = () => {};
  let running: Promise<string[]> | null = null;

  const mayRemove = () => !stop.aborted && !agentManager.isRestartDraining();
  const isFree = (examined: Examined | null) => examined?.reason === null && mayRemove();
  const rules = (): KeepRules => ({
    now: now(),
    idleMs: (idleDays ?? Infinity) * DAY_MS,
    onlyIfItCouldGo: true,
    stop,
  });

  /** Everybody a worktree could belong to, at this moment. */
  async function readNow(): Promise<Surroundings> {
    const unavailable = options.terminals.getUnavailableError?.();
    if (unavailable) throw unavailable;
    // After a failed read both lists look empty, as if nothing were open or protected.
    for (const list of [options.projects, options.workspaces]) {
      if (!(await list.loadedCleanly()))
        throw new Error("The saved projects or workspaces could not be read");
    }
    const [saved, stored, workspaces, projects] = await Promise.all([
      readSavedThreads(join(paseoHome, "agents"), stop),
      options.agentStorage.list(),
      options.workspaces.list(),
      options.projects.list(),
    ]);
    return readSurroundings(
      {
        paseoHome,
        hostId,
        projectRoots: projects
          .filter((project) => project.kind === "git" && !project.archivedAt)
          .map((project) => project.rootPath),
        // Both, because the daemon may hold a change that is not saved yet. The stricter one wins.
        threads: [...stored.map(placeOfThread), ...saved.records.map(placeOfThread), ...loaded()],
        damaged: saved.damaged,
        workspaces,
        foldersInUse: [...options.terminals.listDirectories(), process.cwd(), import.meta.dirname],
      },
      stop,
    );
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

  /** Reads Git and everybody's records anew. Null when Git no longer lists the worktree. */
  async function lookAgain(
    how: typeof examinePlace,
    root: string,
    path: string,
    movedFrom?: string,
  ): Promise<Examined | null> {
    const repository = await readRepository(root, stop);
    const worktree = repository.worktrees.find((candidate) => samePaths(candidate.path, path));
    if (!worktree) return null;
    return how({ ...worktree, movedFrom }, repository, await readNow(), rules());
  }

  /**
   * Checks everything again and removes the worktree, holding the lock of every workspace that was
   * ever opened on it. Restoring one comes first and keeps the folder, or waits until it is gone.
   */
  async function removeIfStillFree(
    { primary, remoteMain }: RepositoryWorktrees,
    { path, workspaces }: WorktreeFacts,
  ): Promise<boolean> {
    const workspaceIds = workspaces.map((workspace) => workspace.workspaceId);
    return withWorkspaceLocks(options.workspaceLock, workspaceIds, async () => {
      // Somebody may have come while this read the files or waited for the locks.
      if (!isFree(await lookAgain(examinePlace, primary, path))) return false;
      const removal = await removals.setAside(primary, path);
      const lookAside = () => lookAgain(examineWorktree, primary, removal.aside, path);
      let free: WorktreeFacts | null = null;
      try {
        // All of it twice. A process that still has the folder open may write while the first one
        // reads, and Git deletes right after the second.
        const last = isFree(await lookAside()) ? await lookAside() : null;
        if (last && isFree(last)) free = last.facts;
      } finally {
        if (!free) await removals.putBack(removal);
      }
      if (!free) return false;
      await removals.finish(removal);
      logRemoval(path, free, remoteMain);
      options.onRemoved(path);
      return true;
    });
  }

  function logRemoval(path: string, facts: WorktreeFacts, mergedInto: string | null) {
    logger.info(
      {
        path,
        branch: facts.branch,
        head: facts.head,
        mergedInto,
        lastUsedAt: facts.lastUsedAt === null ? null : new Date(facts.lastUsedAt).toISOString(),
        idleDays,
        archivedThreads: [...new Set(facts.threads.map((thread) => thread.id))],
        archivedWorkspaces: facts.workspaces.map((workspace) => workspace.workspaceId),
        checked: "made by Vorteo, every commit merged, nothing unsaved, nobody in it, idle",
      },
      "Removed a merged worktree and kept its branch",
    );
  }

  async function lookAtRepository(
    root: string,
    seen: Set<string>,
    removed: string[],
  ): Promise<void> {
    const repository = await readRepository(root, stop);
    if (seen.has(repository.commonDir)) return;
    seen.add(repository.commonDir);
    const surroundings = await readNow();
    for (const worktree of repository.worktrees) {
      if (!mayRemove()) return;
      try {
        const examined = await examineWorktree(worktree, repository, surroundings, rules());
        if (isFree(examined) && (await removeIfStillFree(repository, examined.facts)))
          removed.push(worktree.path);
      } catch (error) {
        logger.warn({ err: error, path: worktree.path }, "A merged worktree was not removed");
      }
    }
  }

  async function lookAtAll(): Promise<string[]> {
    if (!enabled) return [];
    await removals.recover({ halfDeleted: true });
    for (const folder of options.terminals.listDirectories()) await seeTerminal(folder);
    const removed: string[] = [];
    const seen = new Set<string>();
    for (const root of (await readNow()).projectRoots) {
      await lookAtRepository(root, seen, removed).catch((error: unknown) =>
        logger.warn({ err: error, root }, "A project's worktrees could not be read"),
      );
    }
    return removed;
  }

  const terminalsSeen = new Map<string, number>();
  /** A terminal that was closed counts as use too. A busy one reports changes all the time. */
  async function seeTerminal(folder: string): Promise<void> {
    if (now() - (terminalsSeen.get(folder) ?? 0) < MINUTE_MS) return;
    terminalsSeen.set(folder, now());
    await noteTerminalUse(folder, now()).catch((error: unknown) =>
      logger.warn({ err: error, folder }, "The use of a terminal could not be noted"),
    );
  }

  /** One piece of work at a time. */
  function run(work: () => Promise<string[]>): Promise<string[]> {
    running ??= work().finally(() => {
      running = null;
    });
    return running;
  }

  function runQuietly(work: () => Promise<string[]>): void {
    run(work).catch((error: unknown) =>
      logger.warn({ err: error }, "Could not look for merged worktrees"),
    );
  }

  return {
    look: () => run(lookAtAll),
    start() {
      if (stop.aborted || timer) return;
      runQuietly(async () => {
        await removals.recover({ halfDeleted: enabled });
        return [];
      });
      if (!enabled) return;
      unsubscribe = options.terminals.subscribeTerminalsChanged(({ cwd }) => void seeTerminal(cwd));
      timer = setInterval(() => runQuietly(lookAtAll), LOOK_EVERY_MS);
      timer.unref();
    },
    async stop() {
      stopped.abort();
      unsubscribe();
      if (timer) clearInterval(timer);
      if (!running) return;
      const message = "A look for merged worktrees was still under way";
      await withTimeout(running, STOP_TIMEOUT_MS, message).catch((error: unknown) =>
        logger.warn({ err: error }, "Stopped without waiting for merged worktrees"),
      );
    },
  };
}
