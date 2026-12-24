import { useCallback, useRef, useState, type ReactNode, type Ref } from "react";
import { AccessibilityInfo, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ChevronRight, GripVertical, Plus, Trash2 } from "lucide-react-native";
import { DraggableList, type DraggableRenderItemInfo } from "@/components/draggable-list";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Button } from "@/components/ui/button";
import { isNative } from "@/constants/platform";
import { hoverStyle } from "@/styles/hover";
import { settingsStyles } from "@/styles/settings";
import { ICON_SIZE, type Theme } from "@/styles/theme";

const Grip = withUnistyles(GripVertical);
const Chevron = withUnistyles(ChevronRight);
const Trash = withUnistyles(Trash2);
const Add = withUnistyles(Plus);
const muted = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const danger = (theme: Theme) => ({ color: theme.colors.statusDanger });
const accent = (theme: Theme) => ({ color: theme.colors.accentText ?? theme.colors.accent });
const handleData = { keyboardReorder: "true", vortonRowHandle: "true" };

export interface FlowRow {
  key: string;
  title: string;
  detail: string;
  runsAs?: string;
  selected?: boolean;
  restriction?: string;
  testID: string;
  /** Drawn before the title, such as the profile's icon. */
  leading?: ReactNode;
  /** A dot after the title, with these words for screen readers, such as "Unsaved changes". */
  mark?: string;
}

interface ListProps {
  rows: FlowRow[];
  showRunMode?: boolean;
  addLabel: string;
  addID: string;
  disabled: boolean;
  onAdd: () => void;
  onOpen: (index: number) => void;
  onMove: (from: number, to: number) => Promise<boolean>;
  onRemove: (index: number) => Promise<void>;
  /** False while the rows are a filtered view, where a position has no saved meaning. */
  reorderable?: boolean;
}
const rowKey = (item: FlowRow) => item.key;

function FlowRowLabel({ item, showRunMode }: { item: FlowRow; showRunMode?: boolean }) {
  return (
    <View style={styles.openContent}>
      {item.leading}
      <View style={styles.openLabel}>
        <View style={styles.titleRow}>
          <Text style={styles.title} numberOfLines={1}>
            {item.title}
          </Text>
          {item.mark ? (
            <View
              style={styles.mark}
              accessibilityLabel={item.mark}
              testID={item.testID + "-mark"}
            />
          ) : null}
        </View>
        <Text style={settingsStyles.rowHint}>{item.detail}</Text>
      </View>
      {showRunMode ? (
        <>
          <Text style={styles.runMode}>{item.runsAs}</Text>
          <Chevron size={ICON_SIZE.sm} uniProps={muted} />
        </>
      ) : null}
    </View>
  );
}

/** Without the "Runs as" heading the first row sits in the list's rounded top corners. */
function rowFillStyle(highlighted: boolean | undefined, inTopCorners: boolean) {
  const fill = highlighted ? styles.selected : styles.row;
  return inTopCorners ? [fill, styles.firstRow] : fill;
}

