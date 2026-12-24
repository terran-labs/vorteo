import type {
  DevEnvironmentStatus,
  DevMigrationInventory,
  DevMigrationResult,
  KeptFromHostConversation,
} from "@getpaseo/protocol/dev-environment";

export type WizardStep = "inspect" | "migrate" | "dispose" | "done";

export function formatMigrationBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export function inventoryFileCount(inventory?: DevMigrationInventory): number {
  if (!inventory) return 0;
  return (
    inventory.conversations +
    inventory.journals +
    inventory.requests +
    inventory.uploads +
    inventory.creations +
    inventory.projects +
    inventory.schedules +
    (inventory.messageQueues ?? 0) +
    inventory.providerFiles
  );
}

export function canSkipDataMigration(inventory?: DevMigrationInventory): boolean {
  if (!inventory || inventory.sourceKind === "unavailable") return false;
  if (inventory.python3Missing) return false;
  if ((inventory.unreadableEntries ?? 0) > 0) return false;
  return inventoryFileCount(inventory) === 0;
}

export function canRetireWithoutDataMigration(inventory?: DevMigrationInventory): boolean {
  return (
    inventory?.sourceKind === "unavailable" &&
    (inventory.unavailableReason === "container-absent" ||
      inventory.unavailableReason === "no-bind-mount")
  );
}

export interface ReceiptNotice {
  id: string;
  tone: "hint" | "error";
  text: string;
}

function summarizeList(items?: string[], limit = 10): string {
  if (!items || items.length === 0) return "";
  if (items.length <= limit) return items.join(", ");
  return `${items.slice(0, limit).join(", ")} (+${items.length - limit} more)`;
}

function buildMigrationReceiptHints(result: DevMigrationResult): ReceiptNotice[] {
  const notices: ReceiptNotice[] = [];
  if (result.cwdRemapped > 0) {
    notices.push({
      id: "cwd-remapped",
      tone: "hint",
      text: `Remapped ${result.cwdRemapped} workspace path${result.cwdRemapped === 1 ? "" : "s"} from container paths to your Host projects directory.`,
    });
  }
  if ((result.schedulesPaused ?? 0) > 0) {
    notices.push({
      id: "schedules-paused",
      tone: "hint",
      text: `${result.schedulesPaused} schedule(s) arrived paused (${summarizeList(result.pausedScheduleNames)}) so Dev and Host do not run them twice. Resume them in Schedules after retiring the container.`,
    });
  }
  if (result.homeTranscriptsUnavailable) {
    notices.push({
      id: "home-transcripts-unavailable",
      tone: "hint",
      text: "Default-home provider transcripts (~/.claude, ~/.codex, ~/.pi) were unavailable because only /home/paseo/.paseo is bind-mounted.",
    });
  }
  if ((result.historyDroppedCount ?? 0) > 0) {
    notices.push({
      id: "history-dropped",
      tone: "hint",
      text: `${result.historyDroppedCount} conversation(s) imported without transcript history (referenced transcript missing, not copied, or session id invalid).`,
    });
  }
  if ((result.switchHistorySkippedCount ?? 0) > 0) {
    notices.push({
      id: "switch-history-skipped",
      tone: "hint",
      text: "History from before an account switch is kept in the backup directory and is not shown on the Host.",
    });
  }
  if ((result.unmappedAccountsCount ?? 0) > 0) {
    notices.push({
      id: "unmapped-accounts",
      tone: "hint",
      text: `${result.unmappedAccountsCount} Dev-only account(s) (${summarizeList(result.unmappedAccountIds)}) are not bound on this Host; their transcripts were preserved in the backup directory instead of creating new Host accounts.`,
    });
  }
  if ((result.excludedCount ?? 0) > 0) {
    notices.push({
      id: "excluded-items",
      tone: "hint",
      text: `${result.excludedCount} item(s) left out at your choice (${summarizeList(result.excludedPaths)}); any readable Dev copies are kept in the pre-migration backup directory.`,
    });
  }
  const reconciliationNote = formatMigrationReconciliationNote(result);
  if (reconciliationNote) {
    notices.push({ id: "reconciliation", tone: "hint", text: reconciliationNote });
  }
  return notices;
}

