import { useMemo } from "react";
import { useWorkspaceThreadRows } from "@/components/sidebar/workspace-thread-rows";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceReviewTasks } from "@/task-checklist/use-workspace-review-tasks";
import type { TodoEntry } from "@/types/stream";
import {
  resolveWorkspaceStatusState,
  type SidebarStateBucket,
  type SidebarStatusKeyState,
} from "@/utils/sidebar-agent-state";

function useTerminalFinished(serverId: string, workspaceId: string): boolean | undefined {
  return useSessionStore(
    (state) => state.sessions[serverId]?.workspaces.get(workspaceId)?.terminalFinished,
  );
}

/**
 * The state a workspace row and its hover card show, from the same rule a folded project uses
 * (`resolveWorkspaceStatusState`), with the review items the Waiting hourglass explains.
 */
export function useWorkspaceStatusState(input: {
  serverId: string;
  workspaceId: string;
  bucket: SidebarStateBucket;
  /** Every agent in the workspace works one Factory issue. */
  factoryWorker?: boolean;
}): { state: SidebarStatusKeyState; reviewTasks: TodoEntry[] } {
  const { serverId, workspaceId, bucket, factoryWorker } = input;
  const reviewTasks = useWorkspaceReviewTasks(serverId, workspaceId);
  const threads = useWorkspaceThreadRows(serverId, workspaceId);
  const terminalFinished = useTerminalFinished(serverId, workspaceId);
  const state = useMemo(
    () =>
      resolveWorkspaceStatusState({
        bucket,
        threadStates: threads.map((thread) => thread.state),
        reviewTaskCount: reviewTasks.length,
        factoryWorker,
        terminalFinished,
      }),
    [bucket, reviewTasks.length, factoryWorker, terminalFinished, threads],
  );
  return { state, reviewTasks };
}

/**
 * The state a workspace row's title strength and spoken name follow: its own status, unless a
 * thread in it is Stalled or every failure in it was reported, when they follow the row's mark.
 */
export function useWorkspaceNamedState(
  workspace: Pick<
    SidebarWorkspaceEntry,
    "serverId" | "workspaceId" | "statusBucket" | "factoryIssue"
  >,
): SidebarStatusKeyState {
  const { serverId, workspaceId, statusBucket } = workspace;
  const threads = useWorkspaceThreadRows(serverId, workspaceId);
  const terminalFinished = useTerminalFinished(serverId, workspaceId);
  const factoryWorker = workspace.factoryIssue !== undefined;
  return useMemo(() => {
    const state = resolveWorkspaceStatusState({
      bucket: statusBucket,
      threadStates: threads.map((thread) => thread.state),
      // Only a quieter state than these two depends on the review items.
      reviewTaskCount: 0,
      factoryWorker,
      terminalFinished,
    });
    // Failed gives way only when every failure was reported, to whatever the mark then shows.
    const followsMark = statusBucket === "failed" || state === "stalled" || state === "failed_seen";
    return followsMark ? state : statusBucket;
  }, [factoryWorker, statusBucket, terminalFinished, threads]);
}
