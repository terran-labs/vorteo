import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import {
  Bot,
  Columns2,
  Flag,
  GitBranch,
  ListTree,
  Repeat2,
  SquareTerminal,
  UserRound,
  type LucideIcon,
} from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { AgentProfile } from "@/agent-profiles";
import { DropdownTrigger } from "@/components/ui/dropdown-trigger";
import { PressHighlight } from "@/components/ui/press-highlight";
import { StatusBadge } from "@/components/ui/status-badge";
import { hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { addItem, placeOf, samePath, type FlowPath, type ItemKind } from "../model/draft";
import type { GraphItem, SavedGraph } from "../model/engine";
import type { FlowProblem } from "../model/problems";
import { cannotRunYet, outlineRows, type OutlineRow } from "../model/steps";
import { itemDetail, itemTitle, outcomeWords, problemWords } from "../words";
import { AddMenu } from "./add-menu";
import { useNewItemWords } from "./item-panel";
import type { FlowEditor } from "./use-flow-editor";

const INDENT = 20;
const MAX_INDENT_LEVELS = 6;

const SHAPE_ICONS: Record<Exclude<ItemKind, "step">, LucideIcon> = {
  choose: GitBranch,
  repeat: Repeat2,
  together: Columns2,
  "for-each": ListTree,
  end: Flag,
};

export function itemIcon(item: GraphItem): LucideIcon {
  if (item.kind !== "step") return SHAPE_ICONS[item.kind];
  if (item.doer.by === "you") return UserRound;
  return item.doer.by === "command" ? SquareTerminal : Bot;
}

function RowIcon({ icon: Icon, color }: { icon: LucideIcon; color: string }) {
  return <Icon size={16} color={color} />;
}
const ThemedRowIcon = withUnistyles(RowIcon);
const mutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

interface OutlineProps {
  editor: FlowEditor;
  graph: SavedGraph;
  profiles: readonly AgentProfile[] | null;
  problems: readonly FlowProblem[];
  readOnly: boolean;
  /** Places a proposal changed. */
  changed?: ReadonlySet<string>;
}

/** The flow as an outline. Each shape's items stand indented beneath it. */
export function FlowOutline({
  editor,
  graph,
  profiles,
  problems,
  readOnly,
  changed,
}: OutlineProps) {
  const rows = useMemo(() => outlineRows(graph), [graph]);
  const byPlace = useMemo(() => {
    const places = new Map<string | null, FlowProblem[]>();
    for (const problem of problems) {
      places.set(problem.place, [...(places.get(problem.place) ?? []), problem]);
    }
    return places;
  }, [problems]);
  return (
    <View testID="flow-outline">
      {rows.map((row) => (
        <OutlineLine
          key={row.place}
          row={row}
          editor={editor}
          graph={graph}
          profiles={profiles}
          problems={byPlace.get(row.place) ?? NO_PROBLEMS}
          readOnly={readOnly}
          changed={changed}
        />
      ))}
    </View>
  );
}

const NO_PROBLEMS: FlowProblem[] = [];

function OutlineLine({ row, ...rest }: OutlineProps & { row: OutlineRow }) {
  const indent = useMemo(
    () => ({ paddingLeft: Math.min(row.depth, MAX_INDENT_LEVELS) * INDENT }),
    [row.depth],
  );
  if (row.kind === "add") {
    return rest.readOnly ? null : (
      <View style={indent}>
        <AddRow {...rest} list={row.list} index={row.index} />
      </View>
    );
  }
  return (
    <View style={indent}>
      {row.kind === "item" ? (
        <ItemRow {...rest} item={row.item} path={row.path} />
      ) : (
        <BranchRow {...rest} branch={row.branch} name={row.name} path={row.path} />
      )}
    </View>
  );
}

function AddRow({ editor, graph, list, index }: OutlineProps & { list: FlowPath; index: number }) {
  const { t } = useTranslation();
  const words = useNewItemWords();
  const { edit } = editor;
  const add = useCallback(
    (kind: ItemKind) => edit(addItem(graph, list, index, kind, words)),
    [edit, graph, index, list, words],
  );
  return (
    <View style={styles.add}>
      <AddMenu onPick={add}>
        <DropdownTrigger size="sm" testID={`flow-add-${placeOf(list) || "root"}`}>
          {t("graphFlows.add")}
        </DropdownTrigger>
      </AddMenu>
    </View>
  );
}

/** The heading of a path or a side. Pressing it opens the shape it belongs to. */
function BranchRow({
  editor,
  branch,
  name,
  path,
  problems,
}: OutlineProps & { branch: "path" | "side"; name: string; path: FlowPath }) {
  const { t } = useTranslation();
  const { select } = editor;
  const open = useCallback(() => select(path.slice(0, -2)), [path, select]);
  const words = name || t("graphFlows.unnamed");
  return (
    <PressHighlight
      accessibilityRole="button"
      onPress={open}
      style={[styles.row, styles.rowHover]}
      highlightStyle={styles.pressed}
    >
      <View style={styles.grow}>
        <Text style={styles.branch}>
          {branch === "path" ? t("graphFlows.rows.path", { outcome: words }) : words}
        </Text>
        <Problems problems={problems} />
      </View>
    </PressHighlight>
  );
}

const SELECTED = { selected: true };
const NOT_SELECTED = { selected: false };

function ItemRow({
  editor,
  profiles,
  problems,
  changed,
  item,
  path,
}: OutlineProps & { item: GraphItem; path: FlowPath }) {
  const { t } = useTranslation();
  const { select, selected } = editor;
  const isSelected = samePath(selected, path);
  const toggle = useCallback(() => select(isSelected ? null : path), [isSelected, path, select]);
  const outcomes = item.kind === "step" ? outcomeWords(item, t) : "";
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityState={isSelected ? SELECTED : NOT_SELECTED}
      onPress={toggle}
      style={[styles.row, styles.rowHover, isSelected && styles.selected]}
      highlightStyle={styles.pressed}
      testID={`flow-item-${placeOf(path)}`}
    >
      <View style={styles.icon}>
        <ThemedRowIcon icon={itemIcon(item)} uniProps={mutedColor} />
      </View>
      <View style={styles.grow}>
        <Text style={styles.name}>{itemTitle(item, t)}</Text>
        <Text style={styles.detail} numberOfLines={1}>
          {itemDetail(item, profiles, t)}
        </Text>
        {outcomes ? <Text style={styles.detail}>{outcomes}</Text> : null}
        <Problems problems={problems} />
      </View>
      {changed?.has(placeOf(path)) ? (
        <StatusBadge label={t("graphFlows.changed")} variant="warning" size="xs" />
      ) : null}
      {item.kind === "step" && cannotRunYet(item) ? (
        <StatusBadge label={t("graphFlows.cannotRunYet")} size="xs" />
      ) : null}
    </PressHighlight>
  );
}

function Problems({ problems }: { problems: readonly FlowProblem[] }) {
  const { t } = useTranslation();
  return problems.map((problem) => (
    <Text key={`${problem.field}:${problem.reason}`} style={styles.problem}>
      {problemWords(problem, t)}
    </Text>
  ));
}

const styles = StyleSheet.create((theme) => ({
  row: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1.5],
    borderRadius: theme.borderRadius.lg,
  },
  rowHover: hoverStyle({ backgroundColor: theme.colors.interactionHighlight }),
  pressed: { backgroundColor: theme.colors.interactionHighlight },
  selected: { backgroundColor: theme.colors.surface2 },
  icon: { width: 20, alignItems: "center" },
  grow: { flex: 1, minWidth: 0 },
  name: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  branch: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  detail: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  problem: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
  add: {
    flexDirection: "row",
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
  },
}));
