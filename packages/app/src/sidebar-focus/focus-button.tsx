import { useCallback } from "react";
import {
  Pressable,
  type GestureResponderEvent,
  type PressableStateCallbackType,
} from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ChevronsRight } from "lucide-react-native";
import {
  sidebarTrailingActionStyles,
  useSidebarRowActionFill,
} from "@/components/sidebar/trailing-actions";
import { useSidebarActionSize } from "@/components/sidebar/use-sidebar-action-size";
import { isWeb } from "@/constants/platform";
import { hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { FOCUS_EXPLANATION } from "@/components/sidebar/explanations";

const ThemedChevronsRight = withUnistyles(ChevronsRight);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });

function renderIcon({ pressed }: PressableStateCallbackType) {
  // On web the glyph strokes with the button's CSS color, so CSS hover and press recolor it.
  if (isWeb) return <ChevronsRight size={14} color="currentColor" />;
  return (
    <ThemedChevronsRight
      size={14}
      uniProps={pressed ? foregroundColorMapping : mutedColorMapping}
    />
  );
}

/** Shows only this row's item in the sidebar. Sits immediately left of the row's ⋮ menu. */
export function SidebarFocusButton({
  name,
  onPress,
  testID,
}: {
  name: string;
  onPress: () => void;
  testID: string;
}) {
  const { t } = useTranslation();
  const actionSize = useSidebarActionSize();
  const fillRow = useSidebarRowActionFill();
  const style = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      fillRow
        ? sidebarTrailingActionStyles.kebabFullHeight
        : [styles.button, styles.buttonHoverable, actionSize],
      pressed && styles.buttonHovered,
    ],
    [actionSize, fillRow],
  );
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      onPress();
    },
    [onPress],
  );
  const label = t("sidebar.focus.focusItem", { name });
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          hitSlop={4}
          onPress={handlePress}
          style={style}
          testID={testID}
        >
          {renderIcon}
        </Pressable>
      </TooltipTrigger>
      <TooltipContent>
        <TooltipText label={label} description={FOCUS_EXPLANATION} />
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  button: {
    width: 24,
    height: 24,
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    _web: { color: theme.colors.foregroundMuted },
  },
  buttonHoverable: hoverStyle({
    backgroundColor: theme.colors.hoverFill,
    color: theme.colors.foreground,
  }),
  buttonHovered: {
    backgroundColor: theme.colors.hoverFill,
    _web: { color: theme.colors.foreground },
  },
}));
