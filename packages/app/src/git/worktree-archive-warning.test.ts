import { describe, expect, it } from "vitest";

import {
  buildWorktreeArchiveConfirmationMessage,
  buildWorktreeArchiveRiskReasons,
  toWorktreeArchiveRisk,
} from "@/git/worktree-archive-warning";
import { inspectArchiveLoss } from "@/workspace/archive-loss";

describe("workspace archive warning for worktree backing", () => {
  it("does not require a confirmation for clean and pushed worktrees", () => {
    expect(
      buildWorktreeArchiveConfirmationMessage({
        workspaceName: "feature",
        isDirty: false,
        aheadOfOrigin: 0,
        diffStat: null,
      }),
    ).toBeNull();
  });

  it("explains uncommitted line changes", () => {
    expect(
      buildWorktreeArchiveRiskReasons({
        isDirty: true,
        aheadOfOrigin: 0,
        diffStat: { additions: 12, deletions: 1 },
      }),
    ).toEqual(["Uncommitted changes (12 added lines, 1 deleted line)"]);
  });

  it("treats nonzero diff stats as dirty when dirty state is missing", () => {
    expect(
      buildWorktreeArchiveRiskReasons({
        isDirty: undefined,
        aheadOfOrigin: 0,
        diffStat: { additions: 4, deletions: 0 },
      }),
    ).toEqual(["Uncommitted changes (4 added lines)"]);
  });

  it("explains unpushed commits", () => {
    expect(
      buildWorktreeArchiveRiskReasons({
        isDirty: false,
        aheadOfOrigin: 2,
        diffStat: null,
      }),
    ).toEqual(["2 unpushed commits"]);
  });

  it("names the uncommitted and the ignored files that would be lost", () => {
    const [uncommitted, ignored, ...others] = buildWorktreeArchiveRiskReasons({
      isDirty: false,
      aheadOfOrigin: 0,
      loss: {
        changedFiles: ["plan.md"],
        changedFileCount: 1,
        ignoredFiles: [".env", "notes.md", "local.db"],
        ignoredFileCount: 5,
        detachedCommitCount: 0,
        incomplete: false,
      },
    });
    expect(uncommitted).toContain("plan.md");
    expect(ignored).toContain(".env, notes.md, local.db");
    expect(others).toEqual([]);
  });

  it("asks before archiving when the Host cannot say what would be lost", async () => {
    const loss = await inspectArchiveLoss(
      {
        inspectWorkspaceArchive: async () => {
          throw new Error("Timed out");
        },
      },
      "workspace-1",
    );
    expect(
      buildWorktreeArchiveRiskReasons({ isDirty: false, aheadOfOrigin: 0, loss }),
    ).toHaveLength(1);
  });

  it("includes every archive risk in the confirmation copy", () => {
    expect(
      buildWorktreeArchiveConfirmationMessage({
        workspaceName: "risky-feature",
        isDirty: true,
        aheadOfOrigin: 1,
        diffStat: { additions: 1, deletions: 3 },
      }),
    ).toBe("Uncommitted changes (1 added line, 3 deleted lines)\n1 unpushed commit");
  });

  it("maps archive workspace fields into the shared worktree risk shape", () => {
    expect(
      toWorktreeArchiveRisk({
        archiveHasUncommittedChanges: true,
        archiveUnpushedCommitCount: 3,
        diffStat: { additions: 2, deletions: 1 },
      }),
    ).toEqual({
      isDirty: true,
      aheadOfOrigin: 3,
      diffStat: { additions: 2, deletions: 1 },
    });
  });
});
