import type {
  DevEnvironmentStatus,
  DevMigrationInventory,
  DevMigrationResult,
  DevMigrationProgress,
} from "@getpaseo/protocol/dev-environment";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Platform, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { ScrollView } from "@/components/ui/scroll-view";
import { useInstallationOwnerClient } from "@/execution-installation/panel";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { confirmDialog } from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";
import {
  activeWizardAlert,
  buildMigrationReceiptNotices,
  canRetireWithoutDataMigration,
  canSkipDataMigration,
  formatMigrationBytes as formatBytes,
  initialStepFor,
  keptFromHostLines,
  retiredDevEnvironmentId,
  unacknowledgedKeptFromHost,
  shouldAutoInspectOnOpen,
  type WizardStep,
} from "./dev-migration-model";

/** What a request carries once the owner confirmed stopping the Dev container. */
interface StopConfirmation {
  confirmStopContainer?: true;
  acknowledgedRunningAgents?: string[];
  acknowledgedAgentsUnknown?: true;
}

const groups: Record<DevMigrationProgress["group"], string> = {
  projects: "project files",
  agents: "conversations",
  "agent-journals": "journals",
  "message-queues": "message queues",
  "agent-requests": "request records",
  "agent-switch-history": "profile histories",
  schedules: "schedules",
  uploads: "uploads",
  "message-queue-attachments": "attachments",
  managed: "managed transcripts",
  sessions: "local transcripts",
  backup: "backup files",
  receipt: "receipt",
};
const phases = {
  scan: "Checking",
  copy: "Processing",
  stage: "Staging",
  verify: "Verifying",
  finish: "Saving",
};

function MoveProgress({ progress }: { progress: DevMigrationProgress | null }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  const elapsed = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  const value = useMemo(
    () => (progress ? { min: 0, max: progress.total, now: progress.processed } : undefined),
    [progress],
  );
  const details: string[] = [];
  if (progress?.filesProcessed)
    details.push(progress.filesProcessed.toLocaleString() + " files checked");
  if (progress?.conversations)
    details.push(progress.conversations.toLocaleString() + " conversations identified");
  if (progress?.bytesCopied) details.push(formatBytes(progress.bytesCopied) + " copied");
  let label = "Preparing Dev operation";
  if (progress?.removalStep === "image") label = "Saving the Docker recovery image";
  else if (progress?.removalStep === "remove") label = "Removing the Dev container";
  else if (progress) label = phases[progress.phase] + " " + groups[progress.group];
  return (
    <View style={styles.progressPanel}>
      <View style={styles.statRow}>
        <Text style={styles.cardTitle} accessibilityLiveRegion="polite">
          {label}
        </Text>
        <Text style={styles.statValue}>{elapsed}</Text>
      </View>
      {progress && progress.total > 0 ? (
        <>
          <View
            style={styles.progressTrack}
            accessibilityRole="progressbar"
            accessibilityLabel={label}
            accessibilityValue={value}
            aria-valuemin={Platform.OS === "web" ? 0 : undefined}
            aria-valuemax={Platform.OS === "web" ? progress.total : undefined}
            aria-valuenow={Platform.OS === "web" ? progress.processed : undefined}
          >
            <View
              style={[
                styles.progressFill,
                { width: `${Math.min(100, (progress.processed / progress.total) * 100)}%` },
              ]}
            />
          </View>
          <Text style={styles.statValue}>
            {progress.processed.toLocaleString()} of {progress.total.toLocaleString()}{" "}
            {groups[progress.group]}
          </Text>
        </>
      ) : null}
      {details.length > 0 ? <Text style={styles.hint}>{details.join(" · ")}</Text> : null}
    </View>
  );
}
const SNAP_POINTS = ["90%"];
const HEADER = { title: "Migrate legacy Dev container" };

function unavailableDescription(reason?: DevMigrationInventory["unavailableReason"]): string {
  if (reason === "container-absent") {
    return "The registered legacy Dev container is already absent in Docker and no host bind mount is configured. If you retire without copying data, Dev conversations will not appear on the Host; any Docker volumes remain intact for manual recovery.";
  }
  if (reason === "no-bind-mount") {
    return "This legacy Dev container has no host-readable /home/paseo bind mount (its data lives in a Docker volume or container layer). If you retire without copying data, Dev conversations will not appear on the Host; you can recover /home/paseo/.paseo later from the Docker volume or the local vorteo-dev-recovery Docker image.";
  }
  return "Legacy Dev data could not be located on this Host. Verify Docker is running and the configured Dev data directory or disk is mounted and accessible, then rescan before continuing.";
}

/** What the owner is told about a running Dev container, by whether the Host can stop it. */
export function runningContainerNotice(
  inventory: Pick<DevMigrationInventory, "runningAgents" | "runningAgentsUnknown">,
  hostStopsContainer: boolean,
): string {
  let agents = "";
  if (inventory.runningAgents?.length)
    agents = ` (active agents: ${inventory.runningAgents.join(", ")})`;
  // "Nobody" is only said when Dev answered; a Dev that could not be asked is named as such.
  else if (inventory.runningAgentsUnknown)
    agents = " (Vorteo could not ask Dev which agents are running)";
  // COMPAT(devMigrationStopContainer): the second wording is for a Host that cannot stop Dev.
  return hostStopsContainer
    ? `Dev container is running${agents}. Vorteo asks before stopping it, then moves its data. Stopping interrupts any work still running in Dev.`
    : `Dev container is still running${agents}. Stop the Dev container in Docker so its data cannot change during migration, then click Rescan Dev data.`;
}

