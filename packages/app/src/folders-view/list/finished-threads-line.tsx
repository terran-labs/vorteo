import { useCallback } from "react";
import { Text } from "react-native";
import { ChevronDown, ChevronRight } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { sidebarIndentStyle } from "@/components/sidebar/indent";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useFolderThreadFoldStore } from "@/folders-view/state/thread-fold-store";
import { hoverSurface } from "@/styles/hover";
import type { Theme } from "@/styles/theme";

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);

/**
 * The one line that stands for a starter's finished threads, so a coordinator with dozens of them
 * shows the ones still at work. Pressing it shows or hides them.
 */
export function FinishedThreadsLine({
  starterKey,
  count,
  open,
  indentLevel,
}: {
  starterKey: string;
  count: number;
  open: boolean;
  indentLevel: number;
}) {
  const { t } = useTranslation();
  const setFinishedShown = useFolderThreadFoldStore((state) => state.setFinishedShown);
  const toggle = useCallback(
    () => setFinishedShown(starterKey, !open),
    [open, setFinishedShown, starterKey],
  );
  const Chevron = open ? ThemedChevronDown : ThemedChevronRight;
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={`${t("sidebar.threadFamily.finished", { count })}. ${t(
        open ? "sidebar.threadFamily.hideFinished" : "sidebar.threadFamily.showFinished",
      )}`}
      aria-expanded={open}
      onPress={toggle}
      style={[styles.line, sidebarIndentStyle(indentLevel)]}
      highlightStyle={styles.pressed}
      testID={`folder-finished-threads-${starterKey}`}
    >
      <Chevron size={12} uniProps={mutedColorMapping} />
      <Text style={styles.label} numberOfLines={1}>
        {t("sidebar.threadFamily.finished", { count })}
      </Text>
    </PressHighlight>
  );
}

const styles = StyleSheet.create((theme) => ({
  line: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minHeight: 28,
    paddingVertical: theme.spacing[1],
    paddingRight: theme.spacing[2],
    marginBottom: theme.spacing[0.5],
    borderRadius: theme.borderRadius.lg,
    userSelect: "none",
    ...hoverSurface(theme.colors.surfaceSidebar, theme.colors.surfaceSidebarHover),
  },
  pressed: { backgroundColor: theme.colors.surfaceSidebarHover },
  label: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
