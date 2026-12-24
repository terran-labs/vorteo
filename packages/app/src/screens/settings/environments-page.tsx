import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SettingsCard } from "@/components/settings";
import { SettingsAdvancedGroup } from "@/components/settings/advanced-group";
import { SettingsDialogRow } from "@/components/settings/list-summary";
import { SettingsRevealContext } from "@/components/settings/reveal-context";
import { readExecutionInstallation } from "@/execution-installation/policy";
import { EnvironmentResourceExclusions } from "@/execution-installation/resource-exclusions";
import { useInstallationSettings } from "@/execution-installation/settings";
import { InstallationSettingsStatus } from "@/execution-installation/settings-status";
import { selectSettingsHost, useSettingsHostSelection } from "@/navigation/settings-presentation";
import { useHostRuntimeSnapshot, useHosts } from "@/runtime/host-runtime";
import { settingsStyles } from "@/styles/settings";
import type { HostProfile } from "@/types/host-connection";
import { formatConnectionStatus } from "@/utils/daemons";
import { ExecutionNodesSection } from "./execution-nodes-section";
import { DevEnvironmentRow } from "./general/dev-environment-row";
import { HostSettingsPage } from "./host-page";
import { useSettingsFocus } from "./settings-focus";

/** How many shared resources a node has turned off. */
function useExclusionCount(serverId: string): number {
  const { data } = useInstallationSettings();
  const exclusions = data?.settings?.resourceExclusions[serverId];
  if (!exclusions) return 0;
  return Object.values(exclusions).reduce<number>((count, value) => {
    if (value === true) return count + 1;
    return Array.isArray(value) ? count + value.length : count;
  }, 0);
}

function ExecutionHostRow({
  host,
  open,
  onOpenChange,
  onHostRemoved,
}: {
  host: HostProfile;
  open: boolean;
  onOpenChange: (serverId: string, open: boolean) => void;
  onHostRemoved: () => void;
}) {
  const snapshot = useHostRuntimeSnapshot(host.serverId);
  const exclusions = useExclusionCount(host.serverId);
  const status = formatConnectionStatus(snapshot?.connectionStatus ?? "connecting");
  const roleNote = "Home · Conversations live here";
  const baseHint = `${status} · ${roleNote}`;
  const hint =
    exclusions > 0
      ? `${baseHint} · ${exclusions} ${exclusions === 1 ? "exception" : "exceptions"}`
      : baseHint;
  const change = useCallback(
    (next: boolean) => onOpenChange(host.serverId, next),
    [host.serverId, onOpenChange],
  );
  const removed = useCallback(() => {
    change(false);
    onHostRemoved();
  }, [change, onHostRemoved]);
  return (
    <SettingsDialogRow
      label={host.label}
      hint={hint}
      open={open}
      onOpenChange={change}
      testID={`settings-environment-row-${host.serverId}`}
    >
      <View testID={`settings-environment-${host.serverId}`}>
        <HostSettingsPage serverId={host.serverId} onHostRemoved={removed} />
        <SettingsAdvancedGroup
          title="Node exceptions"
          testID={`settings-environment-exceptions-${host.serverId}`}
        >
          <InstallationSettingsStatus showStatus>
            <EnvironmentResourceExclusions serverId={host.serverId} />
          </InstallationSettingsStatus>
        </SettingsAdvancedGroup>
      </View>
    </SettingsDialogRow>
  );
}

/**
 * Unified Execution Nodes surface replacing the rigid legacy Environments section.
 * Shows the Primary Host at the top, linked remote Execution Nodes directly underneath,
 * and—only when an unmigrated legacy Dev container is present—a deprecation card that
 * launches the step-by-step Dev container migration wizard.
 */
export function EnvironmentsSummary({ onHostRemoved }: { onHostRemoved: () => void }) {
  const hosts = useHosts();
  const focus = useSettingsFocus();
  const focusedId = focus?.kind === "environment" ? focus.serverId : null;
  const [openId, setOpenId] = useState<string | null>(null);

  const installation = readExecutionInstallation("constraints");
  const containerIds = useMemo(
    () =>
      new Set(
        (installation?.environments ?? [])
          .filter((env) => env.kind === "container")
          .map((env) => env.serverId),
      ),
    [installation],
  );

  const primaryHosts = useMemo(
    () => hosts.filter((host) => !containerIds.has(host.serverId)),
    [hosts, containerIds],
  );
  useEffect(() => {
    if (!focusedId) return;
    selectSettingsHost(focusedId);
    setOpenId(focusedId);
  }, [focusedId]);

  const reveal = useContext(SettingsRevealContext);
  const selectedId = useSettingsHostSelection();
  const seenNonce = useRef(reveal.nonce);
  useEffect(() => {
    if (reveal.nonce === seenNonce.current) return;
    seenNonce.current = reveal.nonce;
    if (!reveal.targetSettingId || !reveal.pane || reveal.targetPane !== reveal.pane) return;
    const target = hosts.find((host) => host.serverId === selectedId) ?? hosts[0];
    if (target) setOpenId(target.serverId);
  }, [reveal.nonce, reveal.targetSettingId, reveal.targetPane, reveal.pane, hosts, selectedId]);

  const change = useCallback((serverId: string, open: boolean) => {
    if (open) selectSettingsHost(serverId);
    setOpenId((current) => {
      if (open) return serverId;
      return current === serverId ? null : current;
    });
  }, []);

  if (!hosts.length) {
    return <Text style={settingsStyles.rowHint}>Connect your Home Host to manage workers.</Text>;
  }

  const primaryHostId =
    primaryHosts.find((host) => host.serverId === selectedId)?.serverId ??
    primaryHosts[0]?.serverId ??
    selectedId ??
    hosts[0]?.serverId ??
    null;

  return (
    <View style={styles.stack}>
      <SettingsCard testID="settings-environment-scroll">
        {primaryHosts.map((host) => (
          <ExecutionHostRow
            key={host.serverId}
            host={host}
            open={openId === host.serverId}
            onOpenChange={change}
            onHostRemoved={onHostRemoved}
          />
        ))}
      </SettingsCard>

      <ExecutionNodesSection serverId={primaryHostId} embedded />

      <DevEnvironmentRow />
    </View>
  );
}

/** The unified Execution nodes pane body (exported under legacy name for catalog compatibility). */
export function EnvironmentsPane({ onHostRemoved }: { onHostRemoved: () => void }) {
  return <EnvironmentsSummary onHostRemoved={onHostRemoved} />;
}

export { EnvironmentsPane as ExecutionNodesPane };

const styles = StyleSheet.create((theme) => ({
  stack: {
    gap: theme.spacing[4],
  },
}));
