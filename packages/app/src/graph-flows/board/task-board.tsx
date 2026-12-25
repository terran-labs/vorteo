import type { TFunction } from "i18next";
import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { ChevronDown, ChevronRight } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { mutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useMeasuredWidth } from "@/screens/factory/overview-kit";
import { hoverStyle } from "@/styles/hover";
import { columnTone, dotStyles, type ColumnTone } from "./column-tone";
import { boardColumns, type BoardColumn, type FlowStep } from "./placement";
import { TaskCard } from "./task-card";
import type { FlowTaskList } from "./tasks";

interface ShownColumn extends BoardColumn {
  title: string;
  /** How many tasks it holds, with a plus when there are more, or a dash while not known. */
  count: string;
  tone: ColumnTone;
}

function countOf({ known, more, tasks }: BoardColumn): string {
  if (!known || (more && tasks.length === 0)) return "—";
  return `${tasks.length}${more ? "+" : ""}`;
}

/** What a column says in place of, or below, its cards. */
function columnNote({ known, more, tasks }: BoardColumn, t: TFunction): string | null {
  if (!known) return t("flowBoard.notKnown");
  if (more && tasks.length === 0) return t("flowBoard.noneListed");
  if (more) return t("flowBoard.olderHidden", { number: tasks.length });
  return tasks.length === 0 ? t("projectFactory.board.empty") : null;
}

interface BoardProps {
  columns: readonly ShownColumn[];
  serverId: string;
}

/**
 * A flow's tasks by step, laid out as Factory's board is: columns side by side on wide layouts,
 * one column at a time behind a picker on compact ones.
 */
export function TaskBoard({
  steps,
  list,
  serverId,
}: {
  steps: readonly FlowStep[];
  list: FlowTaskList;
  serverId: string;
}) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const { tasks, waitingKnown, moreFinished } = list;
  const columns = useMemo(() => {
    const names = {
      "needs-input": t("flowBoard.columns.needsInput"),
      waiting: t("flowBoard.columns.waiting"),
      elsewhere: t("flowBoard.columns.elsewhere"),
      finished: t("flowBoard.columns.finished"),
    };
    let stepIndex = 0;
    return boardColumns(steps, { tasks, waitingKnown, moreFinished }).map((column): ShownColumn => {
      const tone = columnTone(column.kind, stepIndex);
      if (column.kind === "step") stepIndex += 1;
      const title = column.kind === "step" ? (column.name ?? "") : names[column.kind];
      return Object.assign({}, column, { title, count: countOf(column), tone });
    });
  }, [moreFinished, steps, t, tasks, waitingKnown]);
  return compact ? (
    <ColumnTabs columns={columns} serverId={serverId} />
  ) : (
    <ColumnRow columns={columns} serverId={serverId} />
  );
}

const COLUMN_MIN_WIDTH = 232;
const FOLDED_WIDTH = 148;
const COLUMN_GAP = 12;

function ColumnRow({ columns, serverId }: BoardProps) {
  const [width, onLayout] = useMeasuredWidth();
  const [unfolded, setUnfolded] = useState(false);
  const toggle = useCallback(() => setUnfolded((current) => !current), []);
  // Open columns share the row evenly and never shrink below a readable card.
  const open = unfolded ? columns.length : columns.length - 1;
  const spare = width - COLUMN_GAP * (columns.length - 1) - (unfolded ? 0 : FOLDED_WIDTH);
  const columnWidth = Math.max(COLUMN_MIN_WIDTH, Math.floor(spare / open));
  return (
    <View onLayout={onLayout}>
      {width > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator
          contentContainerStyle={styles.row}
          style={[styles.scroller, styles.edgeScroller]}
          testID="flow-board"
        >
          {columns.map((column) => {
            const folds = column.kind === "finished";
            const folded = folds && !unfolded;
            return (
              <Column
                key={column.id}
                column={column}
                serverId={serverId}
                width={folded ? FOLDED_WIDTH : columnWidth}
                folded={folded}
                onToggle={folds ? toggle : undefined}
              />
            );
          })}
        </ScrollView>
      ) : null}
    </View>
  );
}