function InventorySummary({
  inventory,
  hostStopsContainer = false,
}: {
  inventory: DevMigrationInventory;
  hostStopsContainer?: boolean;
}) {
  if (inventory.python3Missing) {
    return (
      <View style={styles.card} testID="dev-migration-python3-missing">
        <Text style={styles.cardTitle}>Python 3 required on Host</Text>
        <Text style={styles.errorText}>
          {inventory.python3Detail ??
            "Install Python 3 (or Xcode Command Line Tools on macOS) on this Host, then click Rescan Dev data."}
        </Text>
      </View>
    );
  }
  if (inventory.sourceKind === "unavailable") {
    return (
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Dev data directory not found</Text>
        <Text style={styles.hint}>{unavailableDescription(inventory.unavailableReason)}</Text>
      </View>
    );
  }
  const rows: [string, string][] = [
    [
      "Conversations",
      `${inventory.conversations} total (${inventory.newConversations} new, ${inventory.alreadyOnHostConversations} already on Host)`,
    ],
    [
      "Journals & queues",
      `${inventory.journals} journals · ${inventory.messageQueues ?? 0} queues`,
    ],
    ["Uploads & attachments", `${inventory.uploads} files`],
    ["Projects & schedules", `${inventory.projects} projects · ${inventory.schedules} schedules`],
    ["Provider transcripts", String(inventory.providerFiles)],
    ["Total size", formatBytes(inventory.totalBytes)],
  ];
  if (inventory.symlinksSkipped > 0) {
    rows.push(["Symlinks skipped (safety)", String(inventory.symlinksSkipped)]);
  }
  if ((inventory.unreadableEntries ?? 0) > 0) {
    rows.push(["Unreadable entries (must resolve)", String(inventory.unreadableEntries)]);
  }
  return (
    <View style={styles.card} testID="dev-migration-inventory">
      <Text style={styles.cardTitle}>Legacy Dev data inventory</Text>
      {rows.map(([label, value]) => (
        <View key={label} style={styles.statRow}>
          <Text style={styles.statLabel}>{label}</Text>
          <Text style={styles.statValue}>{value}</Text>
        </View>
      ))}
      {inventory.devContainerRunning ? (
        <Text
          style={hostStopsContainer ? styles.hint : styles.errorText}
          testID="dev-migration-container-running"
        >
          {runningContainerNotice(inventory, hostStopsContainer)}
        </Text>
      ) : null}
      {(inventory.unreadablePaths?.length ?? 0) > 0 ? (
        <Text style={styles.errorText}>
          {`Unreadable: ${inventory.unreadablePaths!.join(", ")}`}
        </Text>
      ) : null}
      {inventory.homeTranscriptsUnavailable ? (
        <Text style={styles.hint}>
          Only /home/paseo/.paseo is bind-mounted on this Host; default-home ~/.claude, ~/.codex,
          and ~/.pi transcripts outside .paseo are unavailable from this mount (managed-account
          transcripts inside .paseo are still included).
        </Text>
      ) : null}
    </View>
  );
}

function receiptTitle(blocked: boolean, result: DevMigrationResult) {
  if (result.registryImportError || result.registryImportSkippedCount)
    return "Host import needs attention";
  if (blocked) return "Import blocked. Conversations have not been applied.";
  return result.registryImportPending
    ? "Data staged for the next Host restart"
    : "Data copied to Host";
}
function recoveryEnabled(status?: DevEnvironmentStatus | null) {
  return status?.capabilities?.recoverLegacyHistory === true;
}
function MigrationReceipt({
  result,
  backupDir,
  busy,
  canExcludeAll,
  onLeaveOutConflicts,
  onClearExclusions,
}: {
  result: DevMigrationResult;
  backupDir?: string;
  busy?: boolean;
  canExcludeAll?: boolean;
  onLeaveOutConflicts?: () => void;
  onClearExclusions?: () => void;
}) {
  const notices = buildMigrationReceiptNotices(result);
  const keptFromHost = keptFromHostLines(result.keptFromHostConversations);
  const hasBlockers = moveBlocked(result);
  const hasExclusions = (result.excludedCount ?? 0) > 0;
  return (
    <View style={styles.card} testID="dev-migration-receipt">
      <Text style={styles.cardTitle}>{receiptTitle(hasBlockers, result)}</Text>
      <Text style={styles.hint}>
        {`${result.conversationsMigrated} new conversations processed (${result.conversationsSkipped} existing Host copies kept), ${result.journalsMigrated} journals, ${result.uploadsMigrated} uploads, ${result.providerFilesMigrated} provider transcript files (${formatBytes(result.bytesCopied)}).`}
      </Text>
      {!hasBlockers ? (
        <Text style={styles.hint}>
          Migrated conversations arrive closed and marked as migrated from the legacy Dev container.
          You can continue them on this Host under your Host account in the provider&apos;s
          strictest approval mode (and change the mode afterwards). Queued messages and running work
          are not carried over, and conversations on Dev-only accounts arrive without history (their
          transcripts stay in the backup).
        </Text>
      ) : null}
      {!hasBlockers && result.recoveredHistoryCount ? (
        <Text style={styles.hint}>
          {result.recoveredHistoryCount} conversations recovered as archived history.
        </Text>
      ) : null}
      {notices
        .filter(
          (notice) =>
            !hasBlockers || (notice.id !== "schedules-paused" && notice.id !== "history-dropped"),
        )
        .map((notice) => (
          <Text key={notice.id} style={notice.tone === "error" ? styles.errorText : styles.hint}>
            {notice.text}
          </Text>
        ))}
      {keptFromHost.length > 0 ? (
        <Text style={styles.hint} testID="dev-migration-kept-from-host">
          {`Changed in Dev after the Host imported them, so the Host's copy was kept and Dev's newer copy and newer journal entries are only in the backup: ${keptFromHost.join("; ")}. Dev's newer session transcript is on the Host with no thread pointing at it. Vorteo asks before removal.`}
        </Text>
      ) : null}
      {(hasBlockers && canExcludeAll && onLeaveOutConflicts) ||
      (hasExclusions && onClearExclusions) ? (
        <View style={styles.actions}>
          {hasBlockers && canExcludeAll && onLeaveOutConflicts ? (
            <Button
              variant="outline"
              size="sm"
              onPress={onLeaveOutConflicts}
              disabled={busy}
              testID="dev-migration-leave-out-conflicts"
            >
              {busy ? "Updating…" : "Leave out all current conflicts & continue"}
            </Button>
          ) : null}
          {hasExclusions && onClearExclusions ? (
            <Button
              variant="ghost"
              size="sm"
              onPress={onClearExclusions}
              disabled={busy}
              testID="dev-migration-clear-exclusions"
            >
              Clear exclusions &amp; re-run
            </Button>
          ) : null}
        </View>
      ) : null}
      {backupDir ? (
        <Text style={styles.monoText} selectable>
          {`Pre-migration backup: ${backupDir}`}
        </Text>
      ) : null}
    </View>
  );
}

