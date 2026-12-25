import { useIsFocused } from "expo-router/react-navigation";
import { MessageSquarePlus, SquareArrowOutUpRight } from "lucide-react-native";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useShallow } from "zustand/react/shallow";
import { Button } from "@/components/ui/button";
import type { SavedGraph } from "@/graph-flows/model/engine";
import { OptionalSectionBoundary } from "@/provider-usage/optional-section-boundary";
import { useSessionStore } from "@/stores/session-store";
import { toErrorMessage } from "@/utils/error-messages";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import type { ChatFlow } from "./brief";
import { FlowConversation } from "./conversation";
import {
  flowChange,
  flowContent,
  latestFlowSource,
  otherAgentWrote,
  readProposal,
  type FlowProposal,
} from "./proposal";
import { FlowChatStart } from "./start-box";
import type { FlowThread } from "./attempt";
import { sendFlowToThread, useFlowThread, useShownFlow } from "./use-flow-thread";

export interface FlowChatPanelProps {
  serverId: string;
  flow: ChatFlow;
  /** Puts a flow the agent wrote in the editor, as one change the owner can undo. */
  onOpenProposal: (graph: SavedGraph) => void;
}

/** A flow's chat: the thread this device started, its last proposal one press from the editor. */
export function FlowChatPanel({ serverId, flow, onOpenProposal }: FlowChatPanelProps) {
  const { t } = useTranslation();
  const { thread, remembered, lost, unsent, failed } = useFlowThread(serverId, flow.id);
  // The chat the owner is starting over from. Any other one shows as soon as it exists.
  const [replacing, setReplacing] = useState<string | null>(null);
  const startNew = useCallback(() => setReplacing(remembered), [remembered]);
  const backToThread = useCallback(() => setReplacing(null), []);
  const startingNew = Boolean(thread) && thread?.agentId === replacing;
  const shown = startingNew ? null : thread;

  let body = <Text style={styles.note}>{t("flowChat.loading")}</Text>;
  if (shown) {
    body = (
      <FlowThreadBody
        serverId={serverId}
        flow={flow}
        thread={shown}
        onOpenProposal={onOpenProposal}
      />
    );
  } else if (shown === null) {
    body = (
      <FlowChatStart
        key={flow.id}
        serverId={serverId}
        flow={flow}
        lost={lost}
        unsent={unsent}
        replaces={remembered}
      />
    );
  } else if (failed) {
    body = (
      <Text style={styles.note} accessibilityRole="alert">
        {t("flowChat.unreachable")}
      </Text>
    );
  }

  return (
    <View style={styles.panel} testID="flow-chat-panel">
      {startingNew ? (
        <View style={styles.header}>
          <Button variant="ghost" size="sm" onPress={backToThread}>
            {t("flowChat.back")}
          </Button>
        </View>
      ) : null}
      {shown ? <ThreadActions serverId={serverId} thread={shown} onStartNew={startNew} /> : null}
      {body}
    </View>
  );
}

function ThreadActions({
  serverId,
  thread,
  onStartNew,
}: {
  serverId: string;
  thread: FlowThread;
  onStartNew: () => void;
}) {
  const { t } = useTranslation();
  const { agentId, workspaceId } = thread;
  const openThread = useCallback(
    () => void navigateToAgent({ serverId, agentId, workspaceId }),
    [agentId, serverId, workspaceId],
  );
  return (
    <View style={styles.header}>
      <Button
        variant="ghost"
        size="sm"
        leftIcon={MessageSquarePlus}
        onPress={onStartNew}
        testID="flow-chat-new"
      >
        {t("flowChat.startNew")}
      </Button>
      <Button
        variant="ghost"
        size="sm"
        leftIcon={SquareArrowOutUpRight}
        onPress={openThread}
        testID="flow-chat-open-thread"
      >
        {t("flowChat.openThread")}
      </Button>
    </View>
  );
}

interface ThreadProposal {
  proposal: FlowProposal | null;
  otherAgent: boolean;
}

function useProposal(serverId: string, agentId: string, flowId: string): ThreadProposal {
  const [tail, head] = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      return [session?.agentStreamTail.get(agentId), session?.agentStreamHead.get(agentId)];
    }),
  );
  const source = useMemo(
    () => latestFlowSource(head ?? []) ?? latestFlowSource(tail ?? []),
    [head, tail],
  );
  const otherAgent = useMemo(
    () => otherAgentWrote(head ?? []) || otherAgentWrote(tail ?? []),
    [head, tail],
  );
  const text = source?.text ?? null;
  const savedVersion = source?.savedVersion ?? null;
  // Every streamed word makes new lists. The flow is read again only when its text changes.
  const proposal = useMemo(
    () => (text === null ? null : readProposal({ text, savedVersion }, flowId)),
    [flowId, savedVersion, text],
  );
  return { proposal, otherAgent };
}

