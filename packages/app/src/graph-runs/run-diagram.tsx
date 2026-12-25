import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { GraphRunDetail, GraphRunNode } from "@getpaseo/protocol/graph-runs";
import { SettingsCard } from "@/components/settings";
import { StatusMark } from "@/components/status-mark";
import { PressHighlight } from "@/components/ui/press-highlight";
import { DiagramCanvas, FAINT, diagramStyles, useBoxPosition } from "@/graph-flows/editor/diagram";
import {
  NODE,
  layoutFlow,
  type Diagram,
  type DiagramBox,
  type DiagramEntry,
} from "@/graph-flows/editor/diagram-layout";
import { useFlowKeeper, useFlowVersion } from "@/graph-flows/use-flows";
import { endReached, passedByOf, stepInView, stepMark } from "./model";
import { StepRow } from "./run-drawing";
import { openStep, stepPress, useRunPlace, type RunPlace } from "./step-press";
import { branchStateWords, doerWords, groupWords, stepStateWords } from "./words";

/** A step's name, who does it and how it stands, one below another. */
const STEP_HEIGHT = 74;

/** What a run went through in each For each. Until its list is known that is one, without a name. */
function entriesOf(nodes: readonly GraphRunNode[]): Map<string, DiagramEntry[]> {
  const entries = new Map<string, DiagramEntry[]>();
  for (const { id, kind, name, parentId } of nodes) {
    if (kind === "for-each") entries.set(id, []);
    if (kind === "entry") entries.get(parentId ?? "")?.push({ place: id, name });
  }
  return entries;
}

/**
 * The drawing of the flow a run follows, in the version it was started with. Null while that is on
 * its way or when it cannot be had: an older Host, or a flow that is damaged or gone. Also null
 * when the Host names a place the drawing does not have, so nothing it sent goes missing.
 */
export function useRunDiagram(serverId: string, run: GraphRunDetail): Diagram | null {
  const { graphId, graphVersion, nodes } = run;
  const onHost = useFlowKeeper(serverId) === "host" && graphId !== undefined;
  const { data: graph } = useFlowVersion(
    serverId,
    graphId ?? "",
    onHost ? (graphVersion ?? null) : null,
  );
  return useMemo(() => {
    if (!graph || nodes.length === 0) return null;
    const diagram = layoutFlow(graph, {
      stepHeight: STEP_HEIGHT,
      labelWidth: NODE.width,
      entries: entriesOf(nodes),
    });
    const places = new Set(diagram.boxes.map(({ place }) => place));
    return nodes.every(({ id }) => places.has(id)) ? diagram : null;
  }, [graph, nodes]);
}

/** A run on the drawing of its flow. What a step said is below it, when nothing else shows it. */
export function GraphRunDiagram({
  serverId,
  run,
  diagram,
}: {
  serverId: string;
  run: GraphRunDetail;
  diagram: Diagram;
}) {
  const { nodes } = run;
  const place = useRunPlace(serverId, run);
  const [picked, setPicked] = useState<string | null>(null);
  const byPlace = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const passedBy = useMemo(() => passedByOf(nodes), [nodes]);
  const end = useMemo(() => endReached(run, passedBy), [passedBy, run]);
  const press = useCallback(
    (node: GraphRunNode) => {
      if (!openStep(node, place)) setPicked((before) => (before === node.id ? null : node.id));
    },
    [place],
  );
  const drawBox = useCallback(
    (box: DiagramBox) => {
      const node = byPlace.get(box.place);
      if (!node) return null;
      return (
        <RunBox
          key={box.key}
          box={box}
          node={node}
          place={place}
          faint={passedBy(box.place)}
          picked={picked === box.place}
          reached={end === box.place}
          failed={run.endKind === "failed"}
          onPress={press}
        />
      );
    },
    [byPlace, end, passedBy, picked, place, press, run.endKind],
  );
  const said = nodes.filter(
    ({ id, resultText, state }) => resultText && (state === "failed" || id === picked),
  );
  return (
    <View style={styles.page}>
      <SettingsCard>
        <DiagramCanvas
          diagram={diagram}
          drawBox={drawBox}
          isFaint={passedBy}
          openAt={stepInView(nodes)}
          testID="graph-run-diagram"
        />
      </SettingsCard>
      {said.map((node) => (
        <StepRow key={node.id} node={node} place={place} askedFor={node.id === picked} />
      ))}
    </View>
  );
}

interface RunBoxProps {
  box: DiagramBox;
  node: GraphRunNode;
  place: RunPlace;
  /** The run passed it by. */
  faint: boolean;
  /** Its text is shown below the drawing. */
  picked: boolean;
  /** The end the run came to, and whether that end is a failure. */
  reached: boolean;
  failed: boolean;
  onPress: (node: GraphRunNode) => void;
}