function StepBar({ step }: { step: WizardStep }) {
  const steps: { id: WizardStep; label: string }[] = [
    { id: "inspect", label: "1. Inspect" },
    { id: "migrate", label: "2. Move to Host" },
    { id: "dispose", label: "3. Remove" },
    { id: "done", label: "4. Done" },
  ];
  return (
    <View style={styles.stepBar}>
      {steps.map((item) => (
        <Text
          key={item.id}
          style={[styles.stepPill, item.id === step ? styles.stepPillActive : undefined]}
        >
          {item.label}
        </Text>
      ))}
    </View>
  );
}

function InspectStep({
  inventory,
  hostStopsContainer,
  busy,
  onInspect,
  onNextMigrate,
  onNextDispose,
  onRetireWithoutData,
}: {
  inventory?: DevMigrationInventory;
  hostStopsContainer: boolean;
  busy: boolean;
  onInspect: () => void;
  onNextMigrate: () => void;
  onNextDispose: () => void;
  onRetireWithoutData: () => void;
}) {
  const canSkip = canSkipDataMigration(inventory);
  const isUnavailable = inventory?.sourceKind === "unavailable";
  const canRetireWithoutData = canRetireWithoutDataMigration(inventory);
  return (
    <View style={styles.section}>
      <Text style={styles.lead}>
        Vorteo now stores all primary conversations permanently on Home and connects additional
        machines or containers as Nodes.
      </Text>
      <Text style={styles.hint}>
        Step 1 scans your legacy Dev container without modifying anything. Nothing is deleted until
        you confirm in Step 3.
      </Text>
      {inventory ? (
        <InventorySummary inventory={inventory} hostStopsContainer={hostStopsContainer} />
      ) : null}
      <View style={styles.actions}>
        <Button variant="secondary" size="sm" onPress={onInspect} disabled={busy}>
          {busy ? "Scanning…" : "Rescan Dev data"}
        </Button>
        {canRetireWithoutData ? (
          <Button
            variant="outline"
            size="sm"
            onPress={onRetireWithoutData}
            disabled={busy}
            testID="dev-migration-retire-without-data"
          >
            Retire without copying data
          </Button>
        ) : null}
        {!isUnavailable && canSkip ? (
          <Button variant="default" size="sm" onPress={onNextDispose} disabled={busy}>
            Continue to removal
          </Button>
        ) : null}
        {!isUnavailable && !canSkip ? (
          <Button
            variant="default"
            size="sm"
            onPress={onNextMigrate}
            disabled={
              busy ||
              !inventory ||
              Boolean(inventory.python3Missing) ||
              (Boolean(inventory.devContainerRunning) && !hostStopsContainer)
            }
            testID="dev-migration-next-migrate"
          >
            Continue to move data
          </Button>
        ) : null}
      </View>
    </View>
  );
}

function MigrateStep({
  recoverLegacy,
  inventory,
  hostStopsContainer,
  busy,
  onMigrate,
  onSkip,
}: {
  inventory?: DevMigrationInventory;
  hostStopsContainer: boolean;
  busy: boolean;
  recoverLegacy: boolean;
  onMigrate: () => void;
  onSkip: () => void;
}) {
  return (
    <View style={styles.section}>
      <Text style={styles.lead}>Move conversations and data to your Host</Text>
      {recoverLegacy ? (
        <Text style={styles.hint}>
          Threads with unavailable folders or legacy primary and secondary Codex profiles will
          arrive archived. Legacy Codex transcripts go into the local Codex archive. Projects,
          workspaces and schedules with unsafe paths stay in the backup.
        </Text>
      ) : null}
      <Text style={styles.hint}>
        {hostStopsContainer
          ? "Vorteo stops the Dev container first, after you confirm, so its data cannot change mid-copy. "
          : "Requires the Dev container to be stopped in Docker. "}
        Vorteo creates a timestamped pre-migration backup, stages closed conversation history,
        registries, and paused schedules for the next Host restart, never overwrites existing Host
        files, and remaps container workspace paths. Migrated conversations arrive closed and
        marked, can be continued on this Host under your Host account in the strictest approval
        mode, do not carry over queued messages or running work, and arrive without history for
        Dev-only accounts (their transcripts stay in the backup).
      </Text>
      {inventory ? (
        <InventorySummary inventory={inventory} hostStopsContainer={hostStopsContainer} />
      ) : null}
      <View style={styles.actions}>
        <Button
          variant="default"
          size="sm"
          onPress={onMigrate}
          disabled={
            busy ||
            Boolean(inventory?.python3Missing) ||
            (Boolean(inventory?.devContainerRunning) && !hostStopsContainer)
          }
          testID="dev-migration-run-move"
        >
          {busy ? "Moving data to Host…" : "Move data to Host"}
        </Button>
        {canSkipDataMigration(inventory) ? (
          <Button variant="ghost" size="sm" onPress={onSkip} disabled={busy}>
            Skip (no data to move)
          </Button>
        ) : null}
      </View>
    </View>
  );
}

