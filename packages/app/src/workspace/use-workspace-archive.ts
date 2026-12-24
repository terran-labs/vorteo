import { waitingQuestionsInWorkspaces } from "@/open-questions/archive-questions";
import { workspacesArchivedWith } from "@/task-environments/workspaces";
import {
  getWorkspaceArchiveBlockReason,
  useWorkspaceArchiveBlockReason,
} from "./lifecycle/archive";
import { useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { selectHostFeature } from "@/runtime/host-features";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useToast } from "@/contexts/toast-context";
import {
  confirmRiskyWorktreeArchive,
  DEFAULT_WORKTREE_ARCHIVE_WARNING_LABELS,
  type WorktreeArchiveWarningLabels,
} from "@/git/worktree-archive-warning";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import {
  inspectArchiveLoss,
  UNCHECKED_LOSS,
  type WorkspaceArchiveLoss,
} from "@/workspace/archive-loss";
import { readSpaceArchiveThreads } from "@/workspace/archive-threads";
import { archiveWorkspaceOptimistically } from "@/workspace/workspace-archive";
import {
  FACTORY_MANAGED_EXPLANATION,
  selectFactoryMembership,
} from "./lifecycle/factory-membership";

// COMPAT(archiveLossCheck): added 2026-12-22; an older Host is not asked and warns as before.
async function readArchiveLoss(
  serverId: string,
  workspaceId: string,
): Promise<WorkspaceArchiveLoss | null> {
  const client = getHostRuntimeStore().getClient(serverId);
  const supported = selectHostFeature(useSessionStore.getState(), serverId, "archiveLossCheck");
  return client && supported ? inspectArchiveLoss(client, workspaceId) : null;
}

function purgeArchivedWorkspaceState(input: { serverId: string; workspaceId: string }): void {
  const workspaceKey = buildWorkspaceTabPersistenceKey(input);
  if (workspaceKey) {
    useWorkspaceLayoutStore.getState().purgeWorkspace(workspaceKey);
  }
}

export interface ArchiveWorkspaceInput {
  serverId: string;
  workspaceId: string;
  workspaceKind: WorkspaceDescriptor["workspaceKind"];
  name: string;
  isDirty?: boolean | null;
  aheadOfOrigin?: number | null;
  diffStat?: { additions: number; deletions: number } | null;
  warningLabels?: WorktreeArchiveWarningLabels;
  onArchiveStarted: () => void;
  onSetHiding?: (hiding: boolean) => void;
}

export interface WorkspaceArchiveController {
  archive: () => void;
  archiveProtected: boolean;
  archiveBlockReason: string | null;
}

export function useWorkspaceArchive(input: ArchiveWorkspaceInput): WorkspaceArchiveController {
  const {
    serverId,
    workspaceId,
    workspaceKind,
    name,
    isDirty,
    aheadOfOrigin,
    diffStat,
    warningLabels = DEFAULT_WORKTREE_ARCHIVE_WARNING_LABELS,
    onArchiveStarted,
    onSetHiding,
  } = input;
  const { t } = useTranslation();
  const toast = useToast();
  const archiveBlockReason = useWorkspaceArchiveBlockReason(serverId, workspaceId);
  const archiveProtected = archiveBlockReason !== null;

  const archiveWorkspaceRecord = useCallback(
    async (discardFiles: boolean) => {
      const reason = getWorkspaceArchiveBlockReason(serverId, workspaceId);
      if (reason) {
        toast.error(reason);
        return;
      }
      const client = getHostRuntimeStore().getClient(serverId);
      if (!client) {
        toast.error(t("sidebar.workspace.toasts.hostDisconnected"));
        return;
      }
      try {
        await archiveWorkspaceOptimistically({
          client,
          onArchiveStarted: () => {
            onSetHiding?.(true);
            onArchiveStarted();
          },
          workspace: {
            serverId,
            workspaceId,
          },
          worktreeFiles: discardFiles ? "discard" : undefined,
        });
        purgeArchivedWorkspaceState({ serverId, workspaceId });
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : t("sidebar.workspace.toasts.archiveFailed"),
        );
      } finally {
        onSetHiding?.(false);
      }
    },
    [onArchiveStarted, onSetHiding, serverId, t, toast, workspaceId],
  );

  // One question at a time: the Host is asked first, so a second press can come before the dialog.
  const isArchiving = useRef(false);
  const archive = useCallback(() => {
    if (isArchiving.current) {
      return;
    }
    isArchiving.current = true;
    void (async () => {
      if (selectFactoryMembership(useSessionStore.getState(), serverId, workspaceId)) {
        toast.error(FACTORY_MANAGED_EXPLANATION);
        return;
      }
      const reason = getWorkspaceArchiveBlockReason(serverId, workspaceId);
      if (reason) {
        toast.error(reason);
        return;
      }
      onSetHiding?.(true);
      const loss =
        workspaceKind === "worktree" ? await readArchiveLoss(serverId, workspaceId) : null;
      // Every thread filed in the workspace goes with it, and so do the questions they hold.
      const going = workspacesArchivedWith(useSessionStore.getState().sessions, {
        serverId,
        workspaceId,
      });
      const confirmed = await confirmRiskyWorktreeArchive(
        {
          workspaceName: name,
          ...(workspaceKind === "worktree" ? { isDirty, aheadOfOrigin, diffStat, loss } : null),
          threads: readSpaceArchiveThreads({ serverId, workspaceId }),
          waitingQuestions: waitingQuestionsInWorkspaces(going),
        },
        warningLabels,
      );
      if (!confirmed) {
        return;
      }
      // Without an answer nothing was named, so the Host still checks and keeps what it finds.
      const discardFiles = loss !== null && loss !== UNCHECKED_LOSS;
      await archiveWorkspaceRecord(discardFiles);
    })().finally(() => {
      isArchiving.current = false;
      onSetHiding?.(false);
    });
  }, [
    serverId,
    workspaceId,
    toast,
    aheadOfOrigin,
    archiveWorkspaceRecord,
    diffStat,
    isDirty,
    name,
    onSetHiding,
    warningLabels,
    workspaceKind,
  ]);

  return {
    archive,
    archiveProtected,
    archiveBlockReason,
  };
}
