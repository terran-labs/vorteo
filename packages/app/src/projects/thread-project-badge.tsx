import { useMemo } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ProjectIconView } from "@/components/project-icon-view";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import type { ProjectIconTarget } from "@/projects/icon-target";
import { useProjectIcons } from "@/projects/icons";
import { useSessionStore } from "@/stores/session-store";
import {
  resolveWorkspaceProjectBadge,
  useThemeUsesColorProjectIcons,
  type ProjectBadgeDescriptor,
} from "@/styles/project-colors";

const BADGE_SIZE = 12;
const NO_TARGETS: ProjectIconTarget[] = [];

/** The Project a thread belongs to, or null while its Space is not known. */
function useThreadProject(serverId: string, agentId: string): ProjectBadgeDescriptor | null {
  const workspace = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
    return agent?.workspaceId ? session?.workspaces.get(agent.workspaceId) : undefined;
  });
  return useMemo(
    () => (workspace ? resolveWorkspaceProjectBadge(serverId, workspace) : null),
    [serverId, workspace],
  );
}

/**
 * The badge of a thread's Project beside a name in a list that mixes Projects: its logo, or its
 * letter on the Project's colour, with the name on hover. Themes that keep project icons grey draw
 * none, since a grey letter would tell nothing apart.
 */
export function ThreadProjectBadge({
  serverId,
  agentId,
  testID,
}: {
  serverId: string;
  agentId: string;
  testID: string;
}) {
  const shown = useThemeUsesColorProjectIcons();
  return shown ? <ColorBadge serverId={serverId} agentId={agentId} testID={testID} /> : null;
}

function ColorBadge({
  serverId,
  agentId,
  testID,
}: {
  serverId: string;
  agentId: string;
  testID: string;
}) {
  const project = useThreadProject(serverId, agentId);
  const iconTarget = project?.iconTarget ?? null;
  const projects = useMemo(() => (iconTarget ? [iconTarget] : NO_TARGETS), [iconTarget]);
  const icons = useProjectIcons({ projects });
  if (!project) return null;
  return (
    <Tooltip enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <View
          collapsable={false}
          style={styles.badge}
          accessibilityLabel={project.projectName}
          testID={testID}
        >
          <ProjectIconView
            iconDataUri={icons.get(project.projectViewKey) ?? null}
            initial={project.initial}
            projectViewKey={project.projectViewKey}
            size={BADGE_SIZE}
            textStyle={styles.letter}
          />
        </View>
      </TooltipTrigger>
      <TooltipContent side="top" offset={4}>
        <TooltipText label={project.projectName} />
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create({
  badge: { width: BADGE_SIZE, height: BADGE_SIZE, flexShrink: 0 },
  letter: { fontSize: 8, lineHeight: BADGE_SIZE },
});
