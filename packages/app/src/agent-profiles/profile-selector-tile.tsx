import { useVortonTouch } from "@/vorton-touch";
import { useCallback, useMemo, type ReactNode } from "react";
import {
  StyleSheet as NativeStyleSheet,
  Text,
  View,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { ariaFromAccessibilityState } from "@/components/ui/accessibility-state";
import { PressHighlight } from "@/components/ui/press-highlight";
import { isWeb } from "@/constants/platform";
import { hoverStyle } from "@/styles/hover";

export const ProfileLoadingSpinner = withUnistyles(LoadingSpinner, (theme) => ({
  color: theme.colors.foregroundMuted,
  size: theme.iconSize.sm,
}));

export function ProfileLoading({ label }: { label: string }) {
  return (
    <View style={profileTileStyles.loading}>
      <ProfileLoadingSpinner />
      <Text style={profileTileStyles.subtitle}>{label}</Text>
    </View>
  );
}

export function ProfileSelectorTile({
  label,
  singleLine = false,
  subtitle,
  leading,
  trailing,
  badge,
  selected,
  disabled,
  onPress,
  testID,
  style,
}: {
  label: string;
  singleLine?: boolean;
  subtitle: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
  badge?: ReactNode;
  selected?: boolean;
  disabled?: boolean;
  onPress: () => void;
  testID: string;
  style?: StyleProp<ViewStyle>;
}) {
  const touch = useVortonTouch();
  const accessibilityState = useMemo(
    () => ({ selected: Boolean(selected), disabled: Boolean(disabled) }),
    [selected, disabled],
  );
  const pressOverlayStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      NativeStyleSheet.absoluteFill,
      profileTileStyles.pressOverlay,
      selected && profileTileStyles.selectedBorder,
      !disabled &&
        pressed &&
        (selected ? profileTileStyles.selectedInteraction : profileTileStyles.interaction),
    ],
    [disabled, selected],
  );
  const labelContent = useMemo(
    () =>
      singleLine ? (
        <View style={[profileTileStyles.line, profileTileStyles.boxNone]}>
          <Text
            style={[
              profileTileStyles.title,
              profileTileStyles.inlineTitle,
              profileTileStyles.passThrough,
            ]}
            numberOfLines={1}
          >
            {label}
          </Text>
          {badge ? <View style={profileTileStyles.passThrough}>{badge}</View> : null}
          {typeof subtitle === "string" ? (
            <Text
              style={[profileTileStyles.subtitle, profileTileStyles.passThrough]}
              numberOfLines={1}
            >
              {subtitle}
            </Text>
          ) : (
            subtitle
          )}
        </View>
      ) : (
        <View style={[profileTileStyles.lines, profileTileStyles.boxNone]}>
          <View style={[profileTileStyles.line, profileTileStyles.passThrough]}>
            <Text style={profileTileStyles.title} numberOfLines={1}>
              {label}
            </Text>
            {badge}
          </View>
          <View style={[profileTileStyles.line, profileTileStyles.boxNone]}>
            {typeof subtitle === "string" ? (
              <Text
                style={[profileTileStyles.subtitle, profileTileStyles.passThrough]}
                numberOfLines={1}
              >
                {subtitle}
              </Text>
            ) : (
              subtitle
            )}
          </View>
        </View>
      ),
    [label, badge, subtitle, singleLine],
  );
  const containerStyle = useMemo(
    () => [
      profileTileStyles.tile,
      singleLine && profileTileStyles.singleLine,
      singleLine && touch && profileTileStyles.touchRow,
      selected && profileTileStyles.selected,
      !disabled && (selected ? profileTileStyles.selectedHoverable : profileTileStyles.hoverable),
      disabled && profileTileStyles.disabled,
      style,
    ],
    [singleLine, touch, selected, disabled, style],
  );
  return (
    <View testID={testID} style={containerStyle}>
      {/* Keep the tile press target as a sibling so nested actions (e.g. reset controls) never nest <button> inside <button>. */}
      <PressHighlight
        disabled={disabled}
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={accessibilityState}
        {...ariaFromAccessibilityState(accessibilityState, "button")}
        style={pressOverlayStyle}
      />
      {leading ? (
        <View style={[profileTileStyles.leadingSlot, profileTileStyles.passThrough]}>
          {leading}
        </View>
      ) : null}
      <View style={[profileTileStyles.contentSlot, profileTileStyles.boxNone]}>{labelContent}</View>
      {trailing ? (
        <View style={[profileTileStyles.trailingSlot, profileTileStyles.boxNone]}>{trailing}</View>
      ) : null}
    </View>
  );
}

export const profileTileStyles = StyleSheet.create((theme) => ({
  tile: {
    position: "relative",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    height: Math.ceil(theme.fontSize.base * 1.25) * 2 + theme.spacing[1] + theme.spacing[3] * 2 + 2,
    paddingLeft: theme.spacing[3],
    paddingRight: theme.spacing[1.5],
    paddingVertical: theme.spacing[3],
    borderRadius: theme.borderRadius.xl,
  },
  pressOverlay: {
    borderRadius: theme.borderRadius.xl,
    borderWidth: 1,
    borderColor: "transparent",
  },
  selectedBorder: { borderColor: theme.colors.accent },
  leadingSlot: {
    width: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  trailingSlot: {
    marginRight: theme.spacing[1.5],
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  contentSlot: {
    flex: 1,
    flexShrink: 1,
    minWidth: 0,
  },
  passThrough: { pointerEvents: "none" },
  // CSS has no `box-none`; on web `none` lets tile clicks pass through to the sibling
  // PressHighlight while interactive descendants (like AccountUsageDetails' reset wrapper) opt back
  // in with `pointerEvents: "auto"`.
  boxNone: isWeb ? { pointerEvents: "none" } : { pointerEvents: "box-none" },
  disabled: { opacity: 0.55 },
  singleLine: { height: 36, paddingVertical: 0 },
  touchRow: { height: 44 },
  inlineTitle: { flex: 2 },
  selected: { backgroundColor: theme.colors.accentSubtle },
  interaction: {
    backgroundColor: theme.appearance ? theme.colors.hoverFill : theme.colors.surface3,
  },
  selectedInteraction: { backgroundColor: theme.colors.accentSubtleHovered },
  // Browser-owned hover with the same fills as press, so the highlight never sticks.
  hoverable: hoverStyle({
    backgroundColor: theme.appearance ? theme.colors.hoverFill : theme.colors.surface3,
  }),
  selectedHoverable: hoverStyle({ backgroundColor: theme.colors.accentSubtleHovered }),
  lines: { gap: theme.spacing[1], minWidth: 0 },
  line: {
    height: Math.ceil(theme.fontSize.base * 1.25),
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minWidth: 0,
  },
  title: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    lineHeight: Math.ceil(theme.fontSize.base * 1.25),
  },
  subtitle: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.ceil(theme.fontSize.base * 1.25),
  },
  loading: {
    flexDirection: "row",
    alignItems: "center",
    padding: theme.spacing[3],
    gap: theme.spacing[2],
  },
}));
