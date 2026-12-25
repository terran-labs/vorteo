import type { StyleProp, ViewStyle } from "react-native";

/** How tall a picker without a fixed height may grow. */
const MAX_HEIGHT = 400;

/**
 * The side a picker that prefers to open upward opens on: above its trigger while that has room for
 * all of it, or else the side with more room.
 */
export function upwardPickerSide(input: {
  roomAbove: number;
  roomBelow: number;
  fixedHeight: number | undefined;
}): "top-start" | "bottom-start" {
  const { roomAbove, roomBelow, fixedHeight } = input;
  return roomAbove >= (fixedHeight ?? MAX_HEIGHT) || roomAbove >= roomBelow
    ? "top-start"
    : "bottom-start";
}

export interface DesktopFrameStyleInput {
  desktopMinWidth: number | undefined;
  desktopLockWidth: boolean;
  referenceWidth: number | null;
  desktopFixedHeight: number | undefined;
  desktopPositionStyle: StyleProp<ViewStyle>;
  shouldHideDesktopContent: boolean;
  availableHeight: number | undefined;
}

export function buildDesktopFrameStyle(input: DesktopFrameStyleInput): StyleProp<ViewStyle> {
  const {
    desktopMinWidth,
    desktopLockWidth,
    referenceWidth,
    desktopFixedHeight,
    desktopPositionStyle,
    shouldHideDesktopContent,
    availableHeight,
  } = input;
  // A minimum height beats a maximum one, so the fixed height itself gives way to the room there is.
  const fixedHeight =
    desktopFixedHeight != null ? Math.min(desktopFixedHeight, availableHeight ?? Infinity) : null;
  const fixedHeightStyle =
    fixedHeight != null ? { minHeight: fixedHeight, maxHeight: fixedHeight } : null;
  const hiddenStyle = shouldHideDesktopContent ? { opacity: 0 } : null;
  const availableHeightStyle =
    typeof availableHeight === "number"
      ? { maxHeight: Math.min(availableHeight, desktopFixedHeight ?? MAX_HEIGHT) }
      : null;
  const floor = Math.max(desktopMinWidth ?? 0, referenceWidth ?? 200);
  const widthStyle = desktopLockWidth
    ? { width: floor, minWidth: floor, maxWidth: floor }
    : { minWidth: floor, maxWidth: Math.max(400, floor) };
  return [
    {
      position: "absolute" as const,
      ...widthStyle,
    },
    fixedHeightStyle,
    desktopPositionStyle,
    hiddenStyle,
    availableHeightStyle,
  ];
}
