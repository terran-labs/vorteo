import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Check, Server } from "lucide-react-native";
import type { HostTelemetry, NodeSummary } from "@getpaseo/protocol/nodes";
import { ProfileSelectorTile } from "@/agent-profiles/profile-selector-tile";
import { PressHighlight } from "@/components/ui/press-highlight";
import { hoverStyle } from "@/styles/hover";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { setKnownNodes } from "./attached-nodes-store";

const ThemedNodeIcon = withUnistyles(Server, (theme) => ({
  size: theme.iconSize.sm,
  color: theme.colors.foreground,
}));

const ThemedMutedNodeIcon = withUnistyles(Server, (theme) => ({
  size: theme.iconSize.sm,
  color: theme.colors.foregroundMuted,
}));

const ThemedSelectedCheck = withUnistyles(Check, (theme) => ({
  size: 13,
  strokeWidth: 2.75,
  color: theme.colors.accentForeground,
}));

/** Formats RAM free, disk free, and 1-minute CPU load consistently for Host and remote nodes. */
export function formatResourceTelemetry(input: {
  availableMemoryMiB: number;
  diskFreeBytes: number;
  load1: number;
}): string {
  const ramGiB = Math.max(0, Math.round(input.availableMemoryMiB / 1024));
  const diskGiB = Math.max(0, Math.round(input.diskFreeBytes / 1024 ** 3));
  const load = Number.isFinite(input.load1) ? input.load1.toFixed(1) : "0.0";
  return `${ramGiB}G RAM · ${diskGiB}G disk · load ${load}`;
}

export function formatNodeSubtitle(node: NodeSummary): string {
  if (node.status === "online") {
    if (node.telemetry) {
      return formatResourceTelemetry(node.telemetry);
    }
    return "Online";
  }
  const statusLabel = node.status
    ? node.status.charAt(0).toUpperCase() + node.status.slice(1)
    : "Offline";
  if (node.telemetry) {
    return `${statusLabel} · ${formatResourceTelemetry(node.telemetry)}`;
  }
  return statusLabel;
}

/**
 * Right-edge controls shared identically by Host and every remote Node tile:
 * - Exclusive text-only `Primary` pill button (shown on selected cards, lit on the one active Primary)
 * - Large stylized circular check badge (filled accent when selected, subtle empty ring when unselected)
 */
export function WorkerTileControls({
  selected,
  isPrimary,
  onMakePrimary,
  primaryDisabled,
  primaryTestID,
  checkTestID,
  mismatched,
  onRepin,
  repinTestID,
}: {
  selected: boolean;
  isPrimary: boolean;
  onMakePrimary?: () => void;
  primaryDisabled?: boolean;
  primaryTestID?: string;
  checkTestID?: string;
  mismatched?: boolean;
  onRepin?: () => void;
  repinTestID?: string;
}) {
  const primaryAccessibilityState = useMemo(
    () => ({ selected: isPrimary, disabled: Boolean(primaryDisabled) }),
    [isPrimary, primaryDisabled],
  );
  const repinAccessibilityState = useMemo(
    () => ({ disabled: Boolean(primaryDisabled) }),
    [primaryDisabled],
  );
  return (
    <View style={styles.controlsRow}>
      {mismatched && onRepin ? (
        <View style={styles.interactiveButton}>
          <PressHighlight
            disabled={primaryDisabled}
            onPress={onRepin}
            accessibilityRole="button"
            accessibilityLabel="Re-pin changed node certificate"
            accessibilityState={repinAccessibilityState}
            style={[
              styles.primaryPill,
              styles.repinPill,
              !primaryDisabled && styles.repinPillHoverable,
            ]}
            testID={repinTestID}
          >
            <Text style={[styles.primaryText, styles.repinText]} numberOfLines={1}>
              Re-pin
            </Text>
          </PressHighlight>
        </View>
      ) : null}
      {selected && !mismatched && onMakePrimary ? (
        <View style={styles.interactiveButton}>
          <PressHighlight
            disabled={primaryDisabled}
            onPress={onMakePrimary}
            accessibilityRole="button"
            accessibilityLabel={isPrimary ? "Primary node" : "Make primary node"}
            accessibilityState={primaryAccessibilityState}
            style={[
              styles.primaryPill,
              isPrimary ? styles.primaryPillActive : styles.primaryPillInactive,
              !primaryDisabled &&
                (isPrimary
                  ? styles.primaryPillActiveHoverable
                  : styles.primaryPillInactiveHoverable),
            ]}
            testID={primaryTestID}
          >
            <Text
              style={[
                styles.primaryText,
                isPrimary ? styles.primaryTextActive : styles.primaryTextInactive,
              ]}
              numberOfLines={1}
            >
              Primary
            </Text>
          </PressHighlight>
        </View>
      ) : null}
      <View
        style={[styles.checkBadge, selected ? styles.checkBadgeSelected : styles.checkBadgeEmpty]}
        testID={checkTestID}
        accessibilityElementsHidden
      >
        {selected ? <ThemedSelectedCheck /> : null}
      </View>
    </View>
  );
}

