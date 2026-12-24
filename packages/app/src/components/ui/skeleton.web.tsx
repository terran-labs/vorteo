import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import {
  Animated,
  View,
  type StyleProp,
  type View as NativeView,
  type ViewStyle,
} from "react-native";
import { useWebAnimationActive } from "@/utils/web-animation-active";

const PULSE_HALF_PERIOD_MS = 1000;
const PULSE_KEYFRAMES: PropertyIndexedKeyframes = { opacity: [0.4, 0.8] };
/** Shown while the pulse is held: hidden tab, inactive panel or reduced motion. */
const RESTING_OPACITY = 0.6;

/**
 * Web skeletons pulse on the browser's compositor, so the hook starts no JS animation loop. It
 * keeps the native signature: callers pass the value to `SkeletonPulse` unchanged.
 */
export function useSkeletonPulse(): Animated.Value {
  return useRef(new Animated.Value(0)).current;
}

/**
 * A placeholder shape; `style` sets its size, radius and color. Every shape starts its animation
 * at the document timeline's origin, so shapes mounted at different times pulse together. The
 * pulse holds still when its panel is inactive, the tab is hidden or reduced motion is on.
 */
export function SkeletonPulse({ style }: { pulse: Animated.Value; style: StyleProp<ViewStyle> }) {
  const animate = useWebAnimationActive();
  const shapeRef = useRef<HTMLElement | null>(null);
  const setShapeRef = useCallback((instance: NativeView | null) => {
    shapeRef.current = instance instanceof HTMLElement ? instance : null;
  }, []);

  useLayoutEffect(() => {
    const element = shapeRef.current;
    if (!animate || !element || typeof element.animate !== "function") return;
    const animation = element.animate(PULSE_KEYFRAMES, {
      duration: PULSE_HALF_PERIOD_MS,
      direction: "alternate",
      easing: "ease-in-out",
      iterations: Number.POSITIVE_INFINITY,
    });
    animation.startTime = 0;
    return () => animation.cancel();
  }, [animate]);

  const shapeStyle = useMemo(() => [style, { opacity: RESTING_OPACITY }], [style]);
  return <View ref={setShapeRef} aria-hidden style={shapeStyle} />;
}
