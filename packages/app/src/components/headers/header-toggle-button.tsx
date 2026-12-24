import { type ReactElement, type ReactNode } from "react";
import { Text, View, type PressableProps, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Shortcut } from "@/components/ui/shortcut";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { isWeb } from "@/constants/platform";
import {
  iconButtonChromeFrameStyle,
  iconButtonHairlineFrameStyle,
  useIconButtonChromeScope,
  useIconButtonChromeStyle,
} from "@/components/ui/icon-button-chrome";

/** Press state only: hover is CSS-owned by the icon button chrome, so no caller reads it. */
interface HeaderToggleButtonState {
  pressed: boolean;
}

interface HeaderToggleButtonProps extends Omit<PressableProps, "style" | "onPress" | "children"> {
  onPress: NonNullable<PressableProps["onPress"]>;
  tooltipLabel: string;
  tooltipKeys: ShortcutKey[];
  tooltipSide: "left" | "right" | "top" | "bottom";
  tooltipDelayDuration?: number;
  style?: StyleProp<ViewStyle>;
  children: ReactNode | ((state: HeaderToggleButtonState) => ReactNode);
}

export function HeaderToggleButton({
  onPress,
  tooltipLabel,
  tooltipKeys,
  tooltipSide,
  tooltipDelayDuration = 0,
  style,
  disabled,
  children,
  ...props
}: HeaderToggleButtonProps): ReactElement {
  const tooltipTestID =
    typeof props.testID === "string" && props.testID.length > 0
      ? `${props.testID}-tooltip`
      : undefined;
  const expandedState = (props.accessibilityState as { expanded?: boolean } | undefined)?.expanded;
  const ariaExpandedProps =
    isWeb && typeof expandedState === "boolean"
      ? ({ "aria-expanded": expandedState } as Record<string, boolean>)
      : null;

  const combinedStyle = useIconButtonChromeStyle({
    size: "large",
    disabled: Boolean(disabled),
    insetHeaderFrame: true,
    style,
  });

  const framed = useIconButtonChromeScope() === "header-hairline";
  function renderFramed(state: HeaderToggleButtonState) {
    const frameStyle = iconButtonHairlineFrameStyle({
      pressed: state.pressed,
      active: expandedState,
    });
    return (
      <>
        {hitArea}
        <View style={frameStyle} pointerEvents="none">
          {typeof children === "function" ? children(state) : children}
        </View>
      </>
    );
  }
  function renderPlain(state: HeaderToggleButtonState) {
    return (
      <>
        {hitArea}
        {typeof children === "function" ? children({ pressed: state.pressed }) : children}
      </>
    );
  }
  const buttonContent = framed ? renderFramed : renderPlain;

  return (
    <Tooltip delayDuration={tooltipDelayDuration} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        {...props}
        {...ariaExpandedProps}
        disabled={disabled}
        onPress={onPress}
        style={combinedStyle}
      >
        {buttonContent}
      </TooltipTrigger>
      <TooltipContent testID={tooltipTestID} side={tooltipSide} align="center" offset={8}>
        <View style={styles.tooltipRow}>
          <Text style={styles.tooltipText}>{tooltipLabel}</Text>
          <Shortcut keys={tooltipKeys} style={styles.shortcut} />
        </View>
      </TooltipContent>
    </Tooltip>
  );
}

// Rounded corners cut a browser's hit area to the curve. This square child fills the corners, so
// a press anywhere in the button's box reaches it; the hover shape stays rounded.
const hitArea = isWeb ? <View style={StyleSheet.absoluteFill} /> : null;

const styles = StyleSheet.create((theme) => ({
  tooltipRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
  shortcut: {},
}));

export const headerIconSlotStyle = {
  slot: iconButtonChromeFrameStyle("large"),
};