function hasUnresolvedMigrationIssues(result?: DevMigrationResult): boolean {
  if (!result) return false;
  return (
    moveBlocked(result) ||
    !!result.registryImportPending ||
    !!result.registryImportError ||
    (result.registryImportSkippedCount ?? 0) > 0
  );
}

function getDeleteButtonLabel(busy: boolean, isRemoving: boolean): string {
  if (busy) return "Removing…";
  if (isRemoving) return "Retry removal";
  return "Delete Dev container";
}

function moveBlocked(result: DevMigrationResult): boolean {
  return (result.conflictsCount ?? 0) > 0 || (result.unreadableEntries ?? 0) > 0;
}

function BlockedMove({
  result,
  busy,
  onRerunMigrate,
  children,
}: {
  result: DevMigrationResult;
  busy: boolean;
  onRerunMigrate: () => void;
  children: React.ReactNode;
}) {
  const [showDetails, setShowDetails] = useState(false);
  const toggleDetails = useCallback(() => setShowDetails((value) => !value), []);
  const conflicts = result.conflictsCount ?? 0;
  const unreadable = result.unreadableEntries ?? 0;
  const excluded = result.excludedCount ?? 0;
  return (
    <View style={styles.section}>
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Previous move blocked</Text>
        <Text style={styles.hint}>
          That attempt did not apply conversations to the Host or remove data from Dev.
        </Text>
        <Text style={styles.hint}>
          {[
            conflicts ? `${conflicts} conflicting ${conflicts === 1 ? "item" : "items"}` : null,
            unreadable ? `${unreadable} unreadable ${unreadable === 1 ? "item" : "items"}` : null,
            excluded ? `${excluded} already excluded` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
        <Text style={styles.hint}>
          Return to step 2 and choose Move data to Host to retry. Existing Host files are preserved.
          {excluded ? " Open details to clear previous exclusions." : ""}
        </Text>
        <View style={styles.actions}>
          <Button
            variant="default"
            size="sm"
            disabled={busy}
            onPress={onRerunMigrate}
            testID="dev-migration-retry"
          >
            Re-run data migration
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onPress={toggleDetails}
            testID="dev-migration-show-details"
          >
            {showDetails ? "Hide details" : "Show details"}
          </Button>
        </View>
      </View>
      {showDetails ? children : null}
    </View>
  );
}

function DisposeStep({
  migrationResult,
  backupDir,
  busy,
  isRemoving,
  withoutDataMigration,
  canExcludeAll,
  onDelete,
  onRetryRemove,
  onRefresh,
  onRerunMigrate,
  onLeaveOutConflicts,
  onClearExclusions,
  interruptedConversion,
}: {
  migrationResult?: DevMigrationResult;
  backupDir?: string;
  interruptedConversion?: DevEnvironmentStatus["interruptedConversion"];
  busy: boolean;
  isRemoving: boolean;
  withoutDataMigration: boolean;
  canExcludeAll: boolean;
  onDelete: () => void;
  onRetryRemove: () => void;
  onRefresh: () => void;
  onRerunMigrate: () => void;
  onLeaveOutConflicts: () => void;
  onClearExclusions: () => void;
}) {
  const receipt = migrationResult ? (
    <MigrationReceipt
      result={migrationResult}
      backupDir={backupDir}
      busy={busy}
      canExcludeAll={canExcludeAll}
      onLeaveOutConflicts={onLeaveOutConflicts}
      onClearExclusions={onClearExclusions}
    />
  ) : null;
  if (
    migrationResult &&
    moveBlocked(migrationResult) &&
    !isRemoving &&
    !withoutDataMigration &&
    !interruptedConversion
  ) {
    return (
      <BlockedMove result={migrationResult} busy={busy} onRerunMigrate={onRerunMigrate}>
        {receipt}
      </BlockedMove>
    );
  }
  if (migrationResult?.registryImportPending && !migrationResult.registryImportError) {
    return (
      <View style={styles.section}>
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Waiting for the Host to load your data</Text>
          <Text style={styles.hint}>
            Restart the Host through Installation controls. After it reconnects, check the import
            here. Your data is already staged. You do not need to move it again.
          </Text>
          <Button
            variant="default"
            size="sm"
            onPress={onRefresh}
            disabled={busy}
            testID="dev-migration-check-import"
          >
            Check import
          </Button>
        </View>
        {receipt}
      </View>
    );
  }
  const hasUnresolvedIssues = hasUnresolvedMigrationIssues(migrationResult);
  const deleteButtonLabel = getDeleteButtonLabel(busy, isRemoving);
  return (
    <View style={styles.section}>
      {receipt}
      {interruptedConversion ? (
        <View style={styles.card} testID="dev-migration-interrupted-conversion">
          <Text style={styles.cardTitle}>An earlier conversion did not finish</Text>
          <Text style={styles.hint}>
            {interruptedConversion.restoreProblem
              ? `It changed the Dev container's supervisor configuration, and Vorteo could not put the original back (${interruptedConversion.restoreProblem}). The recovery image will include that configuration.`
              : "It left the legacy Dev service switched off inside the container. Check the backup before removing this container."}
          </Text>
        </View>
      ) : null}
      {withoutDataMigration ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Retiring without copying Dev data</Text>
          <Text style={styles.hint}>
            Dev conversations will not appear on the Host. Docker volumes are not deleted by
            removal, and Vorteo saves the container writable layer in a local
            vorteo-dev-recovery:&lt;id&gt; Docker image so you can copy /home/paseo/.paseo out of
            that image or volume later.
          </Text>
        </View>
      ) : null}

      <View style={styles.card}>
        <Text style={styles.cardTitle}>Remove the legacy Dev container</Text>
        <Text style={styles.hint}>
          Stops the container, saves a local Docker recovery image, removes the container, and
          eliminates Docker as a Host dependency.
        </Text>
        <View style={styles.actions}>
          <Button
            variant="destructive"
            size="sm"
            onPress={isRemoving ? onRetryRemove : onDelete}
            disabled={busy || hasUnresolvedIssues}
            testID="dev-migration-delete-container"
          >
            {deleteButtonLabel}
          </Button>
          {!withoutDataMigration && !isRemoving ? (
            <Button variant="ghost" size="sm" onPress={onRerunMigrate} disabled={busy}>
              Re-run data migration
            </Button>
          ) : null}
        </View>
      </View>
    </View>
  );
}

/** After a quit request: the Host's note when Docker had not settled, else that it quit. */
function dockerQuitNotice(status: DevEnvironmentStatus | null): string {
  return status?.state === "removed" && status.detail ? status.detail : "Docker Desktop has quit.";
}

function DoneStep({
  status,
  busy,
  dockerQuit,
  onQuitDocker,
  onClose,
}: {
  status: DevEnvironmentStatus | null;
  busy: boolean;
  dockerQuit: boolean;
  onQuitDocker: () => void;
  onClose: () => void;
}) {
  const migrationResult = status?.migration?.result;
  const converted = status?.state === "converted";
  return (
    <View style={styles.section} testID="dev-migration-done">
      <Text style={styles.lead}>
        {converted ? "Legacy Dev container converted to Node" : "Legacy Dev container retired"}
      </Text>
      <Text style={styles.hint}>
        All primary conversations now live on Home, and Host updates run without waiting on Docker.
      </Text>
      {migrationResult ? (
        <MigrationReceipt result={migrationResult} backupDir={status?.migration?.backupDir} />
      ) : null}
      {converted && status.migration?.nodeBootstrapCommand ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>
            {status.migration.nodeInstalledInContainer
              ? "Node daemon initialized inside the container"
              : "Finish installing the Node daemon inside the container"}
          </Text>
          <Text style={styles.hint}>
            {status.migration.nodeInstalledInContainer
              ? "Connect the container in Nodes -> Add node to attach it to new threads."
              : "Run this command inside your Linux container, then connect it from Nodes -> Add node:"}
          </Text>
          <Text style={styles.monoText} selectable>
            {status.migration.nodeBootstrapCommand}
          </Text>
        </View>
      ) : null}
      {status?.recoveryImageId ? (
        <Text style={styles.monoText} selectable>
          {`Docker recovery image: ${status.recoveryImageId}`}
        </Text>
      ) : null}
      {dockerQuit ? <Text style={styles.hint}>{dockerQuitNotice(status)}</Text> : null}
      <View style={styles.actions}>
        {/* COMPAT(devMigrationQuitDocker): only a Host that advertises it can quit Docker. */}
        {status?.capabilities?.quitDocker === true && !dockerQuit ? (
          <Button
            variant="secondary"
            size="sm"
            onPress={onQuitDocker}
            disabled={busy}
            testID="dev-migration-quit-docker"
          >
            Quit Docker
          </Button>
        ) : null}
        <Button variant="default" size="sm" onPress={onClose} testID="dev-migration-close">
          Done
        </Button>
      </View>
    </View>
  );
}

