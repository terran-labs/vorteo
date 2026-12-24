import { useCallback, useSyncExternalStore } from "react";
import { Dimensions, useWindowDimensions as useNativeWindowDimensions } from "react-native";
import { getInterfaceScale, useInterfaceZoom } from "./interface-zoom";

/** Layout coordinates exclude CSS zoom; browser pointer and bounding rect coordinates include it. */
export function interfaceRect<T extends { x: number; y: number; width: number; height: number }>(
  rect: T,
  scale = getInterfaceScale(),
): T {
  return {
    ...rect,
    x: rect.x / scale,
    y: rect.y / scale,
    width: rect.width / scale,
    height: rect.height / scale,
  };
}
export function getInterfaceWindow() {
  const window = Dimensions.get("window");
  const scale = getInterfaceScale();
  return { ...window, width: window.width / scale, height: window.height / scale };
}
export function useWindowDimensions() {
  const dimensions = useNativeWindowDimensions();
  const [zoom] = useInterfaceZoom();
  return {
    ...dimensions,
    width: (dimensions.width * 100) / zoom,
    height: (dimensions.height * 100) / zoom,
  };
}

// One listener on the window serves every row. React Native Web's own hook adds one per use and
// searches all of them to remove one, which a long sidebar pays for on every fold.
const widthSubscribers = new Set<() => void>();
let windowListener: { remove: () => void } | null = null;
function notifyWidthSubscribers() {
  for (const subscriber of widthSubscribers) subscriber();
}
function subscribeToWindow(callback: () => void) {
  windowListener ??= Dimensions.addEventListener("change", notifyWidthSubscribers);
  widthSubscribers.add(callback);
  return () => {
    widthSubscribers.delete(callback);
    if (widthSubscribers.size > 0) return;
    windowListener?.remove();
    windowListener = null;
  };
}

/** Whether the window is narrower than `width`. Redraws only when the answer changes. */
export function useIsWindowNarrowerThan(width: number): boolean {
  const [zoom] = useInterfaceZoom();
  const isNarrower = useCallback(
    () => (Dimensions.get("window").width * 100) / zoom < width,
    [width, zoom],
  );
  return useSyncExternalStore(subscribeToWindow, isNarrower, isNarrower);
}
