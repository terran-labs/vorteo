import {
  Activity,
  FileText,
  BookOpen,
  MessageCircleQuestion,
  MessagesSquare,
  ShieldCheck,
  Target,
  Users,
  Files,
  GitCompareArrows,
  GitPullRequest,
  ChartPie,
  Globe,
  Images,
  TriangleAlert,
} from "lucide-react-native";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";

import type { Theme } from "@/styles/theme";

const palette = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const calmPalette = (theme: Theme) => ({ color: theme.colors.foregroundExtraMuted });

const icons = {
  files: withUnistyles(Files),
  changes: withUnistyles(GitCompareArrows),
  pullRequest: withUnistyles(GitPullRequest),
  journal: withUnistyles(BookOpen),
  messages: withUnistyles(MessagesSquare),
  goal: withUnistyles(Target),
  subagents: withUnistyles(Users),
  backgroundWork: withUnistyles(Activity),
  plan: withUnistyles(FileText),
  question: withUnistyles(MessageCircleQuestion),
  permission: withUnistyles(ShieldCheck),
  context: withUnistyles(ChartPie),
  previews: withUnistyles(Images),
  livePreviews: withUnistyles(Globe),
  systemAttention: withUnistyles(TriangleAlert),
};

/** Decorative heading marks share the task progress chart's footprint, or the 14px sidebar slot. */
export function TaskCardIcon({
  kind,
  size = 18,
  calm = false,
}: {
  kind: keyof typeof icons;
  size?: number;
  calm?: boolean;
}) {
  const Icon = icons[kind];
  return (
    <View
      style={size <= 14 ? styles.sidebarFrame : styles.frame}
      testID={`task-card-icon-${kind}`}
      aria-hidden
      importantForAccessibility="no-hide-descendants"
    >
      <Icon size={size} uniProps={calm ? calmPalette : palette} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  frame: {
    width: 20,
    height: 20,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  // Matches SidebarLeadingSlot (Dashboard, Folders, Pinned, Factory) in the left sidebar.
  sidebarFrame: {
    width: theme.iconSize.md,
    height: 20,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
}));