/** A grip is also a button. A short tap offers precise moves without dragging. */
function Row({
  info,
  count,
  disabled,
  onOpen,
  onRemove,
  move,
  showRunMode,
  movable,
}: {
  info: DraggableRenderItemInfo<FlowRow>;
  count: number;
  /** Whether the list has an order to change: several rows, and not a filtered view. */
  movable: boolean;
  move: (from: number, to: number) => Promise<boolean>;
} & Pick<ListProps, "disabled" | "onOpen" | "onRemove" | "showRunMode">) {
  const { item, index, isActive } = info;
  const [choosing, setChoosing] = useState(false);
  const removeRef = useRef<View>(null);
  const canMove = !disabled && movable;
  const canDelete = !disabled && !item.restriction;
  const toggle = useCallback(() => setChoosing((value) => !value), []);
  const open = useCallback(() => onOpen(index), [onOpen, index]);
  const up = useCallback(() => {
    setChoosing(false);
    void move(index, index - 1);
  }, [move, index]);
  const down = useCallback(() => {
    setChoosing(false);
    void move(index, index + 1);
  }, [move, index]);
  const remove = useCallback(async () => {
    await onRemove(index);
    removeRef.current?.focus();
  }, [index, onRemove]);
  const handle = canMove ? info.dragHandleProps : undefined;
  const keyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key === "Enter" && !isActive) {
        event.preventDefault();
        if (canMove && !event.repeat) toggle();
        return;
      }
      const start = handle?.listeners?.onKeyDown;
      if (typeof start === "function") start(event);
    },
    [canMove, handle, isActive, toggle],
  );
  const webButton = { onKeyDown: keyDown, onClick: canMove ? toggle : undefined };
  const control = {
    accessibilityLabel: `Move ${item.title}`,
    accessibilityRole: "button" as const,
    testID: item.testID + "-move",
    style: canMove ? styles.handle : styles.disabledHandle,
  };
  const grip = <Grip size={ICON_SIZE.md} uniProps={muted} />;
  // The web button owns Enter and click. Space and the arrow keys stay with dnd-kit.
  const rowStyle = rowFillStyle(item.selected || isActive, index === 0 && !showRunMode);
  return (
    <View style={styles.item}>
      <View style={rowStyle}>
        {isNative ? (
          <PressHighlight
            {...control}
            disabled={!canMove}
            onLongPress={info.drag}
            delayLongPress={180}
            onPress={toggle}
          >
            {grip}
          </PressHighlight>
        ) : (
          <View
            {...handle?.attributes}
            {...handle?.listeners}
            {...control}
            ref={handle?.setActivatorNodeRef as Ref<View> | undefined}
            tabIndex={canMove ? 0 : -1}
            aria-disabled={!canMove}
            dataSet={handleData}
            {...webButton}
          >
            {grip}
          </View>
        )}
        <PressHighlight
          accessibilityRole="button"
          accessibilityLabel={item.title}
          accessibilityHint={item.runsAs}
          disabled={disabled}
          onPress={open}
          testID={item.testID}
          style={styles.open}
        >
          <FlowRowLabel item={item} showRunMode={showRunMode} />
        </PressHighlight>
        <PressHighlight
          ref={removeRef}
          accessibilityRole="button"
          accessibilityLabel={`Delete ${item.title}`}
          testID={item.testID + "-delete"}
          accessibilityHint={item.restriction}
          disabled={!canDelete}
          onPress={remove}
          style={canDelete ? styles.trash : styles.disabledHandle}
        >
          <Trash size={ICON_SIZE.sm} uniProps={canDelete ? danger : muted} />
        </PressHighlight>
      </View>
      {item.restriction ? <Text style={styles.reason}>{item.restriction}</Text> : null}
      {choosing && canMove && !isActive ? (
        <View style={styles.moves}>
          <Button
            style={styles.touch}
            variant="outline"
            onPress={up}
            disabled={index === 0}
            testID={item.testID + "-up"}
          >
            Move up
          </Button>
          <Button
            style={styles.touch}
            variant="outline"
            onPress={down}
            disabled={index === count - 1}
            testID={item.testID + "-down"}
          >
            Move down
          </Button>
        </View>
      ) : null}
    </View>
  );
}

