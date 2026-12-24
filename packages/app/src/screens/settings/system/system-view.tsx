import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";
import { SettingsDisclosure } from "@/components/settings/disclosure";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { settingsStyles } from "@/styles/settings";
import { useOnHealthCardReveal } from "@/execution-installation/health-cards";
import {
  MaintenanceOperationDetail,
  maintenanceAnchorId,
} from "@/execution-installation/maintenance-detail";
import type { SystemAction, SystemStatus } from "./system-status-model";

const labels: Record<SystemStatus, string> = {
  healthy: "Healthy",
  updating: "Updating",
  attention: "Needs attention",
};
const badgeVariants: Record<SystemStatus, StatusBadgeVariant> = {
  healthy: "success",
  updating: "muted",
  attention: "warning",
};
/** What the row's main button does, in the owner's words, so it is not mistaken for Restart…. */
const actionHints: Record<SystemAction["kind"], string> = {
  "approve-upgrade":
    "Installs the update that is waiting, then restarts the Host on the new version. You confirm first.",
  "approve-restart":
    "Lets the restart that is waiting go ahead. You see what it does and confirm first.",
  update: "Prepares this update. The Host restarts on the new version once it is approved.",
  reconnect: "Connects this app to the Host again. Nothing is restarted or installed.",
};
export interface SystemEnvironmentRow {
  name: "Host";
  status: SystemStatus;
  action: SystemAction | null;
  /** A confirmed request stays visible as a disabled control until it finishes. */
  pendingAction?: SystemAction;
  disabled?: boolean;
  reason?: string;
  onAction: (action: SystemAction) => void;
  /** Caller supplies the overflow menu containing Restart…. */
  restartMenu?: ReactNode;
  details?: ReactNode;
  /** Reveal a linked review once; subsequent polls must respect manual collapse. */
  detailsRequestId?: string | null;
}
function EnvironmentRow({ row, first }: { row: SystemEnvironmentRow; first: boolean }) {
  // A poll can drop the action, which unwraps a narrow row; keep its tallest height so the
  // sections below never jump.
  const [rowHeight, setRowHeight] = useState(0);
  const retainRowHeight = useCallback((event: LayoutChangeEvent) => {
    const { height } = event.nativeEvent.layout;
    setRowHeight((previous) => Math.max(previous, height));
  }, []);
  const rowStyle = useMemo(
    () => [styles.row, !first && settingsStyles.rowBorder, { minHeight: rowHeight }],
    [first, rowHeight],
  );
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (row.detailsRequestId) setExpanded(true);
  }, [row.detailsRequestId]);
  // A Health row's Fix opens the card it names, which lives in these Details.
  const expand = useCallback(() => setExpanded(true), []);
  useOnHealthCardReveal("host", expand);
  const toggle = useCallback(() => setExpanded((current) => !current), []);
  const act = useCallback(() => {
    if (row.action) row.onAction(row.action);
  }, [row]);
  const displayedAction = row.action ?? row.pendingAction;
  const badge = useMemo(
    () => <StatusBadge label={labels[row.status]} variant={badgeVariants[row.status]} />,
    [row.status],
  );
  const target = "host";
  return (
    <View nativeID={maintenanceAnchorId(target)}>
      <SettingsDisclosure
        label={row.name}
        expanded={expanded}
        onToggle={toggle}
        headerStyle={rowStyle}
        onHeaderLayout={retainRowHeight}
        bodyTestID={`system-details-${row.name.toLowerCase()}`}
        accessory={badge}
        actions={
          <>
            {displayedAction ? (
              <Tooltip delayDuration={300}>
                <TooltipTrigger asChild>
                  <Button
                    onPress={act}
                    disabled={row.disabled || !row.action}
                    testID={
                      displayedAction.kind === "update"
                        ? "host-page-update-button"
                        : `system-primary-${row.name.toLowerCase()}`
                    }
                  >
                    {displayedAction.label}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  <TooltipText
                    label={displayedAction.label}
                    description={actionHints[displayedAction.kind]}
                  />
                </TooltipContent>
              </Tooltip>
            ) : null}
            {row.restartMenu ? <View style={styles.menu}>{row.restartMenu}</View> : null}
          </>
        }
        belowHeader={
          <>
            {row.reason ? <Text style={[styles.reason, styles.inset]}>{row.reason}</Text> : null}
            <View style={styles.inset}>
              <MaintenanceOperationDetail target={target} />
            </View>
          </>
        }
      >
        {row.details}
      </SettingsDisclosure>
    </View>
  );
}
export function SystemView({
  environments,
  services,
  servicesReason,
  children,
}: {
  environments: readonly SystemEnvironmentRow[];
  services?: SystemStatus | null;
  servicesReason?: string;
  /** Further rows of the same status card: updates, then anything that needs the owner. */
  children?: ReactNode;
}) {
  // Zero until services first report, so a card without them reserves no empty row; once shown,
  // the slot keeps its tallest height so readiness polling cannot move the next section.
  const [servicesHeight, setServicesHeight] = useState(0);
  const retainServicesHeight = useCallback((event: LayoutChangeEvent) => {
    const { height } = event.nativeEvent.layout;
    setServicesHeight((previous) => Math.max(previous, height));
  }, []);
  const servicesStyle = useMemo(
    () => [
      styles.services,
      environments.length > 0 && settingsStyles.rowBorder,
      { minHeight: servicesHeight },
    ],
    [environments.length, servicesHeight],
  );
  return (
    <View style={settingsStyles.card}>
      {environments.map((row, index) => (
        <EnvironmentRow key={row.name} row={row} first={index === 0} />
      ))}
      {services || servicesHeight > 0 ? (
        <View
          style={servicesStyle}
          onLayout={retainServicesHeight}
          nativeID={maintenanceAnchorId("system")}
        >
          {services ? (
            <>
              <Text style={[settingsStyles.rowTitle, styles.servicesTitle]}>System services</Text>
              <StatusBadge label={labels[services]} variant={badgeVariants[services]} />
              {servicesReason ? (
                <Text style={[styles.reason, styles.servicesReason]}>{servicesReason}</Text>
              ) : null}
              <View style={styles.servicesReason}>
                <MaintenanceOperationDetail target="system" />
              </View>
            </>
          ) : null}
        </View>
      ) : null}
      {children}
    </View>
  );
}

// Content drives height so status explanations remain readable at phone and tablet widths.
const styles = StyleSheet.create((theme) => ({
  // The disclosure header pads itself to the card's rail, so "Host" and its buttons line up with
  // the Updates row below; only what sits under the header needs the same inset here.
  row: {
    paddingVertical: theme.spacing[2],
    gap: theme.spacing[1],
  },
  inset: { paddingHorizontal: theme.spacing[3] },
  servicesTitle: { flexGrow: 1, flexShrink: 1 },
  servicesReason: { width: "100%" },
  reason: { lineHeight: 20, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  // The overflow trigger sizes to its label instead of truncating to an ellipsis.
  menu: { minWidth: 72, flexShrink: 0 },
  services: {
    minHeight: 44,
    paddingVertical: theme.spacing[3],
    flexWrap: "wrap",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
  },
}));
