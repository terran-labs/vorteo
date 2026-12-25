import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { AgentProfile } from "@/agent-profiles";
import { StatusMark } from "@/components/status-mark";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import { hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { placeOf, samePath, type FlowPath } from "../model/draft";
import type { SavedGraph } from "../model/engine";
import { itemDetail, itemTitle } from "../words";
import { layoutFlow, type DiagramBox, type DiagramLine } from "./diagram-layout";

/** How far a run has come at one place. A place that is left out has not started. */
export type PlaceState = "working" | "needs_input" | "done" | "stopped" | "failed";

export interface FlowDiagramProps {
  graph: SavedGraph;
  profiles: readonly AgentProfile[] | null;
  selected: FlowPath | null;
  onSelect: (path: FlowPath) => void;
  /** What is wrong, by place. It stands in for what the item says about itself. */
  marked?: ReadonlyMap<string, string>;
  /** Places to mark as changed, such as by a proposal. */
  changed?: ReadonlySet<string>;
  /** Where a run stands, by place. */
  states?: ReadonlyMap<string, PlaceState>;
}

/**
 * A flow as a drawing: steps from top to bottom, the paths of a Choose and the sides of a
 * Together side by side, and a line back to the top for what a Repeat goes round again on.
 */
export function FlowDiagram({
  graph,
  profiles,
  selected,
  onSelect,
  marked,
  changed,
  states,
}: FlowDiagramProps) {
  const diagram = useMemo(() => layoutFlow(graph), [graph]);
  const size = useMemo(
    () => ({ width: diagram.width, height: diagram.height }),
    [diagram.height, diagram.width],
  );
  const frames = diagram.boxes.filter((box) => box.look === "frame");
  const others = diagram.boxes.filter((box) => box.look !== "frame");
  const drawBox = (box: DiagramBox) => {
    const place = placeOf(box.path);
    return (
      <DiagramBoxView
        key={box.key}
        box={box}
        profiles={profiles}
        selected={samePath(selected, box.path)}
        problem={marked?.get(place)}
        changed={changed?.has(place) ?? false}
        state={states?.get(place)}
        onSelect={onSelect}
      />
    );
  };
  return (
    <ScrollView horizontal contentContainerStyle={scrollContent.content} testID="flow-diagram">
      <View style={size}>
        {frames.map(drawBox)}
        <View style={styles.lines}>
          <ThemedLines lines={diagram.lines} {...size} uniProps={lineColors} />
        </View>
        {others.map(drawBox)}
      </View>
    </ScrollView>
  );
}

// `contentContainerStyle` is not a style Unistyles follows, so it holds plain numbers only.
const scrollContent = {
  content: { flexGrow: 1, justifyContent: "center", padding: 16 } as const,
};

const lineColors = (theme: Theme) => ({
  flowColor: theme.colors.foregroundExtraMuted,
  backColor: theme.colors.accent,
});

function Lines({
  lines,
  width,
  height,
  flowColor,
  backColor,
}: {
  lines: readonly DiagramLine[];
  width: number;
  height: number;
  flowColor: string;
  backColor: string;
}) {
  return (
    <Svg width={width} height={height} aria-hidden>
      {lines.map((line) => {
        const d = lineShape(line);
        return (
          <Path
            key={d}
            d={d}
            stroke={line.back ? backColor : flowColor}
            strokeWidth={1.5}
            strokeDasharray={line.back ? "5 4" : undefined}
            fill="none"
          />
        );
      })}
    </Svg>
  );
}
const ThemedLines = withUnistyles(Lines);

const ARROW = 5;

/** The line, and an open arrowhead along its last stretch. */
function lineShape({ points, arrow }: DiagramLine): string {
  const path = points.map(([x, y], index) => `${index ? "L" : "M"}${x} ${y}`).join("");
  const end = points.at(-1);
  const before = points.at(-2);
  if (!arrow || !end || !before) return path;
  const [x, y] = end;
  const dx = Math.sign(x - before[0]);
  const dy = Math.sign(y - before[1]);
  // Across the line is (dy, dx), so this holds for the four directions the lines run in.
  const wing = (side: 1 | -1) =>
    `M${x - dx * ARROW + dy * ARROW * side} ${y - dy * ARROW + dx * ARROW * side}L${x} ${y}`;
  return path + wing(1) + wing(-1);
}

const SELECTED = { selected: true };
const NOT_SELECTED = { selected: false };

/** The state words of the app's shared status mark. */
const STATE_MARKS = {
  working: "running",
  needs_input: "needs_input",
  done: "done",
  stopped: "done",
  failed: "failed",
} as const;

interface BoxProps {
  box: DiagramBox;
  profiles: readonly AgentProfile[] | null;
  selected: boolean;
  problem: string | undefined;
  changed: boolean;
  state: PlaceState | undefined;
  onSelect: (path: FlowPath) => void;
}

function DiagramBoxView(props: BoxProps) {
  const { t } = useTranslation();
  const { box, problem, profiles, onSelect, selected, state } = props;
  const { item, look, x, y, width, height, path } = box;
  const press = useCallback(() => onSelect(path), [onSelect, path]);
  const title = look === "label" ? box.name || t("graphFlows.unnamed") : itemTitle(item, t);
  const says = look === "frame" || (look === "node" && item.kind === "step");
  const about = says ? itemDetail(item, profiles, t) : "";
  const detail = says && problem ? problem : about;
  // A name on a line belongs to its shape, which says what is wrong with it.
  const spoken = [title, about, look === "label" ? "" : problem].filter(Boolean).join(", ");
  const position = useMemo(
    () => ({ position: "absolute" as const, left: x, top: y, width, height }),
    [height, width, x, y],
  );
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={spoken}
      accessibilityState={selected ? SELECTED : NOT_SELECTED}
      onPress={press}
      style={[position, ...boxStyles(props)]}
      highlightStyle={styles.pressed}
      testID={`flow-box-${box.key}`}
    >
      {state && look === "node" ? (
        <StatusMark state={STATE_MARKS[state]} surface="surface1" />
      ) : null}
      <View style={look === "frame" ? styles.frameWords : styles.words}>
        <Text style={titleStyle(look)} numberOfLines={1}>
          {title}
        </Text>
        {detail ? (
          <Text style={problem ? styles.problem : styles.detail} numberOfLines={1}>
            {detail}
          </Text>
        ) : null}
      </View>
    </PressHighlight>
  );
}

