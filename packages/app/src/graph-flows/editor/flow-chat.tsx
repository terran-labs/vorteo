import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useToast } from "@/contexts/toast-api-context";
import { FlowChatPanel } from "../chat/panel";
import { changedPlaces } from "../model/draft";
import type { SavedGraph } from "../model/engine";
import { useFlowKeeper, useFlowStore } from "../use-flows";
import { notReadWords } from "../words";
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
  /** With a version, it opens what is saved under that number, not the flow the chat wrote. */
  open(graph: SavedGraph, savedVersion: number | null): void;
  clear(): void;
}

const NOTHING_CHANGED: ReadonlySet<string> = new Set();

/** Puts a flow from the chat in the editor, as one step to undo, and marks what it changed. */
export function useProposalMarks(
  serverId: string,
  editor: FlowEditor,
  onOpened: () => void,
): FlowProposalMarks {
  const { t } = useTranslation();
  const toast = useToast();
  const store = useFlowStore(serverId);
  const { graph, replace, saved, take } = editor;
  const [mark, setMark] = useState<{ before: SavedGraph; saved: SavedGraph | null } | null>(null);
  // An undo makes the two flows equal again and a save makes another version the saved one, so the
  // marks go by themselves.
  const changed = useMemo(
    () => (mark && mark.saved === saved ? changedPlaces(mark.before, graph) : NOTHING_CHANGED),
    [graph, mark, saved],
  );
  const openSaved = useCallback(
    async (version: number) => {
      try {
        const found = await store.get(graph.id, version);
        if (!found) throw new Error(t("graphFlows.notes.noSuchVersion", { version }));
        setMark({ before: graph, saved: found });
        take(found);
        onOpened();
      } catch (error) {
        toast.error(notReadWords(error instanceof Error ? error : new Error(String(error)), t));
      }
    },
    [graph, onOpened, store, t, take, toast],
  );
  const open = useCallback(
    (proposal: SavedGraph, savedVersion: number | null) => {
      if (savedVersion !== null && store.keeper === "host") {
        void openSaved(savedVersion);
        return;
      }
      setMark({ before: graph, saved });
      replace(proposal);
      onOpened();
    },
    [graph, onOpened, openSaved, replace, saved, store.keeper],
  );
  const clear = useCallback(() => setMark(null), []);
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
  onOpenProposal: FlowProposalMarks["open"];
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
  const onHost = useFlowKeeper(serverId) === "host";
  const { basedOn, changed, graph } = editor;
  const flow = useMemo(
    () => ({
      id: graph.id,
      name: graph.name || t("graphFlows.unnamed"),
      graph,
      // Without changes the page shows the version it started from, until it has read a newer one.
      version: changed ? newest : basedOn,
      basedOn,
      hasDraft: changed,
      onHost,
    }),
    [basedOn, changed, graph, newest, onHost, t],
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
