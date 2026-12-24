import { useMemo, type ReactNode } from "react";
import { Text } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { sidebarContainerRowStyles } from "@/components/sidebar/container-row";
import { sidebarIndentStyle } from "@/components/sidebar/indent";
import { SidebarLeadingSlot } from "@/components/sidebar/leading-slot";
import { SIDEBAR_COUNTS_WIDTH, useSidebarWidth } from "@/components/sidebar/sidebar-width";
import { useSidebarRowDensity } from "@/components/sidebar/use-sidebar-row-density";
import { isWeb } from "@/constants/platform";
import { hoverStyle, rowSurface } from "@/styles/hover";
import { useVortonTouch } from "@/vorton-touch";

// React Native Web drops `accessibilityState.selected` on a button, so web announces the open page
// with `aria-current`.
const CURRENT_PAGE = {
  accessibilityState: { selected: true },
  ...(isWeb ? { "aria-current": "page" as const } : null),
};

/**
 * Shared global page row (Dashboard, History, Schedules, Build queue, All Factories): matches the
 * folder row's geometry, leading slot, calm title and icon, and hover, pressed and selected fills.
 */
export function SidebarPageRow({
  label,
  accessibilityLabel = label,
  selected,
  onPress,
  testID,
  icon,
  trailing,
}: {
  label: string;
  /** Says what `trailing` shows as well; the label alone by default. */
  accessibilityLabel?: string;
  selected: boolean;
  onPress: () => void;
  testID: string;
  icon: ReactNode;
  /** Sits at the row's right edge; a narrow sidebar drops it so the title stays whole. */
  trailing?: ReactNode;
}) {
  const density = useSidebarRowDensity();
  const touch = useVortonTouch();
  const shownTrailing = useSidebarWidth() >= SIDEBAR_COUNTS_WIDTH ? trailing : null;
  const rowStyle = useMemo(
    () => [
      sidebarContainerRowStyles.row,
      density,
      sidebarIndentStyle(0),
      selected ? styles.selected : !touch && styles.hoverable,
    ],
    [density, touch, selected],
  );
  return (
    <PressHighlight
      {...(selected ? CURRENT_PAGE : null)}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      style={rowStyle}
      highlightStyle={sidebarContainerRowStyles.rowPressed}
      testID={testID}
    >
      <SidebarLeadingSlot chevron={null}>{icon}</SidebarLeadingSlot>
      <Text
        style={[
          sidebarContainerRowStyles.title,
          selected ? styles.selectedTitle : sidebarContainerRowStyles.calmTitle,
          shownTrailing ? styles.titleBeforeTrailing : null,
        ]}
        numberOfLines={1}
      >
        {label}
      </Text>
      {shownTrailing}
    </PressHighlight>
  );
}

const styles = StyleSheet.create((theme) => ({
  hoverable: hoverStyle({ backgroundColor: theme.colors.surfaceSidebarHover }),
  selected: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    ...rowSurface(theme.colors.surfaceSidebarSelected),
  },
  selectedTitle: { color: theme.colors.foreground },
  titleBeforeTrailing: { flexGrow: 1 },
}));