function titleStyle(look: DiagramBox["look"]) {
  if (look === "label") return styles.labelText;
  return look === "frame" ? styles.frameTitle : styles.title;
}

/** A name on a line stays quiet; every other box shows a change, a problem and the selection. */
function boxStyles({ box, selected, problem, changed }: BoxProps) {
  if (box.look === "label") return [styles.label];
  return [
    styles[box.look],
    styles.hover,
    box.item.kind === "end" && styles.end,
    changed && styles.changed,
    problem !== undefined && styles.marked,
    selected && styles.selected,
  ];
}

const styles = StyleSheet.create((theme) => ({
  lines: { position: "absolute", left: 0, top: 0, pointerEvents: "none" },
  node: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface2,
  },
  pill: {
    justifyContent: "center",
    paddingHorizontal: theme.spacing[3],
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface1,
  },
  end: { borderRadius: theme.borderRadius.full, backgroundColor: theme.colors.surface3 },
  frame: {
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[2],
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.xl,
  },
  label: {
    justifyContent: "center",
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface1,
  },
  hover: hoverStyle({ borderColor: theme.colors.foregroundMuted }),
  pressed: { backgroundColor: theme.colors.interactionHighlight },
  changed: { borderColor: theme.colors.statusWarning, borderWidth: 2 },
  marked: { borderColor: theme.colors.statusDanger, borderWidth: 2 },
  selected: { borderColor: theme.colors.accent, borderWidth: 2 },
  words: { flex: 1, minWidth: 0 },
  frameWords: { flexDirection: "row", alignItems: "baseline", gap: theme.spacing[2] },
  title: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    textAlign: "left",
  },
  frameTitle: {
    flexShrink: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  labelText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
  detail: { flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  problem: { flexShrink: 1, color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
}));
