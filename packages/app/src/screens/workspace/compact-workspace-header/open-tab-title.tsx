import { useCallback } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import { isTabTurnActive, resolveAgentLabel } from "@/agent-presentation";
import { StatusMark } from "@/components/status-mark";
import { FadingSingleLineText } from "@/components/ui/fading-single-line-text";
import {
  WorkspaceTabPresentationResolver,
  type WorkspaceTabPresentation,
} from "@/screens/workspace/workspace-tab-presentation";
import { areHeaderLabelsEquivalent } from "@/screens/workspace/workspace-header-source";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { useSessionStore } from "@/stores/session-store";
import { cornerStateMark, type SidebarStatusKeyState } from "@/utils/sidebar-agent-state";
import { threadStatusState } from "@/utils/workspace-agent-activity";

interface OpenTabTitleProps {
  tab: WorkspaceTabDescriptor;
  serverId: string;
  workspaceId: string;
  testID: string;
}

/** Whether the open thread has its workspace's name, as the first thread of an unnamed one does. */
export function useTitleRepeatsWorkspace(
  tab: WorkspaceTabDescriptor | null,
  serverId: string,
  workspaceName: string,
): boolean {
  return useSessionStore((store) => {
    if (tab?.target.kind !== "agent") return false;
    const { agentId, environment } = tab.target;
    const session = store.sessions[environment?.serverId ?? serverId];
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
    return areHeaderLabelsEquivalent(agent?.title, workspaceName);
  });
}

/** What is open on a phone: the thread's title with its state, or the draft's, file's or tool's. */
export function OpenTabTitle({ tab, serverId, workspaceId, testID }: OpenTabTitleProps) {
  const renderPresentation = useCallback(
    ({ label, statusBucket }: WorkspaceTabPresentation) => (
      <TitleLine title={label} state={statusBucket} testID={testID} />
    ),
    [testID],
  );
  if (tab.target.kind === "agent") {
    return (
      <ThreadTitle
        serverId={tab.target.environment?.serverId ?? serverId}
        agentId={tab.target.agentId}
        testID={testID}
      />
    );
  }
  return (
    <WorkspaceTabPresentationResolver tab={tab} serverId={serverId} workspaceId={workspaceId}>
      {renderPresentation}
    </WorkspaceTabPresentationResolver>
  );
}

/** The thread's title with the state its sidebar line has. A message just sent counts as well. */
function ThreadTitle({
  serverId,
  agentId,
  testID,
}: {
  serverId: string;
  agentId: string;
  testID: string;
}) {
  const { t } = useTranslation();
  const { title, state } = useSessionStore(
    useShallow((store) => {
      const session = store.sessions[serverId];
      const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
      return {
        title: agent?.title ?? null,
        state:
          session && agent
            ? threadStatusState(session.agents, agent, isTabTurnActive(session, agent, agentId))
            : null,
      };
    }),
  );
  return (
    <TitleLine
      title={resolveAgentLabel(title) ?? t("sidebar.threads.untitled")}
      state={state}
      testID={testID}
    />
  );
}

function TitleLine({
  title,
  state,
  testID,
}: {
  title: string;
  state: SidebarStatusKeyState | null;
  testID: string;
}) {
  return (
    <View style={styles.line}>
      {state && cornerStateMark(state) ? <StatusMark state={state} /> : null}
      <FadingSingleLineText containerStyle={styles.clip} style={styles.title} testID={testID}>
        {title}
      </FadingSingleLineText>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  line: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minWidth: 0,
  },
  clip: {
    flexShrink: 1,
  },
  title: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
}));
