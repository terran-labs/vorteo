import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import { HostBadge } from "@/hosts/host-badge";
import { useHostBadges } from "@/hosts/use-host-badges";

/**
 * Which project the workspace belongs to, and which machine it runs on.
 *
 * Compact gets both, on their own line under the workspace name: this header is the only thing on
 * screen that says where the workspace lives, because the sidebar that normally carries the host
 * badge is closed. It still follows the host's own badge setting, so a purely local setup stays
 * quiet. A project name that only repeats the workspace name is dropped on wide, where the two sit
 * side by side, and kept on compact, where the line exists for the host anyway. On compact with a
 * tab open the title is the tab's, so this line starts with the workspace's name.
 */
export function WorkspaceHeaderProjectRow({
  workspaceName,
  subtitle,
  isSubtitleDistinct,
  serverId,
}: {
  workspaceName?: string;
  subtitle: string;
  isSubtitleDistinct: boolean;
  serverId: string;
}) {
  const isCompact = useIsCompactFormFactor();
  const hostBadge = useHostBadges({ enabled: isCompact }).get(serverId) ?? null;
  const showProject = isSubtitleDistinct || (isCompact && !workspaceName);
  if (!workspaceName && !showProject && !hostBadge) {
    return null;
  }
  return (
    <View style={workspaceName ? styles.crowdedRow : styles.row}>
      {workspaceName ? (
        <Text
          testID="workspace-header-title"
          style={showProject || hostBadge ? styles.nameBesideOthers : styles.project}
          numberOfLines={1}
        >
          {workspaceName}
        </Text>
      ) : null}
      {workspaceName && showProject ? <Text style={styles.separator}>·</Text> : null}
      {showProject ? (
        <Text
          testID="workspace-header-subtitle"
          style={workspaceName ? styles.projectBesideName : styles.project}
          numberOfLines={1}
        >
          {subtitle}
        </Text>
      ) : null}
      {/* After two names the badge's own icon sets it apart; a dot would cost their letters. */}
      {!workspaceName && showProject && hostBadge ? <Text style={styles.separator}>·</Text> : null}
      {hostBadge ? <HostBadge badge={hostBadge} /> : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  // The compact header stretches this row to its available title width. Within that width,
  // HostBadge yields its label first while retaining its fixed icon, then the project truncates.
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minWidth: 0,
    flexShrink: 1,
  },
  project: {
    color: theme.colors.foregroundMuted,
    fontSize: {
      xs: theme.fontSize.sm,
      md: theme.fontSize.base,
    },
    flexShrink: 1,
    minWidth: 0,
  },
  crowdedRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    minWidth: 0,
    flexShrink: 1,
    overflow: "hidden",
  },
  // The workspace's name has up to this share of the line. The host's name gives way first, then
  // the project's down to a few letters, and only then this one.
  nameBesideOthers: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "60%",
  },
  projectBesideName: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    flexShrink: 1_000,
    minWidth: 28,
  },
  separator: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    flexShrink: 0,
  },
}));