function RunBox(props: RunBoxProps) {
  const { box, node, reached, failed } = props;
  const { t } = useTranslation();
  if (node.kind === "step") return <StepBox {...props} />;
  if (box.look === "label") {
    const state = branchStateWords(node, t);
    const name = node.name || groupWords(node, t);
    return (
      <Frame {...props} spoken={[name, state]}>
        <Text style={diagramStyles.labelText} numberOfLines={1}>
          <Text style={node.taken && styles.taken}>{name}</Text>
          {state ? ` · ${state}` : null}
        </Text>
      </Frame>
    );
  }
  if (node.kind === "end") {
    const name = node.name || t("graphFlows.unnamed");
    return (
      <Frame {...props} spoken={[name, reached ? t("graphRuns.state.ended") : ""]}>
        {reached ? <StatusMark state={failed ? "failed" : "done"} surface="surface2" /> : null}
        <Text style={diagramStyles.title} numberOfLines={1}>
          {name}
        </Text>
      </Frame>
    );
  }
  const title = groupWords(node, t);
  const state = node.needsInput ? t("graphRuns.state.needsInput") : "";
  return (
    <Frame {...props} spoken={[title, state]}>
      <View style={styles.heading}>
        <Text style={diagramStyles.title} numberOfLines={1}>
          {title}
        </Text>
        {node.needsInput ? <StatusMark state="needs_input" surface="surface1" /> : null}
        {state ? <Text style={[styles.state, styles.needsInput]}>{state}</Text> : null}
      </View>
    </Frame>
  );
}

function StepBox(props: RunBoxProps) {
  const { t } = useTranslation();
  const { node, place } = props;
  const mark = stepMark(node);
  const name = node.name || t("graphFlows.unnamed");
  const doer = doerWords(node.doer, place.profiles, t);
  const state = stepStateWords(node, t);
  const times = (node.attempt ?? 1) > 1 ? node.attempt : undefined;
  const spokenTimes = times ? t("graphFlows.run.timesStarted", { number: times }) : "";
  return (
    <Frame {...props} spoken={[name, doer, state, spokenTimes]}>
      <View style={styles.mark}>
        {mark ? <StatusMark state={mark} surface="surface2" /> : <View style={styles.ahead} />}
      </View>
      <View style={diagramStyles.words}>
        <Text style={[diagramStyles.title, !mark && styles.titleAhead]} numberOfLines={1}>
          {name}
        </Text>
        <Text style={diagramStyles.detail} numberOfLines={1}>
          {doer}
        </Text>
        <Text
          style={[
            styles.state,
            mark === "needs_input" && styles.needsInput,
            mark === "failed" && styles.failed,
          ]}
          numberOfLines={1}
        >
          {times ? `${state} ×${times}` : state}
        </Text>
      </View>
    </Frame>
  );
}

/** A box in its place: a button when there is something behind it. */
function Frame({
  box,
  node,
  place,
  faint,
  picked,
  onPress,
  spoken,
  children,
}: RunBoxProps & { spoken: readonly string[]; children: ReactNode }) {
  const position = useBoxPosition(box);
  const press = useCallback(() => onPress(node), [node, onPress]);
  const kind = stepPress(node, place)?.kind;
  const mark = stepMark(node);
  // What a failed step said is below the drawing already.
  const opens = kind !== undefined && !(kind === "text" && node.state === "failed");
  return (
    <PressHighlight
      accessibilityRole={opens ? "button" : undefined}
      accessibilityLabel={spoken.filter(Boolean).join(", ")}
      aria-expanded={kind === "text" && opens ? picked : undefined}
      disabled={!opens}
      onPress={press}
      style={[
        position,
        diagramStyles[box.look],
        node.kind === "end" && diagramStyles.end,
        mark === "running" && styles.borderWorking,
        mark === "needs_input" && styles.borderNeedsInput,
        mark === "failed" && styles.borderFailed,
        opens && diagramStyles.hover,
        picked && diagramStyles.selected,
        faint && styles.faint,
      ]}
      highlightStyle={diagramStyles.pressed}
      testID={`graph-run-box-${box.key}`}
    >
      {children}
    </PressHighlight>
  );
}

const styles = StyleSheet.create((theme) => ({
  page: { gap: theme.spacing[2] },
  heading: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  mark: { width: 16, alignItems: "center", justifyContent: "center" },
  // A step the run has not come to: an empty ring where its mark will be.
  ahead: {
    width: 8,
    height: 8,
    borderWidth: 1,
    borderColor: theme.colors.foregroundExtraMuted,
    borderRadius: theme.borderRadius.full,
  },
  titleAhead: { color: theme.colors.foregroundMuted },
  borderWorking: { borderColor: theme.colors.foregroundMuted },
  borderNeedsInput: { borderColor: theme.colors.statusWarning },
  borderFailed: { borderColor: theme.colors.statusDanger },
  state: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  needsInput: { color: theme.colors.statusWarning },
  failed: { color: theme.colors.statusDanger },
  taken: { color: theme.colors.foreground, fontWeight: theme.fontWeight.medium },
  faint: { opacity: FAINT },
}));
