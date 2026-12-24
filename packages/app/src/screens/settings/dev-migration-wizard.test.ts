import { describe, expect, it } from "vitest";
import {
  buildMigrationReceiptNotices,
  canRetireWithoutDataMigration,
  canSkipDataMigration,
  collectMigrationExcludableItems,
  formatMigrationBytes,
  formatMigrationReconciliationNote,
  initialStepFor,
  inventoryFileCount,
} from "./dev-migration-model";

describe("DevMigrationWizard model", () => {
  it("formats migration byte sizes clearly", () => {
    expect(formatMigrationBytes(512)).toBe("512 B");
    expect(formatMigrationBytes(2048)).toBe("2.0 KiB");
    expect(formatMigrationBytes(5 * 1024 * 1024)).toBe("5.0 MiB");
  });

  it("summarizes non-conflict registry reconciliation and unremapped path counts", () => {
    const base = {
      conversationsMigrated: 1,
      conversationsSkipped: 0,
      journalsMigrated: 0,
      uploadsMigrated: 0,
      creationsMigrated: 0,
      projectsMigrated: 1,
      schedulesMigrated: 0,
      providerFilesMigrated: 0,
      filesCopied: 2,
      filesSkipped: 1,
      symlinksRejected: 0,
      bytesCopied: 100,
      cwdRemapped: 0,
    };
    expect(formatMigrationReconciliationNote(base)).toBeNull();
    expect(
      formatMigrationReconciliationNote({
        ...base,
        projectsMatchedExisting: 2,
        workspacesMatchedExisting: 1,
        systemEntriesSkipped: 1,
        unremappedPathsCount: 3,
      }),
    ).toBe(
      "2 project(s) matched existing Host projects · 1 thread(s) folded into existing Host threads · 1 Dev system entry(ies) excluded (kept in the backup) · 3 container path(s) could not be remapped",
    );
    expect(
      collectMigrationExcludableItems({
        ...base,
        excludedPaths: ["agents/old.json"],
        conflictPaths: ["agents/bad.json: invalid", "agents/old.json"],
        unreadablePaths: ["uploads/locked"],
      }),
    ).toEqual(["agents/old.json", "agents/bad.json: invalid", "uploads/locked"]);
  });

  it("only allows skipping data migration when the inventory is readable and empty", () => {
    const empty = {
      sourceKind: "bind-mount" as const,
      conversations: 0,
      newConversations: 0,
      alreadyOnHostConversations: 0,
      journals: 0,
      requests: 0,
      uploads: 0,
      creations: 0,
      projects: 0,
      schedules: 0,
      providerFiles: 0,
      totalBytes: 0,
      symlinksSkipped: 0,
      unreadableEntries: 0,
      unreadablePaths: [],
      nonInertSkipped: 0,
    };
    expect(inventoryFileCount(empty)).toBe(0);
    expect(canSkipDataMigration(empty)).toBe(true);
    expect(canSkipDataMigration({ ...empty, projects: 1, totalBytes: 842 })).toBe(false);
    expect(canSkipDataMigration({ ...empty, sourceKind: "unavailable" })).toBe(false);
    expect(canSkipDataMigration({ ...empty, unreadableEntries: 1 })).toBe(false);
    expect(canSkipDataMigration(undefined)).toBe(false);

    // Capability-gated unavailable-source exit: only when coordinator explicitly proves container-absent or no-bind-mount
    expect(canRetireWithoutDataMigration(empty)).toBe(false);
    expect(canRetireWithoutDataMigration({ ...empty, sourceKind: "unavailable" })).toBe(false);
    expect(
      canRetireWithoutDataMigration({
        ...empty,
        sourceKind: "unavailable",
        unavailableReason: "container-absent",
      }),
    ).toBe(true);
    expect(
      canRetireWithoutDataMigration({
        ...empty,
        sourceKind: "unavailable",
        unavailableReason: "no-bind-mount",
      }),
    ).toBe(true);
  });

  it("starts at inspect for active or ignored Dev environments before data move", () => {
    expect(initialStepFor(null)).toBe("inspect");
    expect(initialStepFor({ state: "active", revision: "r1" })).toBe("inspect");
    expect(
      initialStepFor({ state: "ignored", revision: "r1", migration: { stage: "inspected" } }),
    ).toBe("inspect");
  });

  it("resumes directly at container disposition once data migration has completed or removal is pending", () => {
    expect(
      initialStepFor({
        state: "active",
        revision: "r2",
        migration: { stage: "migrated" },
      }),
    ).toBe("dispose");
    expect(
      initialStepFor({
        state: "removing",
        revision: "r2b",
        detail: "Stop the Dev container in Docker and retry.",
      }),
    ).toBe("dispose");
  });

  it("lands on done once the legacy Dev container is removed or converted to an Execution Node", () => {
    expect(initialStepFor({ state: "removed", revision: "r3" })).toBe("done");
    expect(
      initialStepFor({
        state: "converted",
        revision: "r4",
        migration: { stage: "converted" },
      }),
    ).toBe("done");
  });

  it("surfaces apply-time import skips as an error receipt notice", () => {
    const notices = buildMigrationReceiptNotices({
      conversationsMigrated: 1,
      conversationsSkipped: 0,
      journalsMigrated: 0,
      uploadsMigrated: 0,
      creationsMigrated: 0,
      projectsMigrated: 0,
      schedulesMigrated: 0,
      providerFilesMigrated: 0,
      filesCopied: 1,
      filesSkipped: 0,
      symlinksRejected: 0,
      bytesCopied: 100,
      cwdRemapped: 0,
      registryImportSkippedCount: 2,
      registryImportSkippedItems: ["conversation a: escapes root"],
    });
    const skippedNotice = notices.find((n) => n.id === "registry-import-skipped");
    expect(skippedNotice?.tone).toBe("error");
    expect(skippedNotice?.text).toMatch(/skipped 2 staged/i);
  });

  it("reports dropped transcript history and backup-only switch history in receipt notices", () => {
    const notices = buildMigrationReceiptNotices({
      conversationsMigrated: 2,
      conversationsSkipped: 0,
      journalsMigrated: 0,
      uploadsMigrated: 0,
      creationsMigrated: 0,
      projectsMigrated: 0,
      schedulesMigrated: 0,
      providerFilesMigrated: 0,
      filesCopied: 2,
      filesSkipped: 1,
      symlinksRejected: 0,
      bytesCopied: 200,
      cwdRemapped: 0,
      historyDroppedCount: 1,
      switchHistorySkippedCount: 2,
    });
    expect(notices.map((n) => n.id)).toEqual(
      expect.arrayContaining(["history-dropped", "switch-history-skipped"]),
    );
  });
});
