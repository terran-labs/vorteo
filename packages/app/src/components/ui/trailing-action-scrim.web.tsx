import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { SurfaceBackdrop } from "@/styles/surface-backdrop";
import {
  SCRIM_FADE_WIDTH,
  SCRIM_FRAMES,
  SCRIM_STYLE,
  STOPS_BY_VARIANT,
  type ScrimVariant,
  type TrailingActionScrimProps,
} from "./trailing-action-scrim-stops";

export { SCRIM_FADE_WIDTH, SCRIM_WIDTH } from "./trailing-action-scrim-stops";

/** A fade as wide as its box, or as wide as `size` with the surface solid after it. */
function fadeMask(variant: ScrimVariant, size: string = "100%") {
  const stops = STOPS_BY_VARIANT[variant].map(
    ({ offset, opacity }) =>
      `rgba(0, 0, 0, ${opacity}) calc(${size} * ${parseFloat(offset) / 100})`,
  );
  const mask = `linear-gradient(to right, ${stops.join(", ")})`;
  return { _web: { maskImage: mask, WebkitMaskImage: mask } };
}

/**
 * Fades trailing content into the surface beneath an absolutely overlaid action. One element with
 * a mask: every sidebar row holds one, and the drawn gradient used elsewhere takes twelve.
 */
export function TrailingActionScrim({
  backdrop,
  variant = "default",
  testID,
}: TrailingActionScrimProps) {
  return (
    <View
      style={[frames[SCRIM_STYLE[variant]], masks[variant], styles.surface(backdrop)]}
      pointerEvents="none"
      testID={testID}
    />
  );
}

const frames = StyleSheet.create(SCRIM_FRAMES);

const masks = StyleSheet.create({
  default: fadeMask("default"),
  fade: fadeMask("fade"),
  cover: fadeMask("cover", `${SCRIM_FADE_WIDTH}px`),
});

const styles = StyleSheet.create((theme) => ({
  surface: (backdrop: SurfaceBackdrop) => ({ backgroundColor: theme.colors[backdrop] }),
}));