function buildMigrationReceiptErrors(result: DevMigrationResult): ReceiptNotice[] {
  const notices: ReceiptNotice[] = [];
  if (result.registryImportError) {
    notices.push({
      id: "registry-import-error",
      tone: "error",
      text: `Host startup could not import all staged Dev data (${result.registryImportError}). Reconcile or re-run data migration before removing the Dev container.`,
    });
  }
  if ((result.registryImportSkippedCount ?? 0) > 0) {
    notices.push({
      id: "registry-import-skipped",
      tone: "error",
      text: `Host startup skipped ${result.registryImportSkippedCount} staged item(s) (${summarizeList(result.registryImportSkippedItems)}). Reconcile or leave them out and re-run migration before removing the Dev container.`,
    });
  }
  if ((result.conflictsCount ?? 0) > 0) {
    notices.push({
      id: "conflicts",
      tone: "error",
      text: `${result.conflictsCount} item(s) could not be imported automatically (${summarizeList(result.conflictPaths)}). Their Dev copies are preserved in the backup directory.`,
    });
  }
  if ((result.unreadableEntries ?? 0) > 0) {
    notices.push({
      id: "unreadable",
      tone: "error",
      text: `${result.unreadableEntries} unreadable Dev entry(ies) (${summarizeList(result.unreadablePaths)}).`,
    });
  }
  return notices;
}

export function buildMigrationReceiptNotices(result: DevMigrationResult): ReceiptNotice[] {
  return [...buildMigrationReceiptHints(result), ...buildMigrationReceiptErrors(result)];
}

export function collectMigrationExcludableItems(result?: DevMigrationResult): string[] {
  if (!result) return [];
  const items = [
    ...(result.excludedPaths ?? []),
    ...(result.conflictPaths ?? []),
    ...(result.unreadablePaths ?? []),
  ];
  return Array.from(new Set(items));
}

export function formatMigrationReconciliationNote(result: DevMigrationResult): string | null {
  const parts: string[] = [];
  if ((result.projectsMatchedExisting ?? 0) > 0) {
    parts.push(`${result.projectsMatchedExisting} project(s) matched existing Host projects`);
  }
  if ((result.workspacesMatchedExisting ?? 0) > 0) {
    parts.push(`${result.workspacesMatchedExisting} thread(s) folded into existing Host threads`);
  }
  if ((result.workspacesSkippedExisting ?? 0) > 0) {
    parts.push(`${result.workspacesSkippedExisting} thread(s) already existed on Host`);
  }
  if ((result.labelsSkippedExisting ?? 0) > 0) {
    parts.push(`${result.labelsSkippedExisting} label(s) already existed on Host`);
  }
  if ((result.systemEntriesSkipped ?? 0) > 0) {
    parts.push(
      `${result.systemEntriesSkipped} Dev system entry(ies) excluded (kept in the backup)`,
    );
  }
  if ((result.unremappedPathsCount ?? 0) > 0) {
    parts.push(`${result.unremappedPathsCount} container path(s) could not be remapped`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function shouldAutoInspectOnOpen(
  status: DevEnvironmentStatus,
  nextStep: WizardStep,
): boolean {
  if (nextStep !== "inspect") return false;
  if (status.state !== "active" && status.state !== "ignored") return false;
  const inventory = status.migration?.inventory;
  return !inventory || inventory.sourceKind === "unavailable";
}

export function activeWizardAlert(
  error: string | null,
  status: DevEnvironmentStatus | null,
): string | null {
  if (error) return error;
  if (status?.state === "removing" && status.detail) return status.detail;
  return null;
}

export function initialStepFor(status: DevEnvironmentStatus | null): WizardStep {
  if (!status) return "inspect";
  if (status.state === "removed" || status.state === "converted") return "done";
  if (status.state === "removing") return "dispose";
  if (status.migration?.stage === "migrated") return "dispose";
  return "inspect";
}

/**
 * The legacy Dev container's serverId once its lifecycle record suppresses participation
 * (`ignored`, `removing`, `removed`, or `converted`), matching the server's projection.
 */
export function retiredDevEnvironmentId(status: DevEnvironmentStatus | null): string | null {
  if (!status?.environmentId) return null;
  if (status.state === "active" || status.state === "not-installed") return null;
  const trimmed = status.environmentId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Conversations where the Host's copy was kept over a Dev copy that changed after the Host
 * imported it, one line each, for the summary and for the question asked before a cutover.
 */
export function keptFromHostLines(items?: readonly KeptFromHostConversation[]): string[] {
  return (items ?? []).map((item) => {
    const name = item.title?.trim() || item.path;
    // The session and folder let the owner resume Dev's newer session on the Host by hand:
    // its transcript is copied, but no Host thread points at it.
    const facts = [
      item.devUpdatedAt ? `changed in Dev ${item.devUpdatedAt}` : null,
      item.sessionId ? `session ${item.sessionId}` : null,
      item.cwd ? `folder ${item.cwd}` : null,
    ].filter((fact): fact is string => fact !== null);
    return facts.length > 0 ? `${name} (${facts.join(", ")})` : name;
  });
}

/** The kept-from-Host conversations a cutover still needs the owner to acknowledge. */
export function unacknowledgedKeptFromHost(
  migration?: DevEnvironmentStatus["migration"],
): KeptFromHostConversation[] {
  const acknowledged = new Set(migration?.keptFromHostAcknowledged ?? []);
  return (migration?.keptFromHostPending ?? []).filter((item) => !acknowledged.has(item.path));
}
