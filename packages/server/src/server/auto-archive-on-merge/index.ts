import { resolve } from "node:path";
import { LRUCache } from "lru-cache";
import type { Logger } from "pino";

import { archiveIfSafe, type AutoArchiveArchiveOptions } from "./archive-if-safe.js";
import { archiveThreadsIfSafe } from "./archive-threads-if-safe.js";
import type {
  WorkspaceGitRuntimeSnapshot,
  WorkspaceGitSubscription,
} from "../workspace-git-service.js";

export interface AutoArchiveOnMergeOptions extends AutoArchiveArchiveOptions {
  logger: Logger;
}

export interface AutoArchiveOnMergeDependencies {
  archiveIfSafe: typeof archiveIfSafe;
  archiveThreadsIfSafe: typeof archiveThreadsIfSafe;
  resolvePath: typeof resolve;
  now?: () => number;
}

const OPEN_PULL_REQUEST_LATCH_MAX = 1_024;
// A stray file deleted meanwhile changes none of what a refusal is remembered by.
const KEPT_FOR_FILES_RECHECK_MS = 10 * 60_000;

const defaultDependencies: AutoArchiveOnMergeDependencies = {
  archiveIfSafe,
  archiveThreadsIfSafe,
  resolvePath: resolve,
};

export function setupAutoArchiveOnMerge(
  options: AutoArchiveOnMergeOptions,
  deps: AutoArchiveOnMergeDependencies = defaultDependencies,
): WorkspaceGitSubscription {
  const log = options.logger.child({ module: "auto-archive-on-merge" });
  const inFlightCwds = new Set<string>();
  const openPullRequestUrlsByCwd = new LRUCache<string, string>({
    max: OPEN_PULL_REQUEST_LATCH_MAX,
  });
  // A refused loss check is not asked again until the pull request or the head commit changes,
  // or the wait has passed.
  const keptForFilesByCwd = new LRUCache<string, { key: string; at: number }>({
    max: OPEN_PULL_REQUEST_LATCH_MAX,
  });
  const now = deps.now ?? Date.now;
  const refusalKey = (url: string, headSha: string | undefined) => `${url}\n${headSha ?? ""}`;

  return options.workspaceGitService.onSnapshotUpdated((snapshot) => {
    const snapshotCwd = deps.resolvePath(snapshot.cwd);
    if (options.daemonConfigStore.get().autoArchiveAfterMerge !== true) {
      openPullRequestUrlsByCwd.delete(snapshotCwd);
      return;
    }

    const pullRequest = snapshot.forge.pullRequest;
    if (!pullRequest?.isMerged) {
      if (pullRequest?.state.toLowerCase() === "open") {
        openPullRequestUrlsByCwd.set(snapshotCwd, pullRequest.url);
      } else {
        openPullRequestUrlsByCwd.delete(snapshotCwd);
      }
      return;
    }
    if (openPullRequestUrlsByCwd.get(snapshotCwd) !== pullRequest.url) {
      openPullRequestUrlsByCwd.delete(snapshotCwd);
      return;
    }
    const kept = keptForFilesByCwd.get(snapshotCwd);
    if (
      kept?.key === refusalKey(pullRequest.url, snapshot.git.headSha) &&
      now() - kept.at < KEPT_FOR_FILES_RECHECK_MS
    ) {
      return;
    }
    if (inFlightCwds.has(snapshotCwd)) {
      return;
    }
    inFlightCwds.add(snapshotCwd);

    void (async () => {
      let freshSnapshot: WorkspaceGitRuntimeSnapshot | null;
      try {
        freshSnapshot = await options.workspaceGitService.getSnapshot(snapshot.cwd, {
          force: true,
          afterInFlight: true,
          reason: "auto-archive-on-merge",
        });
      } catch (error) {
        log.warn(
          { err: error, cwd: snapshot.cwd },
          "Failed to read snapshot for auto-archive; skipping",
        );
        return;
      }
      const freshPullRequest = freshSnapshot?.forge.pullRequest;
      if (
        !freshPullRequest?.isMerged ||
        freshPullRequest.url !== pullRequest.url ||
        openPullRequestUrlsByCwd.get(snapshotCwd) !== pullRequest.url
      ) {
        if (openPullRequestUrlsByCwd.get(snapshotCwd) === pullRequest.url) {
          openPullRequestUrlsByCwd.delete(snapshotCwd);
        }
        return;
      }

      const attachedWorkspaces = (await options.listActiveWorkspaces()).filter(
        (workspace) => deps.resolvePath(workspace.cwd) === snapshotCwd,
      );
      let archivedThreads = false;
      for (const workspace of attachedWorkspaces) {
        if (options.threadFoldersEnabled?.() === true) {
          const outcome = await deps.archiveThreadsIfSafe({
            workspaceId: workspace.workspaceId,
            snapshot: freshSnapshot,
            options,
            log,
          });
          if (outcome.kind === "archived") archivedThreads = true;
        } else {
          const outcome = await deps.archiveIfSafe({
            workspaceId: workspace.workspaceId,
            snapshot: freshSnapshot,
            options,
            log,
          });
          if (outcome === "kept-for-files") {
            keptForFilesByCwd.set(snapshotCwd, {
              key: refusalKey(pullRequest.url, freshSnapshot?.git.headSha),
              at: now(),
            });
          }
        }
      }
      // A merged pull request acts once: a thread brought back at the merged head stays.
      if (archivedThreads) openPullRequestUrlsByCwd.delete(snapshotCwd);
    })()
      .catch((error) => {
        log.warn({ err: error, cwd: snapshot.cwd }, "Failed to auto-archive attached workspaces");
      })
      .finally(() => {
        inFlightCwds.delete(snapshotCwd);
      });
  });
}
