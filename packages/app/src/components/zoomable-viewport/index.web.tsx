import { useViewportZoomEvents } from "./zoom-events.web";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { hoverGroup } from "@/styles/hover";
import { useVortonTouch } from "@/vorton-touch";
import {
  FIT_TRANSFORM,
  fitContentSize,
  isPointInsideTransformedContent,
  panContent,
  zoomContentAtPoint,
  type ViewportPoint,
  type ViewportSize,
  type ViewportTransform,
} from "./geometry";
import { ViewportToolbar } from "./toolbar";
import type { ZoomableViewportProps } from "./types";

const DEFAULT_MAX_SCALE = 8;
const DEFAULT_MIN_SCALE = 0.25;
const MOUSE_DRAG_SLOP_PX = 3;
// A fingertip rolls while it taps, so a tap may move further than a click.
const TOUCH_DRAG_SLOP_PX = 8;

interface DragGesture {
  type: "drag";
  pointerId: number;
  startPoint: ViewportPoint;
  startTransform: ViewportTransform;
}

interface PinchGesture {
  type: "pinch";
  distance: number;
  midpoint: ViewportPoint;
}

type ActiveGesture = DragGesture | PinchGesture;

function midpoint(points: ViewportPoint[]): ViewportPoint {
  return {
    x: (points[0].x + points[1].x) / 2,
    y: (points[0].y + points[1].y) / 2,
  };
}

function distance(points: ViewportPoint[]): number {
  return Math.max(1, Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y));
}

