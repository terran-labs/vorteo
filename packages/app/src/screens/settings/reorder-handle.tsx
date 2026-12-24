import { useCallback } from "react";
import { View, type AccessibilityActionEvent } from "react-native";
import { GripVertical } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { DraggableListDragHandleProps } from "@/components/draggable-list.types";
import { CONTROL_HEIGHTS } from "@/components/ui/control-geometry";
import { PressHighlight } from "@/components/ui/press-highlight";
import { isWeb } from "@/constants/platform";
import type { Theme } from "@/styles/theme";

const ThemedGrip = withUnistyles(GripVertical);

const gripColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const REORDER_ACTIONS = [
  { name: "moveUp", label: "Move up" },
  { name: "moveDown", label: "Move down" },
];

/**
 * The grip that reorders a row in a draggable settings list. On web the dnd-kit wrapper is the
 * one keyboard stop and button: Space picks the row up, the arrow keys move it and Space drops
 * it. Screen readers on native move the row with the Move up and Move down actions instead.
 */
export function ReorderHandle({
  name,
  busy,
  drag,
  dragHandleProps,
  onMove,
  testID,
}: {
  name: string;
  busy: boolean;
  drag(): void;
  dragHandleProps?: DraggableListDragHandleProps;
  /** Moves the row one place up (-1) or down (1) without dragging. */
  onMove?(offset: -1 | 1): void;
  testID?: string;
}) {
  const handleReorderAction = useCallback(
    (event: AccessibilityActionEvent) => {
      if (event.nativeEvent.actionName === "moveUp") onMove?.(-1);
      else if (event.nativeEvent.actionName === "moveDown") onMove?.(1);
    },
    [onMove],
  );
  return (
    <View
      {...dragHandleProps?.attributes}
      {...(!busy ? dragHandleProps?.listeners : undefined)}
      ref={dragHandleProps?.setActivatorNodeRef}
      accessibilityLabel={`Reorder ${name}`}
      testID={testID}
    >
      <PressHighlight
        onLongPress={drag}
        disabled={busy}
        focusable={!isWeb}
        // On web the wrapper is already the button; a second one inside it is invalid HTML.
        accessibilityRole={isWeb ? undefined : "button"}
        accessibilityLabel={`Reorder ${name}`}
        accessibilityHint="Long press, then drag to change the order"
        accessibilityActions={REORDER_ACTIONS}
        onAccessibilityAction={handleReorderAction}
        style={styles.handle}
      >
        <ThemedGrip size={18} uniProps={gripColor} />
      </PressHighlight>
    </View>
  );
}

// 44px on touch layouts, 32px where a pointer drives it.
const styles = StyleSheet.create({
  handle: {
    width: CONTROL_HEIGHTS.md,
    minHeight: CONTROL_HEIGHTS.md,
    alignItems: "center",
    justifyContent: "center",
  },
});
