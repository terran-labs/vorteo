import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ComposerEditingScope } from "@/composer/editing-session";
import { DiffDocumentWorkspaceCacheProvider } from "@/git/diff-document/workspace-cache";
import { AgentConversationPanel } from "@/panels/agent-panel";
import {
  createPaneFocusContextValue,
  PaneFocusProvider,
  PaneProvider,
  type PaneContextValue,
} from "@/panels/pane-context";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { SheetPaneHostProvider, type SheetPaneHost } from "@/screens/workspace/sheet-pane";
import { buildWorkspacePaneContentModel } from "@/screens/workspace/workspace-pane-content";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import type { WorkspaceFileOpenRequest } from "@/workspace/file-open";
import { WorkspaceFocusProvider } from "@/workspace/focus";
import { buildWorkspaceTabPersistenceKey, type WorkspaceTabTarget } from "@/workspace-tabs/model";
import type { FlowThread } from "./use-flow-thread";

const nothing = () => undefined;

/** Loads the thread's messages and keeps them live, as a workspace does for the tabs it shows. */
function useThreadInView(serverId: string, agentId: string) {
  const sourceId = `flow-chat:${useId()}`;
  const timeline = useSessionStore((state) => state.sessions[serverId]?.viewedTimelineSync ?? null);
  useEffect(() => {
    void getHostRuntimeStore().prepareAgentTimeline(serverId, agentId).catch(nothing);
  }, [agentId, serverId]);
  useLayoutEffect(() => {
    if (!timeline) return;
    timeline.replaceVisibleAgentIds(sourceId, [agentId]);
    return () => timeline.replaceVisibleAgentIds(sourceId, []);
  }, [agentId, sourceId, timeline]);
}

/** What the thread view expects of the workspace screen it normally sits in. */
function WorkspaceAround({ sheets, children }: { sheets: SheetPaneHost; children: ReactNode }) {
  // Its cards open as panels, which the workspace screen registers when it first shows.
  useState(ensurePanelsRegistered);
  return (
    <WorkspaceFocusProvider workspaceKey={sheets.workspaceKey}>
      <DiffDocumentWorkspaceCacheProvider>
        <SheetPaneHostProvider value={sheets}>{children}</SheetPaneHostProvider>
      </DiffDocumentWorkspaceCacheProvider>
    </WorkspaceFocusProvider>
  );
}

/** The app's own thread view, message box included. Links leave for the thread's workspace. */
export function FlowConversation({
  serverId,
  thread,
  active,
}: {
  serverId: string;
  thread: FlowThread;
  active: boolean;
}) {
  const { agentId, workspaceId } = thread;
  useThreadInView(serverId, agentId);
  // The page's editor has its own shortcuts and fields, so the chat takes them only once used.
  const [used, setUsed] = useState(false);
  const use = useCallback(() => setUsed(true), []);

  const pane = useMemo<PaneContextValue>(() => {
    const open = (target: WorkspaceTabTarget) => {
      navigateToWorkspace({ serverId, workspaceId, target });
    };
    return {
      serverId,
      workspaceId,
      host: "main",
      tabId: `flow-chat:${agentId}`,
      target: { kind: "agent", agentId },
      openTab: open,
      openPreferredTarget: open,
      closeCurrentTab: nothing,
      retargetCurrentTab: open,
      setCurrentTabState: nothing,
      openFileInWorkspace: ({ location }: WorkspaceFileOpenRequest) =>
        open({ kind: "file", ...location }),
      openImportSheet: nothing,
    };
  }, [agentId, serverId, workspaceId]);
  // A phone shows a thread's cards in sheets, which ask the workspace around them for a panel.
  const sheets = useMemo<SheetPaneHost>(
    () => ({
      workspaceKey: buildWorkspaceTabPersistenceKey({ serverId, workspaceId }) ?? workspaceId,
      serverId,
      workspaceId,
      isWorkspaceFocused: active,
      buildContent: (tab, closeCurrentTab) =>
        buildWorkspacePaneContentModel({
          tab,
          normalizedServerId: serverId,
          normalizedWorkspaceId: workspaceId,
          host: "sheet",
          onOpenTab: pane.openTab,
          onOpenPreferredTarget: pane.openPreferredTarget,
          onCloseCurrentTab: closeCurrentTab,
          onRetargetCurrentTab: pane.retargetCurrentTab,
          onSetCurrentTabState: nothing,
          onOpenWorkspaceFile: pane.openFileInWorkspace,
          onOpenImportSheet: nothing,
        }),
    }),
    [active, pane, serverId, workspaceId],
  );
  const focus = useMemo(
    () =>
      createPaneFocusContextValue({
        isWorkspaceFocused: active,
        isPaneFocused: used,
        onFocusPane: use,
      }),
    [active, use, used],
  );

  return (
    <View style={styles.conversation} onPointerDown={use} testID="flow-chat-conversation">
      <WorkspaceAround sheets={sheets}>
        <PaneProvider value={pane}>
          <PaneFocusProvider value={focus}>
            <ComposerEditingScope tabId={pane.tabId} targetKey={agentId}>
              <AgentConversationPanel key={agentId} />
            </ComposerEditingScope>
          </PaneFocusProvider>
        </PaneProvider>
      </WorkspaceAround>
    </View>
  );
}

const styles = StyleSheet.create({
  conversation: { flex: 1, minHeight: 0 },
});