export function useExecutionNodesSnapshot(
  serverId: string | null,
  options?: { syncDraftKnownNodes?: boolean },
): {
  nodes: NodeSummary[];
  hostTelemetry: HostTelemetry | null;
  loading: boolean;
} {
  const syncDraftKnownNodes = options?.syncDraftKnownNodes !== false;
  const client = useHostRuntimeClient(serverId ?? "");
  const [nodes, setNodes] = useState<NodeSummary[]>([]);
  const [hostTelemetry, setHostTelemetry] = useState<HostTelemetry | null>(null);
  const [loading, setLoading] = useState(Boolean(serverId));

  useEffect(() => {
    if (!client || !serverId) {
      setNodes([]);
      setHostTelemetry(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        if (typeof client.listNodesSnapshot === "function") {
          const snap = await client.listNodesSnapshot();
          if (!cancelled) {
            setNodes(snap.nodes);
            setHostTelemetry(snap.hostTelemetry ?? null);
            if (syncDraftKnownNodes) {
              setKnownNodes(
                serverId,
                snap.nodes.map((node) => node.nodeId),
              );
            }
          }
          return;
        }
        const list = await client.listNodes();
        if (!cancelled) {
          setNodes(list);
          setHostTelemetry(null);
          if (syncDraftKnownNodes) {
            setKnownNodes(
              serverId,
              list.map((node) => node.nodeId),
            );
          }
        }
      } catch {
        if (!cancelled) {
          setNodes([]);
          setHostTelemetry(null);
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, serverId, syncDraftKnownNodes]);

  return { nodes, hostTelemetry, loading };
}

export function RemoteNodeTile({
  node,
  selected,
  isPrimary,
  busy,
  disabled,
  mismatched,
  onToggle,
  onMakePrimary,
  onRepin,
}: {
  node: NodeSummary;
  selected: boolean;
  isPrimary: boolean;
  busy?: boolean;
  disabled?: boolean;
  mismatched?: boolean;
  onToggle: (nodeId: string) => void;
  onMakePrimary: (nodeId: string) => void;
  onRepin?: (nodeId: string) => void;
}) {
  const isOffline = node.status !== "online";
  const handleToggle = useCallback(() => onToggle(node.nodeId), [onToggle, node.nodeId]);
  const handleMakePrimary = useCallback(
    () => onMakePrimary(node.nodeId),
    [onMakePrimary, node.nodeId],
  );
  const handleRepin = useCallback(() => onRepin?.(node.nodeId), [onRepin, node.nodeId]);
  const leading = useMemo(
    () => (isOffline ? <ThemedMutedNodeIcon /> : <ThemedNodeIcon />),
    [isOffline],
  );
  const subtitle = useMemo(
    () => (mismatched ? "Certificate changed: re-pin required" : formatNodeSubtitle(node)),
    [mismatched, node],
  );
  const trailing = useMemo(
    () => (
      <WorkerTileControls
        selected={selected}
        isPrimary={isPrimary}
        onMakePrimary={handleMakePrimary}
        primaryDisabled={busy || disabled}
        primaryTestID={`preset-node-primary-${node.nodeId}`}
        checkTestID={selected ? `preset-node-check-${node.nodeId}` : undefined}
        mismatched={mismatched}
        onRepin={onRepin ? handleRepin : undefined}
        repinTestID={mismatched ? `preset-node-repin-${node.nodeId}` : undefined}
      />
    ),
    [
      selected,
      isPrimary,
      handleMakePrimary,
      busy,
      disabled,
      node.nodeId,
      mismatched,
      onRepin,
      handleRepin,
    ],
  );

  return (
    <ProfileSelectorTile
      label={node.label}
      subtitle={subtitle}
      leading={leading}
      trailing={trailing}
      selected={selected}
      disabled={disabled}
      onPress={handleToggle}
      style={isOffline ? styles.offlineTile : undefined}
      testID={`preset-node-${node.nodeId}`}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  controlsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    pointerEvents: "box-none",
  },
  interactiveButton: {
    pointerEvents: "auto",
  },
  primaryPill: {
    height: 24,
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.full,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryPillActive: {
    backgroundColor: theme.colors.accent,
    borderColor: theme.colors.accent,
  },
  primaryPillActiveHoverable: hoverStyle({
    backgroundColor: theme.colors.accentHover,
    borderColor: theme.colors.accentHover,
  }),
  primaryPillInactive: {
    backgroundColor: theme.colors.surface2,
    borderColor: theme.colors.controlBorder,
  },
  primaryPillInactiveHoverable: hoverStyle({
    backgroundImage: `linear-gradient(${theme.colors.interactionHighlight}, ${theme.colors.interactionHighlight})`,
  }),
  primaryText: {
    fontSize: theme.fontSize.code,
    fontWeight: theme.fontWeight.semibold,
  },
  primaryTextActive: {
    color: theme.colors.accentForeground,
  },
  primaryTextInactive: {
    color: theme.colors.foregroundMuted,
  },
  repinPill: {
    backgroundColor: theme.colors.surface2,
    borderColor: theme.colors.destructive,
  },
  repinPillHoverable: hoverStyle({
    backgroundImage: `linear-gradient(${theme.colors.interactionHighlight}, ${theme.colors.interactionHighlight})`,
  }),
  repinText: {
    color: theme.colors.destructive,
  },
  checkBadge: {
    width: 22,
    height: 22,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
    pointerEvents: "none",
  },
  checkBadgeSelected: {
    backgroundColor: theme.colors.accent,
  },
  checkBadgeEmpty: {
    borderWidth: 1.5,
    borderColor: theme.colors.border,
    backgroundColor: "transparent",
  },
  // Offline nodes remain selected by default but appear unmistakably visually disabled.
  offlineTile: {
    opacity: 0.52,
  },
}));
