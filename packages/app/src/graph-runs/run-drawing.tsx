import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ChevronDown, ChevronRight, ChevronUp, Flag } from "lucide-react-native";
import type { GraphRunDetail, GraphRunNode } from "@getpaseo/protocol/graph-runs";
import { useAgentProfiles } from "@/agent-profiles";
import { StatusMark } from "@/components/status-mark";
import { PressHighlight } from "@/components/ui/press-highlight";
import { hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { runTree, stepMark, type GraphRunTreeNode } from "./model";
import { openRunQuestion } from "./open-question";
import {
  branchStateWords,
  doerWords,
  groupWords,
  stepStateWords,
  type NamedProfile,
} from "./words";

const mutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronUp = withUnistyles(ChevronUp);
const ThemedFlag = withUnistyles(Flag);

/** The groups that stand side by side in a shape. Their heading is quieter than the shape's. */
const BRANCHES: ReadonlySet<string> = new Set(["path", "side", "entry"]);

/** A step that opens a thread has the rest of its words there. */
const TEXT_LINES = 4;

interface RunPlace {
  serverId: string;
  /** The thread the run asks its questions in. */
  askedIn: string | undefined;
  /** The Host's profiles, which a step names by id. */
  profiles: readonly NamedProfile[];
}

const NO_PROFILES: readonly NamedProfile[] = [];

/** The steps of a run from top to bottom, with every shape drawn as a group around its own. */
export function GraphRunDrawing({ serverId, run }: { serverId: string; run: GraphRunDetail }) {
  const items = useMemo(() => runTree(run.nodes), [run.nodes]);
  const profiles = useAgentProfiles(serverId).profiles ?? NO_PROFILES;
  const place = useMemo(
    () => ({ serverId, askedIn: run.startedByAgentId, profiles }),
    [profiles, run.startedByAgentId, serverId],
  );
  return (
    <View style={styles.items} testID="graph-run-drawing">
      <DrawingItems items={items} place={place} />
    </View>
  );
}

function DrawingItems({ items, place }: { items: readonly GraphRunTreeNode[]; place: RunPlace }) {
  return items.map((item) => {
    const { node } = item;
    if (node.kind === "step") return <StepRow key={node.id} node={node} place={place} />;
    if (node.kind === "end") return <EndRow key={node.id} node={node} />;
    return <Group key={node.id} item={item} place={place} />;
  });
}

function Group({ item, place }: { item: GraphRunTreeNode; place: RunPlace }) {
  const { t } = useTranslation();
  const { node, children } = item;
  const isBranch = BRANCHES.has(node.kind);
  const passedBy = node.taken === false || node.state === "skipped";
  const state = isBranch ? branchStateWords(node, t) : "";
  return (
    <View
      style={[isBranch ? styles.branch : styles.shape, passedBy && styles.passedBy]}
      testID={`graph-run-group-${node.id}`}
    >
      <View style={styles.groupHeading}>
        <Text style={isBranch ? styles.branchTitle : styles.shapeTitle}>{groupWords(node, t)}</Text>
        {state ? <Text style={styles.state}>{state}</Text> : null}
      </View>
      {node.needsInput ? <QuestionRow node={node} place={place} /> : null}
      <DrawingItems items={children} place={place} />
    </View>
  );
}

/** A group that waits for the owner, such as a Repeat that ran out of tries. */
function QuestionRow({ node, place }: { node: GraphRunNode; place: RunPlace }) {
  const { t } = useTranslation();
  const { askedIn, serverId } = place;
  const { questionId } = node;
  const open = useCallback(() => {
    if (askedIn) openRunQuestion({ serverId, agentId: askedIn, questionId });
  }, [askedIn, questionId, serverId]);
  return (
    <PressHighlight
      accessibilityRole="button"
      disabled={!askedIn}
      onPress={open}
      style={[styles.row, styles.rowHover]}
      highlightStyle={styles.pressed}
      testID={`graph-run-question-${node.id}`}
    >
      <View style={styles.mark}>
        <StatusMark state="needs_input" surface="surface0" />
      </View>
      <Text style={[styles.name, styles.grow]}>{t("graphRuns.openQuestion")}</Text>
      <ThemedChevronRight size={16} uniProps={mutedColor} />
    </PressHighlight>
  );
}

function EndRow({ node }: { node: GraphRunNode }) {
  const { t } = useTranslation();
  return (
    <View style={styles.row}>
      <View style={styles.mark}>
        <ThemedFlag size={12} uniProps={mutedColor} />
      </View>
      <Text style={styles.detail}>{t("graphRuns.group.end", { name: node.name ?? "" })}</Text>
    </View>
  );
}

type StepPress = { kind: "question" } | { kind: "thread"; threadId: string } | { kind: "text" };

/** What a press on a step opens: what waits for the owner comes first, then its thread. */
function stepPress(node: GraphRunNode, place: RunPlace): StepPress | null {
  if (node.needsInput && place.askedIn) return { kind: "question" };
  if (node.threadId) return { kind: "thread", threadId: node.threadId };
  return node.resultText ? { kind: "text" } : null;
}

function StepRow({ node, place }: { node: GraphRunNode; place: RunPlace }) {
  const { t } = useTranslation();
  const { questionId, resultText } = node;
  const { askedIn, serverId } = place;
  const press = stepPress(node, place);
  const pressKind = press?.kind ?? null;
  const threadId = press?.kind === "thread" ? press.threadId : null;
  const [toggled, setToggled] = useState(false);
  // What a failed step said is open until it is closed; a check's output waits to be asked for.
  const textOpen = toggled !== (node.state === "failed");
  const open = useCallback(() => {
    if (pressKind === "question" && askedIn) {
      openRunQuestion({ serverId, agentId: askedIn, questionId });
    } else if (threadId !== null) navigateToAgent({ serverId, agentId: threadId });
    else if (pressKind === "text") setToggled((before) => !before);
  }, [askedIn, pressKind, questionId, serverId, threadId]);
  const mark = stepMark(node);
  const state = stepStateWords(node, t);
  const doer = doerWords(node.doer, place.profiles, t);
  const name = node.name ?? "";
  const showsText = Boolean(resultText) && (pressKind !== "text" || textOpen);
  return (
    <View testID={`graph-run-step-${node.id}`}>
      <PressHighlight
        accessibilityRole={press ? "button" : undefined}
        accessibilityLabel={[name, doer, state].filter(Boolean).join(", ")}
        aria-expanded={pressKind === "text" ? textOpen : undefined}
        disabled={!press}
        onPress={open}
        style={[styles.row, press !== null && styles.rowHover]}
        highlightStyle={styles.pressed}
      >
        <View style={styles.mark}>
          {mark ? <StatusMark state={mark} surface="surface0" /> : <View style={styles.ahead} />}
        </View>
        <View style={styles.grow}>
          <Text style={styles.name}>{name}</Text>
          {doer ? (
            <Text style={styles.detail} numberOfLines={2}>
              {doer}
            </Text>
          ) : null}
        </View>
        <Text
          style={[
            styles.state,
            mark === "needs_input" && styles.stateNeedsInput,
            mark === "failed" && styles.stateFailed,
          ]}
        >
          {state}
        </Text>
        <View style={styles.chevron}>
          <StepChevron kind={pressKind} open={textOpen} />
        </View>
      </PressHighlight>
      {showsText ? (
        <Text
          style={styles.text}
          selectable
          numberOfLines={pressKind === "text" ? undefined : TEXT_LINES}
          testID={`graph-run-text-${node.id}`}
        >
          {resultText}
        </Text>
      ) : null}
    </View>
  );
}

function StepChevron({ kind, open }: { kind: StepPress["kind"] | null; open: boolean }) {
  if (kind === null) return null;
  if (kind !== "text") return <ThemedChevronRight size={16} uniProps={mutedColor} />;
  const Caret = open ? ThemedChevronUp : ThemedChevronDown;
  return <Caret size={16} uniProps={mutedColor} />;
}

const styles = StyleSheet.create((theme) => ({
  items: { gap: theme.spacing[1] },
  shape: {
    gap: theme.spacing[1],
    padding: theme.spacing[2],
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
  },
  branch: {
    gap: theme.spacing[1],
    marginTop: theme.spacing[1],
    paddingLeft: theme.spacing[2],
    borderLeftWidth: 1,
    borderLeftColor: theme.colors.border,
  },
  passedBy: { opacity: theme.opacity[50] },
  groupHeading: {
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
  },
  shapeTitle: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  branchTitle: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  row: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  rowHover: hoverStyle({ backgroundColor: theme.colors.interactionHighlight }),
  pressed: { backgroundColor: theme.colors.interactionHighlight },
  mark: { width: 16, alignItems: "center", justifyContent: "center" },
  // A step the run has not come to: an empty ring where its mark will be.
  ahead: {
    width: 8,
    height: 8,
    borderWidth: 1,
    borderColor: theme.colors.foregroundExtraMuted,
    borderRadius: theme.borderRadius.full,
  },
  grow: { flex: 1, minWidth: 0 },
  name: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  detail: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  state: {
    flexShrink: 0,
    maxWidth: "45%",
    textAlign: "right",
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  stateNeedsInput: { color: theme.colors.statusWarning },
  stateFailed: { color: theme.colors.statusDanger },
  // Kept on every row, so the states line up whether or not a row opens something.
  chevron: { width: 16 },
  text: {
    marginLeft: 16 + theme.spacing[2] * 2,
    marginRight: theme.spacing[2],
    marginBottom: theme.spacing[2],
    padding: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface1,
    color: theme.colors.foregroundMuted,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
  },
}));