function WizardStepBody({
  step,
  status,
  busy,
  withoutDataMigration,
  onInspect,
  onNextMigrate,
  onNextDispose,
  onRetireWithoutData,
  onMigrate,
  onDelete,
  onRetryRemove,
  onRefresh,
  onLeaveOutConflicts,
  onClearExclusions,
  dockerQuit,
  onQuitDocker,
  onClose,
}: {
  step: WizardStep;
  status: DevEnvironmentStatus | null;
  busy: boolean;
  withoutDataMigration: boolean;
  onInspect: () => void;
  onNextMigrate: () => void;
  onNextDispose: () => void;
  onRetireWithoutData: () => void;
  onMigrate: () => void;
  onDelete: () => void;
  onRetryRemove: () => void;
  onRefresh: () => void;
  onLeaveOutConflicts: () => void;
  onClearExclusions: () => void;
  dockerQuit: boolean;
  onQuitDocker: () => void;
  onClose: () => void;
}) {
  if (step === "inspect") {
    return (
      <InspectStep
        inventory={status?.migration?.inventory}
        hostStopsContainer={status?.capabilities?.stopContainer === true}
        busy={busy}
        onInspect={onInspect}
        onNextMigrate={onNextMigrate}
        onNextDispose={onNextDispose}
        onRetireWithoutData={onRetireWithoutData}
      />
    );
  }
  if (step === "migrate") {
    return (
      <MigrateStep
        recoverLegacy={recoveryEnabled(status)}
        inventory={status?.migration?.inventory}
        hostStopsContainer={status?.capabilities?.stopContainer === true}
        busy={busy}
        onMigrate={onMigrate}
        onSkip={onNextDispose}
      />
    );
  }
  if (step === "dispose") {
    return (
      <DisposeStep
        migrationResult={status?.migration?.result}
        backupDir={status?.migration?.backupDir}
        interruptedConversion={status?.interruptedConversion}
        busy={busy}
        isRemoving={status?.state === "removing"}
        withoutDataMigration={withoutDataMigration}
        // COMPAT(devMigrationExcludeAllConflicts): older Hosts reject the option.
        canExcludeAll={status?.capabilities?.excludeAllConflicts === true}
        onDelete={onDelete}
        onRetryRemove={onRetryRemove}
        onRefresh={onRefresh}
        onRerunMigrate={onNextMigrate}
        onLeaveOutConflicts={onLeaveOutConflicts}
        onClearExclusions={onClearExclusions}
      />
    );
  }
  return (
    <DoneStep
      status={status}
      busy={busy}
      dockerQuit={dockerQuit}
      onQuitDocker={onQuitDocker}
      onClose={onClose}
    />
  );
}

