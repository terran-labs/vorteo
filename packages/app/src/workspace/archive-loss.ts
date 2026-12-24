import type {
  DaemonClient,
  WorkspaceArchiveInspectPayload,
} from "@getpaseo/client/internal/daemon-client";

/** What archiving a workspace would delete for good, as its Host reports it. */
export type WorkspaceArchiveLoss = NonNullable<WorkspaceArchiveInspectPayload["loss"]>;

// Long enough for a large worktree on a cold disk. Then the dialog opens anyway.
const INSPECT_TIMEOUT_MS = 5_000;

/** Stands for "the Host did not answer", so nobody may be said to have agreed to a loss. */
export const UNCHECKED_LOSS: WorkspaceArchiveLoss = {
  changedFiles: [],
  changedFileCount: 0,
  ignoredFiles: [],
  ignoredFileCount: 0,
  detachedCommitCount: 0,
  incomplete: true,
};

/** Asks the Host. No answer in time, or an error, counts as something that may be lost. */
export async function inspectArchiveLoss(
  client: Pick<DaemonClient, "inspectWorkspaceArchive">,
  workspaceId: string,
): Promise<WorkspaceArchiveLoss | null> {
  try {
    return (await client.inspectWorkspaceArchive(workspaceId, { timeout: INSPECT_TIMEOUT_MS }))
      .loss;
  } catch {
    return UNCHECKED_LOSS;
  }
}

export function formatLostFiles(
  files: readonly string[],
  count: number,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const names = files.join(", ");
  return count > files.length
    ? t("workspace.git.actions.archiveWarning.filesAndMore", {
        files: names,
        count: count - files.length,
      })
    : names;
}
