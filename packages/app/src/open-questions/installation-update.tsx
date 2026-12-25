import { Activity } from "lucide-react-native";
import { useCallback, useMemo } from "react";
import { useRouter } from "expo-router";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { requestSettingsJump } from "@/screens/settings/settings-jump";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import { useVortonTouch } from "@/vorton-touch";
import type { UpgradeStatus } from "@getpaseo/protocol/installation-upgrades";
import { taskCardStyles } from "@/agent-stream/task-card-styles";
import type { InstallationClient } from "@/execution-installation/client";
import {
  UpgradeAcknowledgeButton,
  UpgradeDecisionButtons,
  UpgradeReleaseNotes,
} from "@/execution-installation/installation-upgrade-card";
import {
  installationUpdateEntry,
  releaseVersionLabel,
  upgradeFailureDetail,
  upgradeStepRows,
  type InstallationUpdateEntry,
} from "@/execution-installation/installation-upgrades-model";
import { useInstallationOwnerClient } from "@/execution-installation/panel";
import { useInstallationUpgradeStatus } from "@/execution-installation/use-installation-upgrades";

export interface InstallationUpdateState {
  client: InstallationClient;
  status: UpgradeStatus;
  entry: InstallationUpdateEntry;
}

/**
 * The installation update to list with the open questions. Null while owner controls are
 * locked, since Settings explains that case.
 */
export function useInstallationUpdate(): InstallationUpdateState | null {
  const client = useInstallationOwnerClient();
  const status = useInstallationUpgradeStatus(client);
  const data = status.data;
  // Kept while nothing changed, so the Questions list is not rebuilt on every render.
  return useMemo(() => {
    const entry = installationUpdateEntry(data);
    return client && data && entry ? { client, status: data, entry } : null;
  }, [client, data]);
}

const ThemedSpinner = withUnistyles(LoadingSpinner);
const spinnerColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const PROGRESS_SPINNER_SIZE = 28;

/**
 * Whether the update waits for the owner: a decision to make or a finished update to dismiss.
 * An install in progress is shown without being counted.
 */
export function installationUpdateWaits(entry: InstallationUpdateEntry): boolean {
  return entry.kind !== "progress";
}

/** The update in one line, as its row in the Questions list says it. */
export function installationUpdateLine(entry: InstallationUpdateEntry): string {
  const { upgrade } = entry;
  const version = releaseVersionLabel(upgrade.release);
  if (entry.kind === "question") return `Install Vorteo ${version}?`;
  if (entry.kind === "progress") return progressText(entry, version);
  return noticeText(upgrade, version);
}

function noticeText(upgrade: InstallationUpdateEntry["upgrade"], version: string): string {
  if (upgrade.status === "succeeded") return `Vorteo updated to ${version} automatically`;
  if (upgrade.safeWait && upgrade.status === "failed")
    return `Update to ${version} timed out. Completed steps were kept.`;
  return `Automatic update to ${version} failed: ${upgradeFailureDetail(upgrade)}`;
}

/**
 * The update in full, in the Questions view: the question with its release notes and decisions,
 * a finished automatic update to dismiss, or the install in progress.
 */
export function InstallationUpdateItem({
  client,
  status,
  entry,
  onBeforeNavigate,
}: InstallationUpdateState & {
  onBeforeNavigate?: () => void;
}) {
  const { upgrade } = entry;
  const controlSize = useVortonTouch() ? "md" : "sm";
  const router = useRouter();
  const showStatus = useCallback(() => {
    onBeforeNavigate?.();
    if (
      !requestSettingsJump({
        pane: "system.overview",
        settingId: "maintenance.updates.status",
        focus: true,
      })
    ) {
      router.push("/settings/system?setting=maintenance.updates.status");
    }
  }, [router, onBeforeNavigate]);
  const statusButton = useMemo(
    () => (
      <Button size={controlSize} variant="outline" leftIcon={Activity} onPress={showStatus}>
        View status
      </Button>
    ),
    [controlSize, showStatus],
  );
  const version = releaseVersionLabel(upgrade.release);
  return (
    <View
      style={[styles.item, taskCardStyles.proseInset]}
      testID={`global-installation-update-${entry.kind}`}
    >
      {entry.kind === "question" ? (
        <>
          <Text style={styles.title}>{`Install Vorteo ${version}?`}</Text>
          <Text style={styles.meta}>{upgrade.release}</Text>
          <UpgradeReleaseNotes upgrade={upgrade} status={status} />
          <UpgradeDecisionButtons
            statusButton={statusButton}
            client={client}
            upgrade={upgrade}
            status={status}
          />
        </>
      ) : null}
      {entry.kind === "notice" ? (
        <>
          <Text style={styles.title}>{noticeText(upgrade, version)}</Text>
          <UpgradeAcknowledgeButton statusButton={statusButton} client={client} upgrade={upgrade} />
        </>
      ) : null}
      {entry.kind === "progress" ? (
        <>
          <View style={styles.progressRow}>
            <Text style={[styles.muted, styles.progressText]}>{progressText(entry, version)}</Text>
            <View
              style={styles.spinner}
              aria-hidden
              importantForAccessibility="no-hide-descendants"
              testID="global-installation-update-spinner"
            >
              <ThemedSpinner size={PROGRESS_SPINNER_SIZE} prominent uniProps={spinnerColor} />
            </View>
          </View>
          <UpgradeDecisionButtons
            statusButton={statusButton}
            client={client}
            upgrade={upgrade}
            status={status}
          />
        </>
      ) : null}
    </View>
  );
}

function progressText(entry: InstallationUpdateEntry, version: string): string {
  const { upgrade } = entry;
  const step = upgradeStepRows(upgrade).find((row) => row.status === "running");
  if (step) return `Installing Vorteo ${version}: ${step.detail || step.label}`;
  if (upgrade.status === "approved" && upgrade.restart === "after-work")
    return `Vorteo ${version} installs once current work finishes.`;
  return `Installing Vorteo ${version}`;
}

const styles = StyleSheet.create((theme) => ({
  item: {
    gap: theme.spacing[1.5],
    paddingVertical: theme.spacing[2],
    width: "100%",
    maxWidth: "100%",
    minWidth: 0,
  },
  progressRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  progressText: { flex: 1, minWidth: 0 },
  spinner: { flexShrink: 0, alignItems: "center", justifyContent: "center" },
  title: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  muted: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  meta: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.sm },
}));
