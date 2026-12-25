import { withWaitingQuestionsWarning } from "@/open-questions/archive-questions";
import { confirmDialog } from "@/utils/confirm-dialog";
import { i18n } from "@/i18n/i18next";
import { formatLostFiles, type WorkspaceArchiveLoss } from "@/workspace/archive-loss";
import type { SpaceArchiveThreads } from "@/workspace/archive-threads";

export interface WorktreeArchiveRisk {
  isDirty?: boolean | null;
  aheadOfOrigin?: number | null;
  diffStat?: { additions: number; deletions: number } | null;
  loss?: WorkspaceArchiveLoss | null;
  /** The threads that go with the Space, for every kind of Space. */
  threads?: SpaceArchiveThreads | "unknown";
}

export interface WorktreeArchiveRiskInput {
  archiveHasUncommittedChanges?: boolean | null;
  archiveUnpushedCommitCount?: number | null;
  diffStat?: WorktreeArchiveRisk["diffStat"];
}

export interface WorktreeArchiveConfirmationInput extends WorktreeArchiveRisk {
  workspaceName: string;
  /** Questions and approvals that would leave the owner's list unanswered. */
  waitingQuestions?: number;
}

export interface WorktreeArchiveWarningLabels {
  title: (workspaceName: string) => string;
  confirm: string;
  cancel: string;
  archivedThread: (count: number) => string;
  threadElsewhere: (count: number) => string;
  runningThread: (count: number) => string;
  threadsLoading: string;
  uncommittedChanges: string;
  uncommittedChangesWithDiff: (diffStat: string) => string;
  addedLine: (count: number) => string;
  deletedLine: (count: number) => string;
  unpushedCommit: (count: number) => string;
  uncommittedFiles: (changes: string, files: readonly string[], count: number) => string;
  ignoredFiles: (files: readonly string[], count: number) => string;
  detachedCommit: (count: number) => string;
  unchecked: string;
}

export function getWorktreeArchiveWarningLabels(
  t: (key: string, options?: Record<string, unknown>) => string,
): WorktreeArchiveWarningLabels {
  const label = (key: string, options?: Record<string, unknown>) =>
    t(`workspace.git.actions.archiveWarning.${key}`, options);
  return {
    title: (workspaceName) => label("title", { workspaceName }),
    confirm: label("confirm"),
    cancel: label("cancel"),
    archivedThread: (count) => label(count === 1 ? "archivedThread" : "archivedThreads", { count }),
    threadElsewhere: (count) =>
      label(count === 1 ? "threadElsewhere" : "threadsElsewhere", { count }),
    runningThread: (count) => label(count === 1 ? "runningThread" : "runningThreads", { count }),
    threadsLoading: label("threadsLoading"),
    uncommittedChanges: label("uncommittedChanges"),
    uncommittedChangesWithDiff: (diffStat) => label("uncommittedChangesWithDiff", { diffStat }),
    addedLine: (count) => label(count === 1 ? "addedLine" : "addedLines", { count }),
    deletedLine: (count) => label(count === 1 ? "deletedLine" : "deletedLines", { count }),
    unpushedCommit: (count) => label(count === 1 ? "unpushedCommit" : "unpushedCommits", { count }),
    uncommittedFiles: (changes, files, count) =>
      label("uncommittedFiles", { changes, files: formatLostFiles(files, count, t) }),
    ignoredFiles: (files, count) =>
      label("ignoredFiles", { files: formatLostFiles(files, count, t) }),
    detachedCommit: (count) => label(count === 1 ? "detachedCommit" : "detachedCommits", { count }),
    unchecked: label("unchecked"),
  };
}

export const DEFAULT_WORKTREE_ARCHIVE_WARNING_LABELS = getWorktreeArchiveWarningLabels(
  (key, options) => i18n.t(key, options),
);

export function toWorktreeArchiveRisk(input: WorktreeArchiveRiskInput): WorktreeArchiveRisk {
  return {
    isDirty: input.archiveHasUncommittedChanges,
    aheadOfOrigin: input.archiveUnpushedCommitCount,
    diffStat: input.diffStat,
  };
}

