import { useCallback, useMemo, type ReactElement, type Ref } from "react";
import { Text, View } from "react-native";
import { Check, GripVertical } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { resolveProfileNodeAccess, type ProfileNodeAccess } from "@getpaseo/protocol/agent-profile";
import type { NodeSummary } from "@getpaseo/protocol/nodes";
import { DraggableList, type DraggableRenderItemInfo } from "@/components/draggable-list";
import { PressHighlight } from "@/components/ui/press-highlight";
import { isNative } from "@/constants/platform";
import { useHostFeature } from "@/runtime/host-features";
import { PROFILE_NODE_ACCESS_UPDATE_MESSAGE } from "@/agent-profiles/internal/capabilities";
import {
  buildNodeAccessCards,
  orderNodeAccessCards,
  reorderSelectedNodes,
  toggleLinkedNode,
  toggleMainHost,
  type NodeAccessCardItem,
} from "./node-access-model";
import { useExecutionNodes } from "./use-execution-nodes";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { hoverStyle } from "@/styles/hover";

const CheckIcon = withUnistyles(Check);
const Grip = withUnistyles(GripVertical);
const gripColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const handleData = { keyboardReorder: "true", vortonRowHandle: "true" };
const cardKey = (card: NodeAccessCardItem) => card.id;

export interface ProfileNodeAccessFieldProps {
  serverId: string;
  value: ProfileNodeAccess | undefined;
  onChange: (value: ProfileNodeAccess) => void;
  disabled?: boolean;
  /** Optional capability override for tests; defaults to host feature `agentProfileNodeAccess`. */
  supportsEnforcement?: boolean;
  mainHostLabel?: string;
  /** Optional node list override for deterministic tests and captures. */
  nodes?: readonly NodeSummary[];
}

const checkColor = (theme: Theme) => ({
  color: theme.colors.accentForeground ?? theme.colors.surface0,
});

/** The grip that drags a selected node; the node dragged to the top becomes the primary. */
function NodeGrip({
  card,
  info,
}: {
  card: NodeAccessCardItem;
  info: DraggableRenderItemInfo<NodeAccessCardItem>;
}): ReactElement {
  const control = {
    accessibilityLabel: `Move ${card.label}`,
    accessibilityRole: "button" as const,
    testID: `profile-node-move-${card.id}`,
    style: styles.grip,
  };
  const grip = <Grip size={ICON_SIZE.md} uniProps={gripColor} />;
  if (isNative) {
    return (
      <PressHighlight {...control} onLongPress={info.drag} delayLongPress={180}>
        {grip}
      </PressHighlight>
    );
  }
  const handle = info.dragHandleProps;
  return (
    <View
      {...handle?.attributes}
      {...handle?.listeners}
      {...control}
      ref={handle?.setActivatorNodeRef as Ref<View> | undefined}
      tabIndex={0}
      dataSet={handleData}
    >
      {grip}
    </View>
  );
}

