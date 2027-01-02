import { useCallback, useMemo, useRef, useState } from "react";
import {
  Image,
  PanResponder,
  Text,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";

interface BeforeAfterWipeProps {
  beforeUri: string;
  afterUri: string;
  beforeLabel?: string;
  afterLabel?: string;
  height?: number;
  testID?: string;
}

function clampRatio(value: number): number {
  return Math.max(0.05, Math.min(0.95, value));
}

/**
 * Interactive Before/After comparison wipe slider for visual task thumbnails and preview cards.
 * Scrubs cleanly with mouse drag on web and touch pan on mobile without fighting page scroll.
 */
export function BeforeAfterWipe({
  beforeUri,
  afterUri,
  beforeLabel = "Before",
  afterLabel = "After",
  height = 180,
  testID,
}: BeforeAfterWipeProps) {
  const [ratio, setRatio] = useState(0.5);
  const [width, setWidth] = useState(0);
  const draggingRef = useRef(false);

  const beforeSource = useMemo(() => ({ uri: beforeUri }), [beforeUri]);
  const afterSource = useMemo(() => ({ uri: afterUri }), [afterUri]);

  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const measured = event.nativeEvent.layout.width;
    if (measured > 0) setWidth(measured);
  }, []);

  const updateFromLocalX = useCallback(
    (localX: number) => {
      if (width <= 0) return;
      setRatio(clampRatio(localX / width));
    },
    [width],
  );

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: (event: GestureResponderEvent) => {
          draggingRef.current = true;
          updateFromLocalX(event.nativeEvent.locationX);
        },
        onPanResponderMove: (event: GestureResponderEvent) => {
          updateFromLocalX(event.nativeEvent.locationX);
        },
        onPanResponderRelease: () => {
          draggingRef.current = false;
        },
        onPanResponderTerminate: () => {
          draggingRef.current = false;
        },
      }),
    [updateFromLocalX],
  );

  const stepRatio = useCallback((delta: number) => {
    setRatio((prev) => clampRatio(prev + delta));
  }, []);

  const accessibilityActions = useMemo(() => [{ name: "increment" }, { name: "decrement" }], []);
  const accessibilityValue = useMemo(
    () => ({ min: 5, max: 95, now: Math.round(ratio * 100) }),
    [ratio],
  );
  const onAccessibilityAction = useCallback(
    (event: { nativeEvent: { actionName: string } }) => {
      if (event.nativeEvent.actionName === "increment") stepRatio(0.05);
      else if (event.nativeEvent.actionName === "decrement") stepRatio(-0.05);
    },
    [stepRatio],
  );

  const webPointerHandlers = useMemo(() => {
    if (!isWeb) return {};
    const updateFromClientX = (event: {
      currentTarget?: { getBoundingClientRect?: () => DOMRect };
      clientX?: number;
    }) => {
      const rect = event.currentTarget?.getBoundingClientRect?.();
      if (!rect || rect.width <= 0 || typeof event.clientX !== "number") return;
      setRatio(clampRatio((event.clientX - rect.left) / rect.width));
    };
    return {
      tabIndex: 0 as const,
      onKeyDown: (event: { key?: string; preventDefault?: () => void }) => {
        if (event.key === "ArrowRight") {
          event.preventDefault?.();
          stepRatio(0.05);
        } else if (event.key === "ArrowLeft") {
          event.preventDefault?.();
          stepRatio(-0.05);
        }
      },
      onPointerDown: (event: {
        currentTarget?: {
          getBoundingClientRect?: () => DOMRect;
          setPointerCapture?: (id: number) => void;
        };
        clientX?: number;
        pointerId?: number;
      }) => {
        draggingRef.current = true;
        if (typeof event.pointerId === "number") {
          event.currentTarget?.setPointerCapture?.(event.pointerId);
        }
        updateFromClientX(event);
      },
      onPointerMove: (event: {
        currentTarget?: { getBoundingClientRect?: () => DOMRect };
        clientX?: number;
      }) => {
        if (!draggingRef.current) return;
        updateFromClientX(event);
      },
      onPointerUp: () => {
        draggingRef.current = false;
      },
      onPointerCancel: () => {
        draggingRef.current = false;
      },
    };
  }, [stepRatio]);

  const splitPx = width > 0 ? Math.round(width * ratio) : 0;

  return (
    <View
      testID={testID ?? "before-after-wipe"}
      onLayout={onLayout}
      style={[styles.frame, { height }]}
      accessibilityRole="adjustable"
      accessibilityLabel={`Before and after comparison at ${Math.round(ratio * 100)} percent`}
      accessibilityValue={accessibilityValue}
      accessibilityActions={accessibilityActions}
      onAccessibilityAction={onAccessibilityAction}
      {...(isWeb ? webPointerHandlers : panResponder.panHandlers)}
    >
      <Image source={afterSource} style={styles.fullImage} resizeMode="cover" />

      {width > 0 ? (
        <View style={[styles.beforeClip, { width: splitPx }]}>
          <Image source={beforeSource} style={[styles.fullImage, { width }]} resizeMode="cover" />
        </View>
      ) : null}

      <View pointerEvents="none" style={[styles.dividerLine, { left: splitPx }]}>
        <View style={styles.handle}>
          <Text style={styles.handleGlyph}>↔</Text>
        </View>
      </View>

      <View pointerEvents="none" style={styles.labelLeft}>
        <Text style={styles.badgeText}>{beforeLabel}</Text>
      </View>
      <View pointerEvents="none" style={styles.labelRight}>
        <Text style={styles.badgeText}>{afterLabel}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  frame: {
    width: "100%",
    position: "relative",
    overflow: "hidden",
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    _web: {
      cursor: "ew-resize",
      touchAction: "none",
      userSelect: "none",
    },
  },
  fullImage: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    width: "100%",
    height: "100%",
  },
  beforeClip: {
    position: "absolute",
    top: 0,
    left: 0,
    bottom: 0,
    overflow: "hidden",
  },
  dividerLine: {
    position: "absolute",
    top: 0,
    bottom: 0,
    width: 2,
    marginLeft: -1,
    backgroundColor: theme.colors.foreground,
    alignItems: "center",
    justifyContent: "center",
  },
  handle: {
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: theme.colors.surface0,
    borderWidth: 1,
    borderColor: theme.colors.border,
    alignItems: "center",
    justifyContent: "center",
  },
  handleGlyph: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.medium,
  },
  labelLeft: {
    position: "absolute",
    top: 6,
    left: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface0,
    opacity: 0.85,
  },
  labelRight: {
    position: "absolute",
    top: 6,
    right: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface0,
    opacity: 0.85,
  },
  badgeText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.medium,
  },
}));