function formatDiffStat(
  diffStat: WorktreeArchiveRisk["diffStat"],
  labels: WorktreeArchiveWarningLabels,
): string | null {
  if (!diffStat) {
    return null;
  }

  const parts: string[] = [];
  if (diffStat.additions > 0) {
    parts.push(labels.addedLine(diffStat.additions));
  }
  if (diffStat.deletions > 0) {
    parts.push(labels.deletedLine(diffStat.deletions));
  }

  return parts.length > 0 ? parts.join(", ") : null;
}

function describeUncommittedChanges(
  { isDirty, diffStat, loss }: WorktreeArchiveRisk,
  labels: WorktreeArchiveWarningLabels,
): string | null {
  const hasDiffStatChanges = diffStat ? diffStat.additions > 0 || diffStat.deletions > 0 : false;
  const hasLostChanges = loss != null && loss.changedFileCount > 0;
  if (isDirty !== true && !(isDirty == null && hasDiffStatChanges) && !hasLostChanges) {
    return null;
  }
  const diffStatLabel = formatDiffStat(diffStat, labels);
  const changes = diffStatLabel
    ? labels.uncommittedChangesWithDiff(diffStatLabel)
    : labels.uncommittedChanges;
  return hasLostChanges
    ? labels.uncommittedFiles(changes, loss.changedFiles, loss.changedFileCount)
    : changes;
}

function describeThreads(
  threads: WorktreeArchiveRisk["threads"],
  labels: WorktreeArchiveWarningLabels,
): string[] {
  if (!threads) return [];
  if (threads === "unknown") return [labels.threadsLoading];
  if (threads.count === 0) return [];
  const lines = [labels.archivedThread(threads.count)];
  if (threads.elsewhere > 0) lines.push(labels.threadElsewhere(threads.elsewhere));
  if (threads.running > 0) lines.push(labels.runningThread(threads.running));
  return lines;
}

export function buildWorktreeArchiveRiskReasons(
  input: WorktreeArchiveRisk,
  labels: WorktreeArchiveWarningLabels = DEFAULT_WORKTREE_ARCHIVE_WARNING_LABELS,
): string[] {
  const reasons = describeThreads(input.threads, labels);
  const { loss } = input;
  const uncommitted = describeUncommittedChanges(input, labels);
  if (uncommitted) {
    reasons.push(uncommitted);
  }

  if ((input.aheadOfOrigin ?? 0) > 0) {
    const aheadOfOrigin = input.aheadOfOrigin ?? 0;
    reasons.push(labels.unpushedCommit(aheadOfOrigin));
  }

  if (loss && loss.detachedCommitCount > 0) {
    reasons.push(labels.detachedCommit(loss.detachedCommitCount));
  }
  if (loss && loss.ignoredFileCount > 0) {
    reasons.push(labels.ignoredFiles(loss.ignoredFiles, loss.ignoredFileCount));
  }
  if (loss?.incomplete) {
    reasons.push(labels.unchecked);
  }

  return reasons;
}

export function buildWorktreeArchiveConfirmationMessage(
  input: WorktreeArchiveConfirmationInput,
  labels: WorktreeArchiveWarningLabels = DEFAULT_WORKTREE_ARCHIVE_WARNING_LABELS,
): string | null {
  const reasons = buildWorktreeArchiveRiskReasons(input, labels);
  if (reasons.length === 0) {
    return null;
  }

  return reasons.join("\n");
}

/**
 * The one question before any Space is archived: its threads, what its worktree would lose, and the
 * questions that would go unanswered.
 * Nothing to name means nothing to ask.
 */
export async function confirmRiskyWorktreeArchive(
  input: WorktreeArchiveConfirmationInput,
  labels: WorktreeArchiveWarningLabels = DEFAULT_WORKTREE_ARCHIVE_WARNING_LABELS,
): Promise<boolean> {
  const dialog = withWaitingQuestionsWarning(
    {
      title: labels.title(input.workspaceName),
      message: buildWorktreeArchiveConfirmationMessage(input, labels) ?? "",
      confirmLabel: labels.confirm,
      cancelLabel: labels.cancel,
      destructive: true,
    },
    input.waitingQuestions ?? 0,
  );
  return dialog.message ? await confirmDialog(dialog) : true;
}
