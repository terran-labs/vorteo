import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Animated, View } from "react-native";
import { StyleSheet, UnistylesRuntime } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";

function subscribeTheme(listener: () => void) {
  return StyleSheet.addChangeListener(listener);
}

function readIsClassicTheme(): boolean {
  return UnistylesRuntime.themeName ? UnistylesRuntime.getTheme().appearance !== null : true;
}

function useIsClassicTheme(): boolean {
  return useSyncExternalStore(subscribeTheme, readIsClassicTheme, () => true);
}

const STYLE_ID = "vorteo-sidebar-reveal-styles";
export const SIDEBAR_REVEAL_DURATION_MS = 320;
const CLEANUP_BUFFER_MS = 40;
const NATIVE_REVEAL_DURATION_MS = 220;

const CONTENT_REVEAL_DATASET = { sidebarReveal: "content" } as const;
const SKELETON_REVEAL_DATASET = { sidebarReveal: "skeleton" } as const;

/**
 * Installs the complementary top-to-bottom gradient mask keyframes once on web.
 * Both layers share one `mask-size: 100% 240%` and sweep `mask-position` from `0% 100%` to
 * `0% 0%` together: above the 40%-tall gradient band the loaded sidebar is opaque while the
 * skeleton is transparent; below it the skeleton is opaque while the loaded sidebar is hidden.
 */
function installRevealStyles(): void {
  if (!isWeb || typeof document === "undefined" || document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
@keyframes vorteo-sidebar-mask-sweep {
  from {
    -webkit-mask-position: 0% 100%;
    mask-position: 0% 100%;
  }
  to {
    -webkit-mask-position: 0% 0%;
    mask-position: 0% 0%;
  }
}
[data-sidebar-reveal="content"] {
  -webkit-mask-image: linear-gradient(
    to bottom,
    #000 0%,
    #000 41.67%,
    transparent 58.33%,
    transparent 100%
  );
  mask-image: linear-gradient(
    to bottom,
    #000 0%,
    #000 41.67%,
    transparent 58.33%,
    transparent 100%
  );
  -webkit-mask-size: 100% 240%;
  mask-size: 100% 240%;
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
  -webkit-mask-position: 0% 100%;
  mask-position: 0% 100%;
  animation: vorteo-sidebar-mask-sweep ${SIDEBAR_REVEAL_DURATION_MS}ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
  will-change: mask-position, -webkit-mask-position;
}
[data-sidebar-reveal="skeleton"] {
  -webkit-mask-image: linear-gradient(
    to bottom,
    transparent 0%,
    transparent 41.67%,
    #000 58.33%,
    #000 100%
  );
  mask-image: linear-gradient(
    to bottom,
    transparent 0%,
    transparent 41.67%,
    #000 58.33%,
    #000 100%
  );
  -webkit-mask-size: 100% 240%;
  mask-size: 100% 240%;
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
  -webkit-mask-position: 0% 100%;
  mask-position: 0% 100%;
  animation: vorteo-sidebar-mask-sweep ${SIDEBAR_REVEAL_DURATION_MS}ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
  will-change: mask-position, -webkit-mask-position;
}
`;
  document.head.appendChild(style);
}

function prefersReducedMotion(): boolean {
  if (!isWeb || typeof window === "undefined") return false;
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/** The outgoing skeleton repeats the sidebar's own buttons, so only the loaded ones may be reached. */
const OUTGOING_LAYER = { inert: true, "aria-hidden": true } as const;

interface SidebarSkeletonRevealProps {
  /** True while the sidebar is showing its loading skeleton instead of loaded content. */
  loading: boolean;
  /** The skeleton layer displayed while loading and dissolved downward on reveal. */
  skeleton: ReactNode;
  /** The real loaded sidebar content. */
  children: ReactNode;
}

/**
 * Transitions from the sidebar loading skeleton into loaded sidebar content along a single fast
 * downward gradient fade in classic themes (Starship, Dark Star, Ember). Plugin themes (Strata)
 * and reduced-motion preferences keep an instant switch.
 */
export function SidebarSkeletonReveal({ loading, skeleton, children }: SidebarSkeletonRevealProps) {
  const classicTheme = useIsClassicTheme();
  const [prevLoading, setPrevLoading] = useState(loading);
  const [revealing, setRevealing] = useState(false);
  const nativeProgress = useRef(new Animated.Value(1)).current;

  if (prevLoading !== loading) {
    setPrevLoading(loading);
    if (prevLoading && !loading && classicTheme && !prefersReducedMotion()) {
      setRevealing(true);
    } else if (loading) {
      setRevealing(false);
    }
  }

  // Ensure the mask stylesheet is in <head> before the first painted reveal frame on web.
  useLayoutEffect(() => {
    if (isWeb && (loading || revealing) && classicTheme) {
      installRevealStyles();
    }
  }, [classicTheme, loading, revealing]);

  useEffect(() => {
    if (!revealing) return undefined;
    if (isWeb) {
      const timer = setTimeout(() => {
        setRevealing(false);
      }, SIDEBAR_REVEAL_DURATION_MS + CLEANUP_BUFFER_MS);
      return () => clearTimeout(timer);
    }
    nativeProgress.setValue(0);
    const animation = Animated.timing(nativeProgress, {
      toValue: 1,
      duration: NATIVE_REVEAL_DURATION_MS,
      useNativeDriver: true,
    });
    animation.start(({ finished }) => {
      if (finished) setRevealing(false);
    });
    return () => animation.stop();
  }, [nativeProgress, revealing]);

  if (loading) {
    return <View style={styles.container}>{skeleton}</View>;
  }

  // One shape during and after the fade: another one would throw the list away and build it again.
  if (isWeb) {
    return (
      <View style={styles.container} testID={revealing ? "sidebar-skeleton-reveal" : undefined}>
        <View
          style={styles.layer}
          dataSet={revealing ? CONTENT_REVEAL_DATASET : undefined}
          testID={revealing ? "sidebar-reveal-content" : undefined}
        >
          {children}
        </View>
        {revealing ? (
          <View
            {...OUTGOING_LAYER}
            style={styles.skeletonOverlay}
            dataSet={SKELETON_REVEAL_DATASET}
            testID="sidebar-reveal-skeleton"
          >
            {skeleton}
          </View>
        ) : null}
      </View>
    );
  }

  const skeletonOpacity = nativeProgress.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 0],
  });

  return (
    <View style={styles.container} testID="sidebar-skeleton-reveal">
      <Animated.View style={[styles.layer, { opacity: nativeProgress }]}>{children}</Animated.View>
      {revealing ? (
        <Animated.View
          style={[styles.skeletonOverlay, { opacity: skeletonOpacity }]}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          {skeleton}
        </Animated.View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create(() => ({
  container: {
    flex: 1,
    minHeight: 0,
    position: "relative",
  },
  layer: {
    flex: 1,
    minHeight: 0,
  },
  skeletonOverlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    overflow: "hidden",
    pointerEvents: "none",
  },
}));
