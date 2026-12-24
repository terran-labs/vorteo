import type { Animated } from "react-native";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { SkeletonPulse, useSkeletonPulse } from "@/components/ui/skeleton";
import { VisuallyHiddenText } from "@/components/ui/visually-hidden";
import { FLOATING_PANEL_INSET } from "@/styles/floating-panel";

type LineWidth = "full" | "wide" | "medium" | "short";

type SkeletonBlock =
  | { kind: "user"; key: string; width: "narrow" | "wide" }
  | { kind: "assistant"; key: string; lines: readonly LineWidth[] }
  | { kind: "tool"; key: string };

// Oldest first, like the transcript. The column is bottom-aligned and clips at the top, so a
// short pane shows the newest blocks.
const BLOCKS: readonly SkeletonBlock[] = [
  { kind: "user", key: "user-0", width: "wide" },
  { kind: "assistant", key: "assistant-0", lines: ["full", "wide", "medium"] },
  { kind: "tool", key: "tool-0" },
  { kind: "assistant", key: "assistant-1", lines: ["wide", "short"] },
  { kind: "user", key: "user-1", width: "narrow" },
  { kind: "assistant", key: "assistant-2", lines: ["full", "full", "wide", "medium"] },
  { kind: "tool", key: "tool-1" },
  { kind: "assistant", key: "assistant-3", lines: ["wide", "short"] },
];

const LINE_STYLE_KEY = {
  full: "lineFull",
  wide: "lineWide",
  medium: "lineMedium",
  short: "lineShort",
} as const;

function ThreadSkeletonBlock({ block, pulse }: { block: SkeletonBlock; pulse: Animated.Value }) {
  if (block.kind === "user") {
    return (
      <View style={styles.userRow}>
        <SkeletonPulse
          pulse={pulse}
          style={block.width === "wide" ? styles.userBubbleWide : styles.userBubbleNarrow}
        />
      </View>
    );
  }
  if (block.kind === "tool") {
    return (
      <View style={styles.toolRow}>
        <SkeletonPulse pulse={pulse} style={styles.toolIcon} />
        <SkeletonPulse pulse={pulse} style={styles.toolLabel} />
      </View>
    );
  }
  return (
    <View style={styles.assistantBlock}>
      {block.lines.map((width, index) => (
        // The lines of one block never reorder.
        // eslint-disable-next-line react/no-array-index-key
        <View key={index} style={styles.line}>
          <SkeletonPulse pulse={pulse} style={styles[LINE_STYLE_KEY[width]]} />
        </View>
      ))}
    </View>
  );
}

/**
 * Stands in for a thread whose conversation has not arrived: the transcript column at its real
 * width and insets, bottom-aligned like the loaded stream, above the composer's footprint. Mount
 * it only while nothing of the thread is on screen.
 */
export function ThreadSkeleton({
  testID = "thread-skeleton",
  showComposer = true,
}: {
  testID?: string;
  /** Off where the composer is already on screen or the surface never shows one. */
  showComposer?: boolean;
}) {
  const { t } = useTranslation();
  const pulse = useSkeletonPulse();

  return (
    <View style={styles.root} aria-busy testID={testID}>
      <VisuallyHiddenText live>{t("workspace.route.loading")}</VisuallyHiddenText>
      <View style={styles.transcript}>
        <View style={styles.column}>
          {BLOCKS.map((block) => (
            <ThreadSkeletonBlock key={block.key} block={block} pulse={pulse} />
          ))}
        </View>
      </View>
      {showComposer ? (
        <View style={styles.composerArea}>
          <View style={styles.composer}>
            <View style={styles.composerLine}>
              <SkeletonPulse pulse={pulse} style={styles.composerPlaceholder} />
            </View>
            <View style={styles.composerActions}>
              <SkeletonPulse pulse={pulse} style={styles.composerButton} />
              <SkeletonPulse pulse={pulse} style={styles.composerButton} />
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  // The message text's line box; bars sit centred in it so line count maps to real height.
  const lineHeight = Math.round(theme.fontSize.content * 1.4);
  const barHeight = Math.round(theme.fontSize.content * 0.7);
  const bar = {
    height: barHeight,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  } as const;
  const userBubble = {
    // One line of text inside the bubble's padding.
    height: lineHeight + theme.spacing[4] * 2,
    borderRadius: theme.borderRadius["2xl"],
    borderTopRightRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  } as const;
  return {
    root: {
      flex: 1,
      alignSelf: "stretch",
      width: "100%",
      minHeight: 0,
      overflow: "hidden",
      backgroundColor: theme.colors.surface0,
    },
    // Mirrors the stream list: its horizontal padding and bottom inset.
    transcript: {
      flex: 1,
      minHeight: 0,
      overflow: "hidden",
      justifyContent: "flex-end",
      paddingHorizontal: {
        xs: theme.spacing[3],
        md: theme.spacing[2],
      },
      paddingBottom: theme.spacing[4],
    },
    // Mirrors a stream row: capped at the reading width, centred, with the row inset.
    column: {
      width: "100%",
      maxWidth: theme.contentMaxWidth,
      alignSelf: "center",
      paddingHorizontal: theme.spacing[2],
    },
    userRow: {
      flexDirection: "row",
      justifyContent: "flex-end",
      marginTop: theme.spacing[4],
      marginBottom: theme.spacing[4],
    },
    userBubbleWide: { ...userBubble, width: "58%" },
    userBubbleNarrow: { ...userBubble, width: "36%" },
    assistantBlock: {
      marginVertical: theme.spacing[1],
    },
    line: {
      height: lineHeight,
      justifyContent: "center",
    },
    lineFull: { ...bar, width: "100%" },
    lineWide: { ...bar, width: "88%" },
    lineMedium: { ...bar, width: "64%" },
    lineShort: { ...bar, width: "38%" },
    toolRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
      height: 28,
    },
    toolIcon: {
      width: theme.iconSize.sm,
      height: theme.iconSize.sm,
      borderRadius: theme.borderRadius.sm,
      backgroundColor: theme.colors.surface2,
    },
    toolLabel: { ...bar, width: "28%" },
    // Mirrors the composer's input area and field frame.
    composerArea: {
      width: "100%",
      alignItems: "center",
      paddingHorizontal: FLOATING_PANEL_INSET,
      paddingBottom: FLOATING_PANEL_INSET,
    },
    composer: {
      width: "100%",
      maxWidth: theme.contentMaxWidth,
      gap: theme.spacing[1],
      backgroundColor: theme.colors.composerBackground,
      borderWidth: theme.borderWidth[1],
      borderColor: theme.colors.composerBorder,
      borderRadius: theme.borderRadius["2xl"],
      paddingHorizontal: theme.spacing[4],
      paddingTop: {
        xs: theme.spacing[2],
        md: theme.spacing[4],
      },
      paddingBottom: {
        xs: theme.spacing[2],
        md: theme.spacing[3],
      },
    },
    composerLine: {
      height: 24,
      justifyContent: "center",
    },
    composerPlaceholder: { ...bar, width: "32%" },
    composerActions: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
    },
    composerButton: {
      width: 28,
      height: 28,
      borderRadius: theme.borderRadius.full,
      backgroundColor: theme.colors.surface2,
    },
  };
});