function NodeRow({
  card,
  last,
  disabled,
  onToggle,
  drag,
}: {
  card: NodeAccessCardItem;
  last: boolean;
  disabled: boolean;
  onToggle: (card: NodeAccessCardItem) => void;
  /** Set while several nodes are selected, so this one can be dragged into another place. */
  drag?: DraggableRenderItemInfo<NodeAccessCardItem>;
}): ReactElement {
  const handleToggle = useCallback(() => onToggle(card), [card, onToggle]);
  const checkboxState = useMemo(
    () => ({ checked: card.selected, disabled }),
    [card.selected, disabled],
  );

  let selectionText = "Not selected";
  if (card.isPrimary) selectionText = "Primary node";
  else if (card.selected) selectionText = "Selected";
  const subtitle = `${card.statusLabel} · ${card.tierLabel}`;

  return (
    <View
      style={[styles.nodeRow, !last && styles.nodeRowDivider]}
      testID={`profile-node-card-${card.id}`}
    >
      {drag && !disabled ? <NodeGrip card={card} info={drag} /> : null}
      <PressHighlight
        onPress={handleToggle}
        disabled={disabled}
        accessibilityRole="checkbox"
        accessibilityState={checkboxState}
        accessibilityLabel={`${card.label}, ${subtitle} · ${selectionText}`}
        style={styles.nodeRowMain}
        testID={`profile-node-toggle-${card.id}`}
      >
        <View style={[styles.check, card.selected && styles.checkOn]}>
          {card.selected ? <CheckIcon size={14} strokeWidth={3} uniProps={checkColor} /> : null}
        </View>
        <View style={styles.nodeText}>
          <View style={styles.nodeTitleRow}>
            <Text
              style={[styles.nodeName, card.missing && styles.nodeNameMissing]}
              numberOfLines={1}
            >
              {card.label}
            </Text>
            <View
              style={[
                styles.statusDot,
                card.online ? styles.statusDotOnline : styles.statusDotOffline,
              ]}
            />
          </View>
          <Text style={styles.nodeSubtitle} numberOfLines={2}>
            {subtitle}
          </Text>
        </View>
      </PressHighlight>
      {card.isPrimary ? (
        <View style={styles.nodeActions}>
          <View style={styles.primaryBadge} testID={`profile-node-primary-badge-${card.id}`}>
            <Text style={styles.primaryBadgeText}>★ Primary</Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}

/**
 * Per-profile Nodes selector: one card listing Home and the linked Execution Nodes. Each row is
 * selected or deselected on its own. Selected rows come first and drag into order once there are
 * several; the top one is the `★ Primary`. With every row deselected the profile is chat-only,
 * and a note under the list says so.
 */
export function ProfileNodeAccessField({
  serverId,
  value,
  onChange,
  disabled = false,
  supportsEnforcement: supportsEnforcementOverride,
  mainHostLabel,
  nodes: nodesOverride,
}: ProfileNodeAccessFieldProps): ReactElement {
  const hostSupportsEnforcement = useHostFeature(serverId, "agentProfileNodeAccess");
  const supportsEnforcement = supportsEnforcementOverride ?? hostSupportsEnforcement;
  const effectiveDisabled = disabled || !supportsEnforcement;
  const fetchedNodes = useExecutionNodes(nodesOverride ? null : serverId);
  const nodes = nodesOverride ?? fetchedNodes;
  const resolved = useMemo(() => resolveProfileNodeAccess(value), [value]);
  const isNone = resolved.mode === "none";

  const cards = useMemo(
    () =>
      buildNodeAccessCards({
        nodeAccess: value,
        nodes,
        mainHostLabel,
      }),
    [value, nodes, mainHostLabel],
  );

  const handleToggleCard = useCallback(
    (card: NodeAccessCardItem) => {
      if (effectiveDisabled) return;
      if (card.kind === "main-host") {
        onChange(toggleMainHost(value));
      } else {
        onChange(toggleLinkedNode(value, card.id));
      }
    },
    [effectiveDisabled, onChange, value],
  );

  const { selected, rest } = useMemo(() => orderNodeAccessCards(cards, value), [cards, value]);
  const draggable = selected.length > 1 && !effectiveDisabled;
  const handleReorder = useCallback(
    (next: NodeAccessCardItem[]) => onChange(reorderSelectedNodes(value, next.map(cardKey))),
    [onChange, value],
  );
  const renderSelected = useCallback(
    (info: DraggableRenderItemInfo<NodeAccessCardItem>) => (
      <NodeRow
        card={info.item}
        last={rest.length === 0 && info.index === selected.length - 1}
        disabled={effectiveDisabled}
        onToggle={handleToggleCard}
        drag={draggable ? info : undefined}
      />
    ),
    [rest.length, selected.length, effectiveDisabled, handleToggleCard, draggable],
  );

  const hasRemoteNodes = cards.length > 1;
  const isRemoteOnlyGuidance =
    resolved.mode === "selected" && !resolved.includeMainHost && resolved.nodeIds.length > 0;

  return (
    <View style={styles.container} testID="profile-node-access-field">
      {!supportsEnforcement ? (
        <View style={styles.note} testID="profile-node-access-unsupported">
          <Text style={styles.noteTitle}>Daemon update required</Text>
          <Text style={styles.noteBody}>{PROFILE_NODE_ACCESS_UPDATE_MESSAGE}</Text>
        </View>
      ) : null}
      <View style={styles.nodeList} testID="profile-node-access-node-list">
        <DraggableList
          data={selected}
          keyExtractor={cardKey}
          renderItem={renderSelected}
          useDragHandle
          touchActivation="movement"
          scrollEnabled={false}
          onDragEnd={handleReorder}
        />
        {rest.map((card, index) => (
          <NodeRow
            key={card.id}
            card={card}
            last={index === rest.length - 1}
            disabled={effectiveDisabled}
            onToggle={handleToggleCard}
          />
        ))}
      </View>
      {draggable ? (
        <Text style={styles.emptyHint} testID="profile-node-order-hint">
          Drag the selected Nodes into order. The top one is the primary.
        </Text>
      ) : null}
      {isNone && supportsEnforcement ? (
        <View style={styles.note} testID="profile-node-access-chat-only-note">
          <Text style={styles.noteTitle}>Chat-only mode</Text>
          <Text style={styles.noteBody}>
            No Nodes are selected, so this profile behaves like a cloud chatbot with no file reads,
            writes, or local tools on any node.
          </Text>
        </View>
      ) : null}
      {isRemoteOnlyGuidance ? (
        <Text style={styles.emptyHint} testID="profile-node-access-remote-only-hint">
          Threads still start on Home; with Home off, the thread is told to work on the Nodes
          instead. It is a preference, not a fence.
        </Text>
      ) : null}
      {!hasRemoteNodes && !isNone ? (
        <Text style={styles.emptyHint} testID="profile-node-access-empty-hint">
          No Nodes linked yet. Home is ready for coding; deselect it for a chat-only profile.
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    gap: theme.spacing[2],
  },
  note: {
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
    gap: theme.spacing[1],
  },
  noteTitle: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  noteBody: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  // One card, like the Models list above it.
  nodeList: {
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    backgroundColor: theme.appearance ? theme.colors.surface2 : "transparent",
    overflow: "hidden",
  },
  // The whole row highlights, so the fill reaches the card's edge past the badge or button.
  nodeRow: {
    flexDirection: "row",
    alignItems: "center",
    ...hoverStyle({ backgroundColor: theme.colors.hoverFill }),
  },
  nodeRowDivider: {
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  nodeRowMain: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  check: {
    width: 20,
    height: 20,
    borderRadius: theme.borderRadius.sm,
    borderWidth: 1.5,
    borderColor: theme.colors.foregroundExtraMuted,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  checkOn: {
    borderColor: theme.colors.accent,
    backgroundColor: theme.colors.accent,
  },
  nodeText: {
    flex: 1,
    minWidth: 0,
  },
  nodeTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    flexShrink: 0,
  },
  statusDotOnline: {
    backgroundColor: theme.colors.statusDotSuccess,
  },
  statusDotOffline: {
    backgroundColor: theme.colors.foregroundExtraMuted,
  },
  nodeName: {
    flexShrink: 1,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  nodeNameMissing: {
    color: theme.colors.foregroundMuted,
  },
  nodeSubtitle: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  nodeActions: {
    flexShrink: 0,
    paddingRight: theme.spacing[3],
  },
  primaryBadge: {
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: theme.colors.statusWarningTint,
  },
  primaryBadgeText: {
    fontSize: theme.fontSize.code,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.statusWarning,
  },
  grip: {
    minHeight: 44,
    minWidth: 36,
    alignItems: "center",
    justifyContent: "center",
    touchAction: "none",
    borderRadius: theme.borderRadius.md,
    // Its own rounded fill inside the hovered row; a step further on plugin themes, whose opaque
    // hover fill would vanish against the row's.
    ...hoverStyle(
      { backgroundColor: theme.appearance ? theme.colors.hoverFill : theme.colors.surface3 },
      { cursor: "grab" },
    ),
  },
  emptyHint: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
}));