export function FlowList({
  rows,
  showRunMode,
  addLabel,
  addID,
  disabled,
  onAdd,
  onOpen,
  onMove,
  onRemove,
  reorderable,
}: ListProps) {
  const move = useCallback(
    async (from: number, to: number) => {
      const row = rows[from];
      if (!row || !rows[to] || from === to || disabled) return true;
      if (await onMove(from, to)) {
        AccessibilityInfo.announceForAccessibility(
          `${row.title}, position ${to + 1} of ${rows.length}`,
        );
        return true;
      }
      return false;
    },
    [rows, onMove, disabled],
  );
  const movable = reorderable !== false && rows.length > 1;
  const drop = useCallback(
    async (next: FlowRow[], key: string) => {
      // Ignore stale drops after a settings refresh.
      if (
        next.length !== rows.length ||
        next.some((row) => !rows.some((current) => current.key === row.key))
      )
        return;
      const saved = await move(
        rows.findIndex((row) => row.key === key),
        next.findIndex((row) => row.key === key),
      );
      // DraggableList clears its optimistic preview when the write rejects.
      if (!saved) throw new Error("Order was not saved.");
    },
    [move, rows],
  );
  const render = useCallback(
    (info: DraggableRenderItemInfo<FlowRow>) => (
      <Row
        info={info}
        count={rows.length}
        disabled={disabled}
        move={move}
        onOpen={onOpen}
        onRemove={onRemove}
        showRunMode={showRunMode}
        movable={movable}
      />
    ),
    [rows.length, disabled, move, onOpen, onRemove, showRunMode, movable],
  );
  return (
    <View style={styles.list}>
      {showRunMode && rows.length > 0 ? <Text style={styles.runModeHeading}>Runs as</Text> : null}
      <DraggableList
        data={rows}
        keyExtractor={rowKey}
        renderItem={render}
        useDragHandle
        touchActivation="movement"
        scrollEnabled={false}
        onDragEnd={drop}
      />
      <PressHighlight
        accessibilityRole="button"
        disabled={disabled}
        testID={addID}
        style={styles.add}
        onPress={onAdd}
      >
        <Add size={ICON_SIZE.md} uniProps={accent} />
        <Text style={styles.addText}>{addLabel}</Text>
      </PressHighlight>
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  const touch = { minHeight: 44, minWidth: 44 };
  const slot = { ...touch, alignItems: "center" as const, justifyContent: "center" as const };
  const row = { flexDirection: "row" as const, alignItems: "center" as const };
  const label = {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    justifyContent: "center" as const,
    paddingVertical: theme.spacing[2],
  };
  const hover = hoverStyle({ backgroundColor: theme.colors.hoverFill });
  // The list's corners, inside its 1px border.
  const corner = theme.borderRadius.md - 1;
  // A button inside a row that is itself hovered: a rounded fill of its own, one step further on
  // plugin themes, whose opaque hover fill would vanish against the row's.
  const inRow = {
    borderRadius: theme.borderRadius.md,
    ...hoverStyle({
      backgroundColor: theme.appearance ? theme.colors.hoverFill : theme.colors.surface3,
    }),
  };
  return {
    list: {
      borderRadius: theme.borderRadius.md,
      borderWidth: 1,
      borderColor: theme.colors.controlBorder,
    },
    item: { borderBottomColor: theme.colors.border, borderBottomWidth: 1 },
    // The whole row highlights edge to edge; the grip and the bin add their own rounded fill.
    row: { ...row, ...hover },
    selected: { ...row, backgroundColor: theme.colors.accentSubtle },
    firstRow: { borderTopLeftRadius: corner, borderTopRightRadius: corner },
    open: label,
    openContent: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
    openLabel: { flex: 1, minWidth: 0 },
    runMode: {
      flexShrink: 1,
      maxWidth: "40%",
      textAlign: "right",
      color: theme.colors.foreground,
      fontSize: theme.fontSize.sm,
    },
    runModeHeading: {
      textAlign: "right",
      paddingRight: 44 + ICON_SIZE.sm + theme.spacing[2],
      paddingTop: theme.spacing[2],
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
    },
    handle: {
      ...slot,
      touchAction: "none",
      borderRadius: theme.borderRadius.md,
      ...hoverStyle(
        { backgroundColor: theme.appearance ? theme.colors.hoverFill : theme.colors.surface3 },
        { cursor: "grab" },
      ),
    },
    trash: { ...slot, ...inRow },
    disabledHandle: { ...slot, opacity: 0.45 },
    title: {
      flexShrink: 1,
      color: theme.colors.foreground,
      fontSize: theme.fontSize.base,
      fontWeight: theme.fontWeight.medium,
    },
    titleRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
    mark: {
      width: 8,
      height: 8,
      borderRadius: 4,
      flexShrink: 0,
      backgroundColor: theme.colors.accent,
    },
    reason: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      paddingHorizontal: theme.spacing[3],
      paddingBottom: theme.spacing[2],
    },
    moves: { ...row, flexWrap: "wrap", gap: theme.spacing[1], padding: theme.spacing[2] },
    touch,
    add: {
      ...row,
      ...hover,
      minHeight: 44,
      gap: theme.spacing[3],
      paddingHorizontal: theme.spacing[3],
      borderBottomLeftRadius: corner,
      borderBottomRightRadius: corner,
    },
    addText: {
      color: theme.colors.accentText ?? theme.colors.accent,
      fontSize: theme.fontSize.base,
      fontWeight: theme.fontWeight.medium,
      flexShrink: 1,
    },
  };
});
