import { useShallow } from "zustand/shallow";
import { useCreateFlowStore, type PendingCreateAttempt } from "@/stores/create-flow-store";
import { hostSupportsEffectiveFeature } from "@/runtime/host-features";
import {
  useSessionStore,
  type SessionState,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import type { WorkspaceAgentActivity } from "@/utils/workspace-agent-activity";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";

interface EffectiveWorkspaceStatus {
  status: WorkspaceDescriptor["status"];
  enteredAt: Date | null;
}

/**
 * COMPAT(workspaceTerminalFinished): whether the Host says which workspaces hold a finished
 * terminal. A workspace's own status does not say whether a thread or a terminal finished, so
 * without this a finished terminal could be lost beside a finished sub-thread.
 */
export function reportsFinishedTerminals(
  session:
    | {
        serverInfo?: SessionState["serverInfo"];
        cachedServerFeatures?: SessionState["cachedServerFeatures"];
      }
    | undefined,
): boolean {
  return hostSupportsEffectiveFeature(session, "workspaceTerminalFinished");
}

interface EffectiveWorkspaceStatusInput {
  serverId: string;
  workspace: WorkspaceDescriptor;
  pendingCreateAttempts?: Record<string, PendingCreateAttempt>;
  workspaceAgentActivity?: ReadonlyMap<string, WorkspaceAgentActivity>;
  /**
   * A workspace whose finished threads all report to the threads that started them reads Idle:
   * their starters read the results, not the owner. A finished terminal still reads Ready to
   * review. Off, both do; keep it off unless `reportsFinishedTerminals`.
   */
  startedThreadsReadDone?: boolean;
}

export function deriveEffectiveWorkspaceStatus(
  input: EffectiveWorkspaceStatusInput,
): EffectiveWorkspaceStatus {
  const effective = reportedWorkspaceStatus(input);
  const readElsewhere =
    input.startedThreadsReadDone &&
    effective.status === "attention" &&
    !input.workspace.terminalFinished &&
    input.workspaceAgentActivity?.get(input.workspace.id)?.finishedForStarters;
  return readElsewhere ? { ...effective, status: "done" } : effective;
}

function reportedWorkspaceStatus(input: EffectiveWorkspaceStatusInput): EffectiveWorkspaceStatus {
  const rootAgentActivity = input.workspaceAgentActivity?.get(input.workspace.id);
  if (input.workspace.status !== "needs_input" && rootAgentActivity?.status === "needs_input") {
    return rootAgentActivity;
  }

  if (input.workspace.status !== "done") {
    return { status: input.workspace.status, enteredAt: input.workspace.statusEnteredAt };
  }

  const pendingStartedAt = getPendingInitialAgentCreateStartedAt({
    serverId: input.serverId,
    workspaceId: input.workspace.id,
    pendingCreateAttempts: input.pendingCreateAttempts,
  });
  if (pendingStartedAt) {
    return { status: "running", enteredAt: pendingStartedAt };
  }

  if (rootAgentActivity && rootAgentActivity.status !== "done") {
    return rootAgentActivity;
  }

  return { status: input.workspace.status, enteredAt: input.workspace.statusEnteredAt };
}

function getPendingInitialAgentCreateStartedAt(input: {
  serverId: string;
  workspaceId: string;
  pendingCreateAttempts: Record<string, PendingCreateAttempt> | undefined;
}): Date | null {
  let latestStartedAt: Date | null = null;
  for (const pending of Object.values(input.pendingCreateAttempts ?? {})) {
    if (pending.serverId !== input.serverId) continue;
    if (pending.workspaceId !== input.workspaceId) continue;
    if (pending.lifecycle === "abandoned") continue;
    const startedAt = new Date(pending.timestamp);
    if (!latestStartedAt || startedAt > latestStartedAt) {
      latestStartedAt = startedAt;
    }
  }
  return latestStartedAt;
}

export function useWorkspaceStatus(serverId: string, workspaceId: string) {
  const pendingCreateAttempts = useCreateFlowStore((state) => state.pendingByDraftId);
  return useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      if (!session) return null;
      const key = resolveWorkspaceMapKeyByIdentity({ workspaces: session.workspaces, workspaceId });
      const workspace = key ? session.workspaces.get(key) : null;
      if (!workspace) return null;
      return deriveEffectiveWorkspaceStatus({
        serverId,
        workspace,
        pendingCreateAttempts,
        workspaceAgentActivity: session.workspaceAgentActivity,
      }).status;
    }),
  );
}
