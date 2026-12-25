import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { FlowChatPanel } from "../chat/panel";
import { changedPlaces } from "../model/draft";
import type { SavedGraph } from "../model/engine";
import type { FlowEditor } from "./use-flow-editor";

/** What stands beside the flow on a wide window, or in its place on a phone. */
export type FlowPane = "flow" | "chat";

/** Which pane shows. Picking an item in the flow brings its fields back in front of the chat. */
export function useFlowPane({ selected }: FlowEditor) {
  const [pane, setPane] = useState<FlowPane>("flow");
  const [seen, setSeen] = useState(selected);
  if (selected !== seen) {
    setSeen(selected);
    if (selected) setPane("flow");
  }
  return [pane, setPane] as const;
}

export function PaneSwitch({
  pane,
  onChange,
  compact,
}: {
  pane: FlowPane;
  onChange: (pane: FlowPane) => void;
  compact: boolean;
}) {
  const { t } = useTranslation();
  const options = useMemo(
    () => [
      {
        value: "flow" as const,
        label: t(compact ? "graphFlows.flow" : "graphFlows.details"),
        testID: "flow-pane-flow",
      },
      { value: "chat" as const, label: t("graphFlows.chat"), testID: "flow-pane-chat" },
    ],
    [compact, t],
  );
  return <SegmentedControl options={options} value={pane} onValueChange={onChange} size="sm" />;
}

export interface FlowProposalMarks {
  changed: ReadonlySet<string>;
  open(graph: SavedGraph): void;
  clear(): void;
}

const NOTHING_CHANGED: ReadonlySet<string> = new Set();

/** Puts a flow from the chat in the editor, as one step to undo, and marks what it changed. */
export function useProposalMarks(editor: FlowEditor, onOpened: () => void): FlowProposalMarks {
  const { changed: unsaved, graph, replace } = editor;
  const [before, setBefore] = useState<SavedGraph | null>(null);
  // An undo makes the two flows equal again and a save ends the draft, so the marks go by themselves.
  const changed = useMemo(
    () => (before && unsaved ? changedPlaces(before, graph) : NOTHING_CHANGED),
    [before, graph, unsaved],
  );
  const open = useCallback(
    (proposal: SavedGraph) => {
      setBefore(graph);
      replace(proposal);
      onOpened();
    },
    [graph, onOpened, replace],
  );
  const clear = useCallback(() => setBefore(null), []);
  return useMemo(() => ({ changed, open, clear }), [changed, clear, open]);
}

export function ProposalNotice({ marks }: { marks: FlowProposalMarks }) {
  const { t } = useTranslation();
  if (!marks.changed.size) return null;
  return (
    <View style={styles.notice} testID="flow-proposal-notice">
      <Text style={styles.text}>{t("graphFlows.notes.proposed")}</Text>
      <Button size="sm" variant="ghost" onPress={marks.clear}>
        {t("graphFlows.actions.clearMarks")}
      </Button>
    </View>
  );
}

interface FlowChatProps {
  serverId: string;
  editor: FlowEditor;
  newest: number | null;
  onOpenProposal: (graph: SavedGraph) => void;
}

/**
 * The flow's chat. It sends the flow being edited, so it is off while an older version is on
 * screen: an agent would otherwise answer about a flow the owner is not looking at.
 */
export function FlowChat({
  viewing,
  onView,
  ...chat
}: FlowChatProps & { viewing: number | null; onView: (version: number | null) => void }) {
  const { t } = useTranslation();
  const toNewest = useCallback(() => onView(null), [onView]);
  if (viewing === null) return <EditedFlowChat {...chat} />;
  return (
    <View style={styles.off} testID="flow-chat-off">
      <Text style={styles.text}>{t("graphFlows.notes.chatOff", { version: viewing })}</Text>
      <Button size="sm" variant="secondary" onPress={toNewest}>
        {t("graphFlows.actions.toNewest")}
      </Button>
    </View>
  );
}

/** It fills its parent and scrolls by itself, so no scroll view may hold it. */
function EditedFlowChat({ serverId, editor, newest, onOpenProposal }: FlowChatProps) {
  const { t } = useTranslation();
  const { changed, graph } = editor;
  const flow = useMemo(
    () => ({
      id: graph.id,
      name: graph.name || t("graphFlows.unnamed"),
      graph,
      version: newest,
      hasDraft: changed,
    }),
    [changed, graph, newest, t],
  );
  return <FlowChatPanel serverId={serverId} flow={flow} onOpenProposal={onOpenProposal} />;
}

const styles = StyleSheet.create((theme) => ({
  off: { alignItems: "flex-start", gap: theme.spacing[3], padding: theme.spacing[4] },
  notice: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
    marginBottom: theme.spacing[4],
  },
  text: { flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