export function DevMigrationWizard({
  visible,
  onClose,
  onCompleted,
}: {
  visible: boolean;
  onClose: () => void;
  onCompleted?: (status: DevEnvironmentStatus) => void;
}) {
  const client = useInstallationOwnerClient();
  const [status, setStatus] = useState<DevEnvironmentStatus | null>(null);
  const [step, setStep] = useState<WizardStep>("inspect");
  const [withoutDataMigration, setWithoutDataMigration] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<DevMigrationProgress | null>(null);
  const [error, setError] = useState<string | null>(null);

  const syncRetiredHostProfile = useCallback((next: DevEnvironmentStatus | null) => {
    const retiredId = retiredDevEnvironmentId(next);
    if (!retiredId) return;
    void getHostRuntimeStore()
      .retireExecutionEnvironment(retiredId)
      .catch(() => undefined);
  }, []);

  const runAction = useCallback(
    async (fn: () => Promise<void>) => {
      setBusy(true);
      setError(null);
      try {
        await fn();
      } catch (cause) {
        setError(toErrorMessage(cause));
        // A request can fail after the Host changed the environment's revision. Read it again,
        // so the next button is not refused as stale and the owner is never stuck on a step.
        const current = await client?.devEnvironment().catch(() => null);
        if (current) {
          setStatus(current);
          syncRetiredHostProfile(current);
          if (current.state === "removed") setStep("done");
        }
      } finally {
        setBusy(false);
      }
    },
    [client, syncRetiredHostProfile],
  );

  const loadAndInspect = useCallback(async () => {
    if (!client) return;
    await runAction(async () => {
      const current = await client.devEnvironment();
      setStatus(current);
      syncRetiredHostProfile(current);
      if (!current) return;
      if (
        current.state === "removing" &&
        canRetireWithoutDataMigration(current.migration?.inventory)
      ) {
        setWithoutDataMigration(true);
      }
      const nextStep = initialStepFor(current);
      if (shouldAutoInspectOnOpen(current, nextStep)) {
        const inspected = await client.changeDevEnvironment(
          {
            action: "inspect-migration",
            revision: current.revision,
          },
          setProgress,
        );
        setStatus(inspected);
      }
      setStep(nextStep);
    });
  }, [client, runAction, syncRetiredHostProfile]);

  useEffect(() => {
    if (visible) void loadAndInspect();
  }, [visible, loadAndInspect]);

  const handleInspect = useCallback(() => {
    if (!client || !status || busy) return;
    void runAction(async () => {
      setStatus(
        await client.changeDevEnvironment(
          {
            action: "inspect-migration",
            revision: status.revision,
          },
          setProgress,
        ),
      );
    });
  }, [client, status, busy, runAction]);

  /**
   * Prepares a request that may stop the Dev container. The Host stops it, never the owner in
   * Docker, and only after the owner was told: the container is scanned again right before
   * asking, the dialog names the agents that are running now, and the request carries those
   * names so the Host refuses if other work started in the meantime.
   * Returns null when the owner declines.
   */
  const prepareStop = useCallback(
    async (
      current: DevEnvironmentStatus,
      dialog: { title: string; lead: string; confirmLabel: string },
    ): Promise<{ status: DevEnvironmentStatus; stop: StopConfirmation } | null> => {
      // COMPAT(devMigrationStopContainer): an older Host cannot stop the container; it keeps
      // its refusal, which tells the owner to stop Dev in Docker.
      if (!client || current.capabilities?.stopContainer !== true)
        return { status: current, stop: {} };
      let fresh = current;
      try {
        fresh = await client.changeDevEnvironment(
          {
            action: "inspect-migration",
            revision: current.revision,
          },
          setProgress,
        );
        setStatus(fresh);
      } catch {
        // A removal in progress cannot always be rescanned; the last scan is used instead.
        fresh = (await client.devEnvironment().catch(() => null)) ?? current;
      }
      const inventory = fresh.migration?.inventory;
      if (!inventory?.devContainerRunning) return { status: fresh, stop: {} };
      const confirmed = await confirmDialog({
        title: dialog.title,
        message: `${dialog.lead} ${runningContainerNotice(inventory, true)} Vorteo stops the container in Docker, waiting up to 90 seconds for it to shut down.`,
        confirmLabel: dialog.confirmLabel,
        destructive: true,
      });
      if (!confirmed) return null;
      return {
        status: fresh,
        stop: {
          confirmStopContainer: true,
          acknowledgedRunningAgents: inventory.runningAgentIds ?? [],
          ...(inventory.runningAgentsUnknown ? { acknowledgedAgentsUnknown: true as const } : {}),
        },
      };
    },
    [client],
  );

  /**
   * Before a cutover: when the last move kept the Host's copy of conversations that changed in
   * Dev afterwards, the owner is shown which ones and where Dev's copies are, and must agree.
   * Returns the field the request carries, or null when the owner declines.
   */
  const acknowledgeKeptFromHost = useCallback(
    async (
      current: DevEnvironmentStatus,
    ): Promise<{ acknowledgeKeptFromHost?: string[] } | null> => {
      // The whole set the Host still holds, not only what the last move found; one the owner
      // already agreed to is recorded on the Host, so a retry is not asked again.
      const pending = unacknowledgedKeptFromHost(current.migration);
      const lines = keptFromHostLines(pending);
      if (lines.length === 0) return {};
      const backup = current.migration?.backupDir ?? "the migration backup";
      const confirmed = await confirmDialog({
        title: "Keep the Host's copies?",
        message: `These conversations changed in Dev after the Host imported them. The Host keeps its own copy; Dev's newer copy, and its newer journal entries, stay only in ${backup}. Dev's newer session transcript is on the Host, but no thread points at it; resume it by hand with the session and folder shown:\n\n${lines.join("\n")}\n\nContinue deleting the Dev container?`,
        confirmLabel: "Keep Host copies and continue",
        destructive: true,
      });
      // The acknowledgement names what was shown; the Host refuses it if the set has changed.
      return confirmed ? { acknowledgeKeptFromHost: pending.map((item) => item.path) } : null;
    },
    [],
  );

  const moveData = useCallback(
    async (options: { excludeAllConflicts?: true; resetExclusions?: true }) => {
      if (!client || !status) return;
      const prepared = await prepareStop(status, {
        title: "Stop the Dev container?",
        lead: "Moving data needs the Dev container stopped so nothing changes mid-copy.",
        confirmLabel: "Stop Dev and move data",
      });
      if (!prepared) return;
      const next = await client.changeDevEnvironment(
        {
          action: "migrate-data",
          ...(prepared.status.capabilities?.recoverLegacyHistory
            ? { recoverLegacyHistory: true as const }
            : {}),
          revision: prepared.status.revision,
          ...options,
          ...prepared.stop,
        },
        setProgress,
      );
      setStatus(next);
      setStep("dispose");
    },
    [client, status, prepareStop],
  );

  const handleMigrateData = useCallback(() => {
    if (busy) return;
    void runAction(async () => {
      await moveData({});
    });
  }, [busy, moveData, runAction]);

  const handleLeaveOutConflicts = useCallback(() => {
    if (busy) return;
    void runAction(async () => {
      await moveData({ excludeAllConflicts: true });
    });
  }, [busy, moveData, runAction]);

  const handleClearExclusions = useCallback(() => {
    if (busy) return;
    void runAction(async () => {
      await moveData({ resetExclusions: true });
    });
  }, [busy, moveData, runAction]);

  const [dockerQuit, setDockerQuit] = useState(false);
  const handleQuitDocker = useCallback(() => {
    if (!client || !status || busy) return;
    void runAction(async () => {
      const confirmed = await confirmDialog({
        title: "Quit Docker?",
        message:
          "The Dev container is removed and Vorteo no longer needs Docker. Vorteo quits Docker Desktop on this machine only if no other containers are running. Quitting cuts off any image build still in progress.",
        confirmLabel: "Quit Docker",
      });
      if (!confirmed) return;
      setStatus(
        await client.changeDevEnvironment(
          {
            action: "quit-docker",
            revision: status.revision,
            confirmQuitDocker: true,
          },
          setProgress,
        ),
      );
      setDockerQuit(true);
    });
  }, [client, status, busy, runAction]);

  const applyRemovalStatus = useCallback(
    (next: DevEnvironmentStatus) => {
      setStatus(next);
      syncRetiredHostProfile(next);
      if (next.state === "removed") {
        setStep("done");
        onCompleted?.(next);
      } else if (next.detail) {
        setError(next.detail);
      }
    },
    [onCompleted, syncRetiredHostProfile],
  );

  const handleDeleteContainer = useCallback(() => {
    if (!client || !status || busy) return;
    void runAction(async () => {
      const confirmed = await confirmDialog({
        title: withoutDataMigration
          ? "Delete Dev container without copying data?"
          : "Delete legacy Dev container?",
        message: withoutDataMigration
          ? "Dev conversations will NOT appear on the Host. Vorteo saves the container's writable layer in a local vorteo-dev-recovery Docker image, leaves any Docker volumes intact for manual recovery, and removes the container. If the container is running, Vorteo asks again before stopping it."
          : "Vorteo saves the container's writable layer in a local Docker recovery image, removes the container, and runs Host-only from this point forward. If the container is running, Vorteo asks again before stopping it.",
        confirmLabel: "Delete Dev container",
        destructive: true,
      });
      if (!confirmed) return;
      const prepared = await prepareStop(status, {
        title: "Stop the Dev container?",
        lead: "Deleting the Dev container stops it first.",
        confirmLabel: "Stop and delete Dev",
      });
      if (!prepared) return;
      // Removal verifies the source, backup and applied receipt again on the Host.
      // A new transfer here would replace the receipt we just verified.
      const current = prepared.status;
      if (hasUnresolvedMigrationIssues(current.migration?.result)) return;
      const kept = await acknowledgeKeptFromHost(current);
      if (!kept) return;
      applyRemovalStatus(
        await client.changeDevEnvironment(
          {
            action: "remove",
            revision: current.revision,
            confirmRemoval: true,
            ...kept,
            ...(withoutDataMigration ? { confirmWithoutDataMigration: true } : {}),
            ...prepared.stop,
          },
          setProgress,
        ),
      );
    });
  }, [
    applyRemovalStatus,
    client,
    status,
    busy,
    withoutDataMigration,
    prepareStop,
    acknowledgeKeptFromHost,
    runAction,
  ]);

  const handleRetryRemoval = useCallback(() => {
    if (!client || !status || busy) return;
    void runAction(async () => {
      const prepared = await prepareStop(status, {
        title: "Stop the Dev container?",
        lead: "Removal stops the Dev container first.",
        confirmLabel: "Stop and remove Dev",
      });
      if (!prepared) return;
      // Already agreed to on the first attempt: the Host recorded it, so nothing is asked.
      // Anything the Host has listed since is shown here.
      const kept = await acknowledgeKeptFromHost(prepared.status);
      if (!kept) return;
      applyRemovalStatus(
        await client.changeDevEnvironment(
          {
            action: "retry",
            revision: prepared.status.revision,
            ...kept,
            ...(withoutDataMigration ? { confirmWithoutDataMigration: true } : {}),
            ...prepared.stop,
          },
          setProgress,
        ),
      );
    });
  }, [
    applyRemovalStatus,
    client,
    status,
    busy,
    withoutDataMigration,
    prepareStop,
    acknowledgeKeptFromHost,
    runAction,
  ]);

  const goToMigrate = useCallback(() => {
    setWithoutDataMigration(false);
    setStep("migrate");
  }, []);
  const goToDispose = useCallback(() => {
    setWithoutDataMigration(false);
    setStep("dispose");
  }, []);
  const goToRetireWithoutData = useCallback(() => {
    setWithoutDataMigration(true);
    setStep("dispose");
  }, []);

  const alertMessage = activeWizardAlert(error, status);
  const progressFooter = useMemo(
    () => (busy ? <MoveProgress progress={progress} /> : undefined),
    [busy, progress],
  );

  return (
    <AdaptiveModalSheet
      compactFullScreen
      visible={visible}
      onClose={onClose}
      header={HEADER}
      snapPoints={SNAP_POINTS}
      testID="dev-migration-wizard"
      footer={progressFooter}
    >
      <ScrollView contentContainerStyle={styles.content}>
        <StepBar step={step} />
        {!client ? (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Unlock installation settings first</Text>
            <Text style={styles.hint}>
              Owner sign-in in Installation controls is required to inspect and migrate your legacy
              Dev container.
            </Text>
          </View>
        ) : null}
        {alertMessage ? (
          <Text style={styles.errorText} accessibilityRole="alert">
            {alertMessage}
          </Text>
        ) : null}
        {client ? (
          <WizardStepBody
            step={step}
            status={status}
            busy={busy}
            withoutDataMigration={withoutDataMigration}
            onInspect={handleInspect}
            onNextMigrate={goToMigrate}
            onNextDispose={goToDispose}
            onRetireWithoutData={goToRetireWithoutData}
            onMigrate={handleMigrateData}
            onDelete={handleDeleteContainer}
            onRetryRemove={handleRetryRemoval}
            onRefresh={loadAndInspect}
            onLeaveOutConflicts={handleLeaveOutConflicts}
            onClearExclusions={handleClearExclusions}
            dockerQuit={dockerQuit}
            onQuitDocker={handleQuitDocker}
            onClose={onClose}
          />
        ) : null}
      </ScrollView>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  progressPanel: {
    padding: theme.spacing[3],
    gap: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
  },
  progressTrack: {
    height: 6,
    borderRadius: 3,
    backgroundColor: theme.colors.surface3,
    overflow: "hidden",
  },
  progressFill: { height: 6, borderRadius: 3, backgroundColor: theme.colors.foreground },
  content: {
    padding: theme.spacing[4],
    gap: theme.spacing[4],
  },
  stepBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  stepPill: {
    fontSize: theme.fontSize.code,
    color: theme.colors.foregroundMuted,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 4,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  stepPillActive: {
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.semibold,
    backgroundColor: theme.colors.surface3,
  },
  section: {
    gap: theme.spacing[3],
  },
  lead: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
  },
  hint: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  card: {
    padding: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    backgroundColor: theme.colors.surface1,
    gap: theme.spacing[2],
  },
  cardTitle: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
  },
  statRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  statLabel: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  statValue: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.medium,
  },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    marginTop: theme.spacing[1],
  },
  monoText: {
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface0,
    padding: theme.spacing[2],
    borderRadius: theme.borderRadius.sm,
  },
  errorText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.destructive,
  },
}));
