import { useId } from "react";
import { View } from "react-native";
import Svg, { Defs, LinearGradient as SvgLinearGradient, Rect, Stop } from "react-native-svg";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { SurfaceBackdrop } from "@/styles/surface-backdrop";
import type { Theme } from "@/styles/theme";
import {
  SCRIM_FADE_WIDTH,
  SCRIM_FRAMES,
  SCRIM_STYLE,
  STOPS_BY_VARIANT,
  type ScrimVariant,
  type TrailingActionScrimProps,
} from "./trailing-action-scrim-stops";

export { SCRIM_FADE_WIDTH, SCRIM_WIDTH } from "./trailing-action-scrim-stops";

const PROPORTIONAL_SPAN = { x1: "0%", y1: "0%", x2: "100%", y2: "0%" } as const;
const COVER_SPAN = {
  x1: 0,
  y1: 0,
  x2: SCRIM_FADE_WIDTH,
  y2: 0,
  gradientUnits: "userSpaceOnUse",
} as const;

function TrailingActionScrimSvg({
  gradientId,
  color,
  variant = "default",
}: {
  gradientId: string;
  color: string;
  variant?: ScrimVariant;
}) {
  const stops = STOPS_BY_VARIANT[variant];
  return (
    <Svg width="100%" height="100%" preserveAspectRatio="none">
      <Defs>
        <SvgLinearGradient
          id={gradientId}
          {...(variant === "cover" ? COVER_SPAN : PROPORTIONAL_SPAN)}
        >
          {/* Vary opacity rather than interpolating toward `transparent`, which crosses black in
              some engines and leaves a grey fringe. */}
          {stops.map((stop) => (
            <Stop
              key={stop.offset}
              offset={stop.offset}
              stopColor={color}
              stopOpacity={stop.opacity}
            />
          ))}
        </SvgLinearGradient>
      </Defs>
      <Rect x="0" y="0" width="100%" height="100%" fill={`url(#${gradientId})`} />
    </Svg>
  );
}

const ThemedTrailingActionScrimSvg = withUnistyles(TrailingActionScrimSvg);

const backdropColorMappings: Record<SurfaceBackdrop, (theme: Theme) => { color: string }> = {
  surface0: (theme) => ({ color: theme.colors.surface0 }),
  surface1: (theme) => ({ color: theme.colors.surface1 }),
  surface2: (theme) => ({ color: theme.colors.surface2 }),
  surfaceSelectedTab: (theme) => ({ color: theme.colors.surfaceSelectedTab }),
  surfaceSidebar: (theme) => ({ color: theme.colors.surfaceSidebar }),
  surfaceSidebarHover: (theme) => ({ color: theme.colors.surfaceSidebarHover }),
  surfaceSidebarSelected: (theme) => ({ color: theme.colors.surfaceSidebarSelected }),
  depthInstall: (theme) => ({ color: theme.colors.depthInstall }),
  depthWorkspace: (theme) => ({ color: theme.colors.depthWorkspace }),
  depthThread: (theme) => ({ color: theme.colors.depthThread }),
  depthCard: (theme) => ({ color: theme.colors.depthCard }),
  depthSubagent: (theme) => ({ color: theme.colors.depthSubagent }),
};

/** Fades trailing content into the surface beneath an absolutely overlaid action. */
export function TrailingActionScrim({
  backdrop,
  variant = "default",
  testID,
}: TrailingActionScrimProps) {
  // React-generated ids contain characters that are invalid inside SVG fragment references.
  const gradientId = `trailing-action-scrim-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <View style={styles[SCRIM_STYLE[variant]]} pointerEvents="none" testID={testID}>
      <ThemedTrailingActionScrimSvg
        gradientId={gradientId}
        variant={variant}
        uniProps={backdropColorMappings[backdrop]}
      />
    </View>
  );
}

const styles = StyleSheet.create(SCRIM_FRAMES);