function ColumnTabs({ columns, serverId }: BoardProps) {
  // Until someone picks a column, show the first with a task in it.
  const [picked, setPicked] = useState<string | null>(null);
  const shown =
    columns.find((column) => column.id === picked) ??
    columns.find((column) => column.tasks.length > 0) ??
    columns[0]!;
  const options = useMemo<SegmentedControlOption<string>[]>(
    () =>
      columns.map((column) => ({
        value: column.id,
        label: `${column.title} ${column.count}`,
        testID: `flow-column-tab-${column.id}`,
      })),
    [columns],
  );
  return (
    <View style={styles.tabs} testID="flow-board">
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.edgeScroller}
        contentContainerStyle={styles.edgeContent}
      >
        <SegmentedControl options={options} value={shown.id} onValueChange={setPicked} size="sm" />
      </ScrollView>
      <Column column={shown} serverId={serverId} />
    </View>
  );
}

const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);

function Column({
  column,
  serverId,
  width,
  folded = false,
  onToggle,
}: {
  column: ShownColumn;
  serverId: string;
  /** A column in a row takes its share of the row; alone it fills its parent. */
  width?: number;
  folded?: boolean;
  onToggle?: () => void;
}) {
  const { t } = useTranslation();
  const sized = useMemo(() => (width ? { width } : null), [width]);
  const expansion = useMemo(() => ({ expanded: !folded }), [folded]);
  const heading = (
    <>
      <View style={[styles.dot, dotStyles[column.tone]]} />
      <Text style={styles.title} numberOfLines={1}>
        {column.title}
      </Text>
      <Text style={styles.count}>{column.count}</Text>
    </>
  );
  const note = columnNote(column, t);
  const Chevron = folded ? ThemedChevronRight : ThemedChevronDown;
  return (
    <View style={[styles.column, sized]} testID={`flow-column-${column.id}`}>
      {onToggle ? (
        <PressHighlight
          onPress={onToggle}
          accessibilityRole="button"
          accessibilityLabel={`${column.title} ${column.count}`}
          accessibilityState={expansion}
          aria-expanded={!folded}
          style={[styles.header, styles.headerButton]}
        >
          {heading}
          <Chevron size={14} uniProps={mutedIconColorMapping} />
        </PressHighlight>
      ) : (
        <View style={styles.header}>{heading}</View>
      )}
      {folded ? null : (
        <View style={styles.body}>
          {column.tasks.map((task) => (
            <TaskCard key={task.key} task={task} tone={column.tone} serverId={serverId} />
          ))}
          {note ? <Text style={styles.empty}>{note}</Text> : null}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  scroller: { flexGrow: 0 },
  row: { gap: COLUMN_GAP, alignItems: "flex-start", paddingHorizontal: theme.spacing[4] },
  edgeScroller: { marginHorizontal: -theme.spacing[4] },
  edgeContent: { paddingHorizontal: theme.spacing[4] },
  tabs: { gap: theme.spacing[3] },
  column: {
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    borderRadius: theme.borderRadius.xl,
    backgroundColor: theme.colors.surface1,
    padding: theme.spacing[2],
    gap: theme.spacing[2],
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[1],
    paddingTop: theme.spacing[1],
    minHeight: 24,
  },
  headerButton: {
    borderRadius: theme.borderRadius.md,
    ...hoverStyle({ backgroundColor: theme.colors.interactionHighlight }),
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  title: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  count: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    fontVariant: ["tabular-nums"],
  },
  body: { gap: theme.spacing[2] },
  empty: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    paddingHorizontal: theme.spacing[1],
    paddingBottom: theme.spacing[2],
  },
}));
