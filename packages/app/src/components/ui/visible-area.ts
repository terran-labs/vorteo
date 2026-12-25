import { useMemo } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useWindowDimensions } from "@/appearance/interface-geometry";
import type { Rect } from "./anchor";

/**
 * Where a floating surface is in full view, in interface coordinates: the window less its safe
 * areas and, on web, the on-screen keyboard.
 */
export interface VisibleArea extends Rect {
  /** The height of the full-window layer the surfaces sit in, which a `bottom` offset counts from. */
  windowHeight: number;
}

/** Pass `active: false` for a surface that is mounted but closed, so it does not follow changes. */
export function useVisibleArea(_options?: { active: boolean }): VisibleArea {
  const { width, height } = useWindowDimensions();
  const { top, right, bottom, left } = useSafeAreaInsets();
  return useMemo(
    () => ({
      x: left,
      y: top,
      width: Math.max(0, width - left - right),
      height: Math.max(0, height - top - bottom),
      windowHeight: height,
    }),
    [width, height, top, right, bottom, left],
  );
}