function FlowThreadBody({
  serverId,
  flow,
  thread,
  onOpenProposal,
}: {
  serverId: string;
  flow: ChatFlow;
  thread: FlowThread;
  onOpenProposal: (graph: SavedGraph) => void;
}) {
  const active = useIsFocused();
  const { proposal, otherAgent } = useProposal(serverId, thread.agentId, flow.id);
  return (
    <>
      <FlowProposalBar
        flow={flow}
        proposal={proposal}
        otherAgent={otherAgent}
        onOpenProposal={onOpenProposal}
      />
      {/* The thread view is a large one; the flow stays usable if it ever fails to draw. */}
      <OptionalSectionBoundary name="FlowChat" key={thread.agentId}>
        <FlowConversation serverId={serverId} thread={thread} active={active} />
      </OptionalSectionBoundary>
      <ChangedFlowBar serverId={serverId} flow={flow} thread={thread} proposal={proposal} />
    </>
  );
}

function FlowProposalBar({
  flow,
  proposal,
  otherAgent,
  onOpenProposal,
}: {
  flow: ChatFlow;
  proposal: FlowProposal | null;
  otherAgent: boolean;
  onOpenProposal: (graph: SavedGraph) => void;
}) {
  const { t } = useTranslation();
  const graph = proposal?.kind === "flow" ? proposal.graph : null;
  const open = useCallback(() => {
    if (graph) onOpenProposal(graph);
  }, [graph, onOpenProposal]);
  const difference = useMemo(() => {
    if (!graph || flowContent(graph) === flowContent(flow.graph)) return null;
    const { added, removed, changed } = flowChange(flow.graph, graph);
    const parts = [
      ...(added.length ? [t("flowChat.added", { names: added.join(", ") })] : []),
      ...(changed.length ? [t("flowChat.changed", { names: changed.join(", ") })] : []),
      ...(removed.length ? [t("flowChat.removed", { names: removed.join(", ") })] : []),
    ];
    return parts.length ? parts.join(" ") : t("flowChat.reordered");
  }, [flow.graph, graph, t]);

  if (!proposal) return null;
  if (proposal.kind === "unreadable") {
    return (
      <View style={styles.bar}>
        <Text style={styles.detail}>{t("flowChat.unreadable")}</Text>
      </View>
    );
  }
  const { savedVersion } = proposal;
  if (difference === null && savedVersion === null) return null;
  return (
    <View style={styles.bar} testID="flow-chat-proposal">
      <Text style={styles.barTitle}>
        {savedVersion === null
          ? t("flowChat.proposed")
          : t("flowChat.saved", { version: savedVersion })}
      </Text>
      {/* Goes when the Host can list its saved flows and the page shows them by itself. */}
      {savedVersion === null ? null : (
        <Text style={styles.detail}>{t("flowChat.savedNotListed")}</Text>
      )}
      {difference === null ? (
        <Text style={styles.detail}>{t("flowChat.sameAsPage")}</Text>
      ) : (
        <>
          <Text style={styles.detail} numberOfLines={3}>
            {difference}
          </Text>
          {otherAgent ? (
            <Text style={styles.detail} testID="flow-chat-other-agent">
              {t("flowChat.otherAgent")}
            </Text>
          ) : null}
          <Button size="sm" onPress={open} style={styles.barAction} testID="flow-chat-open-flow">
            {t("flowChat.openInEditor")}
          </Button>
        </>
      )}
    </View>
  );
}

/** Offers the owner's own changes to the agent, which cannot see the page. */
function ChangedFlowBar({
  serverId,
  flow,
  thread,
  proposal,
}: {
  serverId: string;
  flow: ChatFlow;
  thread: FlowThread;
  proposal: FlowProposal | null;
}) {
  const { t } = useTranslation();
  const { agentId } = thread;
  const shown = useShownFlow(agentId);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = useMemo(() => flowContent(flow.graph), [flow.graph]);
  const proposed = useMemo(
    () => (proposal?.kind === "flow" ? flowContent(proposal.graph) : null),
    [proposal],
  );
  const send = useCallback(async () => {
    setSending(true);
    setError(null);
    try {
      await sendFlowToThread({
        serverId,
        agentId,
        flow,
        words: {
          message: t("flowChat.updateMessage"),
          attachment: t("flowChat.attachment"),
          disconnected: t("flowChat.disconnected"),
        },
      });
    } catch (reason) {
      setError(toErrorMessage(reason));
    } finally {
      setSending(false);
    }
  }, [agentId, flow, serverId, t]);
  const press = useCallback(() => void send(), [send]);

  if (shown === undefined || current === shown || current === proposed) return null;
  return (
    <View style={styles.footer} testID="flow-chat-changed">
      <Text style={styles.footerText}>{error ?? t("flowChat.pageChanged")}</Text>
      <Button variant="outline" size="sm" onPress={press} loading={sending} disabled={sending}>
        {t("flowChat.sendFlow")}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  panel: { flex: 1, minHeight: 0 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: 44,
    paddingHorizontal: theme.spacing[1],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  note: {
    padding: theme.spacing[3],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  bar: {
    gap: theme.spacing[1],
    padding: theme.spacing[3],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  },
  barTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  barAction: { alignSelf: "flex-start", marginTop: theme.spacing[1] },
  detail: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.4),
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.border,
  },
  footerText: { flex: 1, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
