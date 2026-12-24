import { useMemo } from "react";
import { useWorkspaceThreadRows } from "@/components/sidebar/workspace-thread-rows";
import { useWorkspaceReviewTasks } from "@/task-checklist/use-workspace-review-tasks";
import type { TodoEntry } from "@/types/stream";
import {
  resolveWorkspaceStatusState,
  type SidebarStateBucket,
  type SidebarStatusKeyState,
} from "@/utils/sidebar-agent-state";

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
  const state = useMemo(
    () =>
      resolveWorkspaceStatusState({
        bucket,
        threadStates: threads.map((thread) => thread.state),
        reviewTaskCount: reviewTasks.length,
        factoryWorker,
      }),
    [bucket, reviewTasks.length, factoryWorker, threads],
  );
  return { state, reviewTasks };
}