export function ZoomableViewport({
  contentSize,
  children,
  actions = [],
  accessibilityLabel,
  fit,
  maxScale = DEFAULT_MAX_SCALE,
  minScale = DEFAULT_MIN_SCALE,
  onSwipe,
  onPressOutsideContent,
  style,
  testID,
  wheelActivation = "modifier",
}: ZoomableViewportProps) {
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const pointersRef = useRef(new Map<number, ViewportPoint>());
  const gestureRef = useRef<ActiveGesture | null>(null);
  const lastTap = useRef<{ point: ViewportPoint; time: number } | null>(null);
  const swipeStart = useRef<ViewportPoint | null>(null);
  const suppressClickRef = useRef(false);
  const transformRef = useRef<ViewportTransform>(FIT_TRANSFORM);
  const [viewport, setViewport] = useState<ViewportSize | null>(null);
  const [transform, setTransform] = useState<ViewportTransform>(FIT_TRANSFORM);
  const [isDragging, setIsDragging] = useState(false);
  const [hasTouchInput, setHasTouchInput] = useState(false);
  const touchControls = useVortonTouch();
  const fittedContent = useMemo(
    () => (viewport ? fitContentSize(contentSize, viewport, fit) : null),
    [contentSize, fit, viewport],
  );
  const limits = useMemo(() => ({ minScale, maxScale }), [maxScale, minScale]);

  const commitTransform = useCallback((next: ViewportTransform) => {
    transformRef.current = next;
    setTransform(next);
  }, []);
  const reset = useCallback(() => commitTransform(FIT_TRANSFORM), [commitTransform]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || entry.contentRect.width <= 0 || entry.contentRect.height <= 0) return;
      setViewport({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useEffect(
    () => reset(),
    [contentSize.height, contentSize.width, reset, viewport?.width, viewport?.height],
  );

  const zoomAt = useCallback(
    (factor: number, focalPoint: ViewportPoint, previousFocalPoint?: ViewportPoint) => {
      if (!fittedContent || !viewport) return;
      commitTransform(
        zoomContentAtPoint({
          transform: transformRef.current,
          scale: transformRef.current.scale * factor,
          focalPoint,
          previousFocalPoint,
          fittedContent,
          viewport,
          limits,
        }),
      );
    },
    [commitTransform, fittedContent, limits, viewport],
  );
  const zoomFromCenter = useCallback(
    (factor: number) => {
      if (!viewport) return;
      zoomAt(factor, {
        x: viewport.width / 2,
        y: viewport.height / 2,
      });
    },
    [viewport, zoomAt],
  );
  const zoomIn = useCallback(() => zoomFromCenter(1.25), [zoomFromCenter]);
  const zoomOut = useCallback(() => zoomFromCenter(0.8), [zoomFromCenter]);

  const toLocal = useViewportZoomEvents(canvasRef, viewport, pointersRef, wheelActivation, zoomAt);

  // Rebase whenever fingers join or leave. Never reuse a pinch distance with a new pair.
  const rebase = useCallback(() => {
    const pointers = pointersRef.current;
    const points = Array.from(pointers.values());
    if (points.length >= 2) {
      lastTap.current = null;
      suppressClickRef.current = true;
      gestureRef.current = {
        type: "pinch",
        distance: distance(points),
        midpoint: midpoint(points),
      };
    } else if (points.length === 1) {
      gestureRef.current = {
        type: "drag",
        pointerId: Array.from(pointers.keys())[0],
        startPoint: points[0],
        startTransform: transformRef.current,
      };
    } else {
      gestureRef.current = null;
    }
    setIsDragging(points.length > 0 && transformRef.current.scale > 1);
  }, []);

  const beginPointer = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      if (event.pointerType !== "mouse") setHasTouchInput(true);
      if (pointersRef.current.size === 0) suppressClickRef.current = false;
      // A swipe can start before ResizeObserver measures the canvas. Use client
      // coordinates at both ends and disqualify the whole gesture on a second touch.
      swipeStart.current =
        pointersRef.current.size === 0 && event.pointerType !== "mouse"
          ? { x: event.clientX, y: event.clientY }
          : null;
      event.currentTarget.setPointerCapture(event.pointerId);
      pointersRef.current.set(event.pointerId, toLocal(event));
      rebase();
    },
    [rebase, toLocal],
  );

  const movePointer = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!pointersRef.current.has(event.pointerId) || !fittedContent || !viewport) return;
      const point = toLocal(event);
      pointersRef.current.set(event.pointerId, point);
      const gesture = gestureRef.current;
      if (gesture?.type === "pinch") {
        const points = Array.from(pointersRef.current.values());
        const next = {
          type: "pinch" as const,
          distance: distance(points),
          midpoint: midpoint(points),
        };
        zoomAt(next.distance / gesture.distance, next.midpoint, gesture.midpoint);
        gestureRef.current = next;
        return;
      }
      if (gesture?.type !== "drag" || gesture.pointerId !== event.pointerId) return;
      const delta = { x: point.x - gesture.startPoint.x, y: point.y - gesture.startPoint.y };
      const dragSlop = event.pointerType === "mouse" ? MOUSE_DRAG_SLOP_PX : TOUCH_DRAG_SLOP_PX;
      if (Math.hypot(delta.x, delta.y) > dragSlop) {
        suppressClickRef.current = true;
        lastTap.current = null;
      }
      commitTransform(
        panContent({ transform: gesture.startTransform, delta, fittedContent, viewport, limits }),
      );
    },
    [commitTransform, fittedContent, limits, toLocal, viewport, zoomAt],
  );

  const endPointer = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!pointersRef.current.delete(event.pointerId)) return;
      const drag = gestureRef.current;
      const start = swipeStart.current;
      swipeStart.current = null;
      if (
        onSwipe &&
        event.type === "pointerup" &&
        start &&
        drag?.type === "drag" &&
        drag.startTransform.scale === 1 &&
        transformRef.current.scale === 1
      ) {
        const dx = event.clientX - start.x;
        const dy = event.clientY - start.y;
        if (Math.abs(dx) > 48 && Math.abs(dx) > 2 * Math.abs(dy)) {
          suppressClickRef.current = true;
          onSwipe(dx < 0 ? 1 : -1);
        }
      }
      if (event.type !== "pointerup") {
        suppressClickRef.current = true;
        lastTap.current = null;
      }
      rebase();
    },
    [rebase, onSwipe],
  );

  const handleCanvasClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (suppressClickRef.current || !fittedContent || !viewport) return;
      const point = toLocal(event);
      if (
        !isPointInsideTransformedContent({
          point,
          transform: transformRef.current,
          fittedContent,
          viewport,
        })
      ) {
        onPressOutsideContent?.();
        return;
      }
      // Mobile browsers do not consistently emit dblclick with page zoom disabled.
      const last = lastTap.current;
      if (
        last &&
        event.timeStamp - last.time < 350 &&
        Math.hypot(point.x - last.point.x, point.y - last.point.y) < 24
      ) {
        lastTap.current = null;
        if (transformRef.current.scale === 1) zoomAt(2, point);
        else reset();
      } else {
        lastTap.current = { point, time: event.timeStamp };
      }
    },
    [fittedContent, onPressOutsideContent, reset, toLocal, viewport, zoomAt],
  );

  const renderedCanvasStyle = useMemo<React.CSSProperties>(() => {
    let cursor: React.CSSProperties["cursor"] = "default";
    if (transform.scale > 1) cursor = isDragging ? "grabbing" : "grab";
    return { ...canvasDomStyle, cursor };
  }, [isDragging, transform.scale]);
  const renderedContentStyle = useMemo<React.CSSProperties>(
    () => ({
      ...contentDomStyle,
      width: fittedContent?.width ?? 0,
      height: fittedContent?.height ?? 0,
      transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`,
    }),
    [fittedContent, transform],
  );
  // Lightboxes and touch keep the controls shown. Otherwise CSS reveals them while the
  // root (canvas and toolbar together) is hovered or holds focus, which also survives modal
  // mounts that never deliver a pointer enter event.
  const controlsVisible = Boolean(onPressOutsideContent) || hasTouchInput || touchControls;
  // Prevent mousedown on toolbar buttons from starting or modifying a text selection while keeping
  // propagation intact so PressResponder pressed highlights still work.
  const handleToolbarMouseDown = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
  }, []);

  return (
    <View style={[styles.root, style]} testID={testID}>
      <div
        aria-label={accessibilityLabel}
        data-testid={testID ? `${testID}-canvas` : undefined}
        onClick={handleCanvasClick}
        onLostPointerCapture={endPointer}
        onPointerCancel={endPointer}
        onPointerDown={beginPointer}
        onPointerMove={movePointer}
        onPointerUp={endPointer}
        ref={canvasRef}
        role={accessibilityLabel ? "img" : undefined}
        style={renderedCanvasStyle}
      >
        <div style={renderedContentStyle}>{children}</div>
      </div>
      <div onMouseDown={handleToolbarMouseDown} style={toolbarDomStyle}>
        <ViewportToolbar
          actions={actions}
          maxScale={maxScale}
          minScale={minScale}
          onReset={reset}
          onZoomIn={zoomIn}
          onZoomOut={zoomOut}
          scale={transform.scale}
          visible={controlsVisible}
        />
      </div>
    </View>
  );
}

const styles = StyleSheet.create(() => ({
  root: {
    flex: 1,
    minHeight: 0,
    overflow: "hidden",
    position: "relative",
    ...hoverGroup("zoom-viewport"),
  },
}));

const canvasDomStyle: React.CSSProperties = {
  position: "absolute",
  inset: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  overflow: "hidden",
  touchAction: "none",
  userSelect: "none",
  overscrollBehavior: "contain",
};
const contentDomStyle: React.CSSProperties = {
  flexShrink: 0,
  transformOrigin: "center center",
};
const toolbarDomStyle: React.CSSProperties = {
  // Only visible buttons intercept input, never the empty toolbar overlay.
  pointerEvents: "none",
  position: "absolute",
  top: 0,
  left: 0,
  right: 0,
  zIndex: 2,
};
