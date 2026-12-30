import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { interfaceRect } from "@/appearance/interface-geometry";
import { useVortonTouch } from "@/vorton-touch";
import { Modal } from "@/components/ui/modal";
import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  Platform,
  Pressable,
  Text,
  View,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { useVisibleArea } from "./visible-area";
import { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import { FloatingSurface } from "@/components/ui/floating";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { isNative, isWeb } from "@/constants/platform";
import { isMousePointer } from "./mouse-pointer";
import { getOverlayRoot, OVERLAY_Z } from "@/lib/overlay-root";

type Side = "top" | "bottom" | "left" | "right";
type Align = "start" | "center" | "end";

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

type TooltipTriggerElement = View | HTMLElement;

interface TooltipContextValue {
  contentId: string;
  open: boolean;
  setOpen: (open: boolean) => void;
  triggerRef: React.RefObject<TooltipTriggerElement | null>;
  /** The tooltip may show at all. */
  enabled: boolean;
  /** Uses the surface's regular press behavior, including tap-to-open on touch. */
  interactive: boolean;
  openOnPress: boolean;
  touch: boolean;
  delayDuration: number;
}

const TooltipContext = createContext<TooltipContextValue | null>(null);

/**
 * Where web tooltips are drawn. The shared overlay root sits below React Native's web Modal, so
 * a full-window Modal provides an element of its own; otherwise its tooltips paint behind it.
 */
const TooltipHostContext = createContext<HTMLElement | null>(null);
export const TooltipHostProvider = TooltipHostContext.Provider;

function useTooltipContext(componentName: string): TooltipContextValue {
  const ctx = useContext(TooltipContext);
  if (!ctx) {
    throw new Error(`${componentName} must be used within <Tooltip />`);
  }
  return ctx;
}

// Tooltips should open on hover or keyboard focus, not when focus is restored
// programmatically (e.g. when a Modal closes and returns focus to its opener).
// Track the last input modality on web so TooltipTrigger can ignore focus
// events that weren't keyboard-driven. Native has no equivalent scenario.
let lastInputWasKeyboard = false;
// When a click swaps or remounts a button directly under a stationary pointer
// (for example, collapsing or expanding the sidebar swaps the toggle button at
// the same coordinates), browsers synthesize a fresh pointerenter on the new
// button. Suppress hover-opening at that click spot until the pointer moves.
const CLICK_HOVER_MOVE_THRESHOLD_PX = 4;
let suppressedHoverOrigin: { x: number; y: number } | null = null;

function readClientCoords(event: unknown): { x: number; y: number } | null {
  if (!event || typeof event !== "object") return null;
  const native = Reflect.get(event, "nativeEvent");
  const source = native && typeof native === "object" ? native : event;
  const x = Reflect.get(source, "clientX");
  const y = Reflect.get(source, "clientY");
  if (typeof x !== "number" || typeof y !== "number") return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function movedPastClickOrigin(
  origin: { x: number; y: number },
  coords: { x: number; y: number },
): boolean {
  return Math.hypot(coords.x - origin.x, coords.y - origin.y) > CLICK_HOVER_MOVE_THRESHOLD_PX;
}

function recordSuppressedHoverOrigin(event: unknown): void {
  const coords = readClientCoords(event);
  if (!coords) return;
  if (coords.x === 0 && coords.y === 0) return;
  suppressedHoverOrigin = coords;
}

function maybeClearSuppressedHoverOrigin(event: unknown): void {
  if (!suppressedHoverOrigin) return;
  const coords = readClientCoords(event);
  if (coords && movedPastClickOrigin(suppressedHoverOrigin, coords)) {
    suppressedHoverOrigin = null;
  }
}

function isSuppressedPostClickHover(event: unknown): boolean {
  if (!suppressedHoverOrigin) return false;
  const coords = readClientCoords(event);
  if (!coords) return true;
  if (movedPastClickOrigin(suppressedHoverOrigin, coords)) {
    suppressedHoverOrigin = null;
    return false;
  }
  return true;
}

function isPointInsideElement(element: HTMLElement, coords: { x: number; y: number }): boolean {
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const pad = 2;
  return (
    coords.x >= rect.left - pad &&
    coords.x <= rect.right + pad &&
    coords.y >= rect.top - pad &&
    coords.y <= rect.bottom + pad
  );
}

if (isWeb && typeof window !== "undefined") {
  const markKeyboard = () => {
    lastInputWasKeyboard = true;
  };
  const markPointer = (event: Event) => {
    lastInputWasKeyboard = false;
    if (isHoverPointer(event)) recordSuppressedHoverOrigin(event);
  };
  const handleGlobalMove = (event: Event) => {
    if (isHoverPointer(event)) maybeClearSuppressedHoverOrigin(event);
  };
  window.addEventListener("keydown", markKeyboard, true);
  window.addEventListener("mousedown", markPointer, true);
  window.addEventListener("pointerdown", markPointer, true);
  window.addEventListener("touchstart", markPointer, true);
  window.addEventListener("pointermove", handleGlobalMove, true);
  window.addEventListener("mousemove", handleGlobalMove, true);
}

function shouldOpenOnFocus(): boolean {
  return !isWeb || lastInputWasKeyboard;
}

// A touch-capable device can also have a mouse or trackpad. Use the event,
// not viewport density, to distinguish hover from a finger entering the target.
function isHoverPointer(event: unknown): boolean {
  if (!event || typeof event !== "object") return false;
  const native = Reflect.get(event, "nativeEvent");
  const source = native && typeof native === "object" ? native : event;
  const pointerType = Reflect.get(source, "pointerType");
  if (pointerType) return pointerType === "mouse" || pointerType === "pen";
  const type = Reflect.get(source, "type");
  return typeof type === "string" && type.startsWith("mouse");
}

function isTouchPress(event: unknown): boolean {
  if (!event || typeof event !== "object") return false;
  const native = Reflect.get(event, "nativeEvent");
  const source = native && typeof native === "object" ? native : event;
  return Reflect.get(source, "pointerType") === "touch";
}

function isCallable(fn: unknown): fn is (...args: unknown[]) => void {
  return typeof fn === "function";
}

function composeEventHandlers(
  original: unknown,
  injected: (event: unknown) => void,
): (event: unknown) => void {
  return (event: unknown) => {
    if (isCallable(original)) {
      original(event);
    }
    injected(event);
  };
}

function useControllableOpenState({
  open,
  defaultOpen,
  onOpenChange,
}: {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}): [boolean, (next: boolean) => void] {
  const [internalOpen, setInternalOpen] = useState(Boolean(defaultOpen));
  const isControlled = typeof open === "boolean";
  const value = isControlled ? open : internalOpen;
  const setValue = useCallback(
    (next: boolean) => {
      if (!isControlled) setInternalOpen(next);
      onOpenChange?.(next);
    },
    [isControlled, onOpenChange],
  );
  return [value, setValue];
}

function measureWebElement(element: HTMLElement): Rect {
  const { x, y, width, height } = element.getBoundingClientRect();
  return interfaceRect({ x, y, width, height });
}

function measureElement(element: TooltipTriggerElement): Promise<Rect> {
  if (isWeb && element instanceof HTMLElement) return Promise.resolve(measureWebElement(element));
  if ("measureInWindow" in element) {
    return new Promise((resolve) => {
      element.measureInWindow((x, y, width, height) => {
        resolve(interfaceRect({ x, y, width, height }));
      });
    });
  }
  throw new Error("A DOM tooltip trigger requires the web platform");
}

const TRIGGER_MOVED_THRESHOLD_PX = 2;

function hasMoved(from: Rect, to: Rect): boolean {
  return (
    Math.abs(to.x - from.x) > TRIGGER_MOVED_THRESHOLD_PX ||
    Math.abs(to.y - from.y) > TRIGGER_MOVED_THRESHOLD_PX
  );
}

function resolveActualSide(args: {
  triggerRect: Rect;
  contentSize: { width: number; height: number };
  displayArea: Rect;
  side: Side;
  offset: number;
}): Side {
  const { triggerRect, contentSize, displayArea, side, offset } = args;
  const spaceTop = triggerRect.y - displayArea.y;
  const spaceBottom = displayArea.y + displayArea.height - (triggerRect.y + triggerRect.height);
  const spaceLeft = triggerRect.x - displayArea.x;
  const spaceRight = displayArea.x + displayArea.width - (triggerRect.x + triggerRect.width);

  const requiredHeight = contentSize.height + offset + 12;
  const requiredWidth = contentSize.width + offset + 12;
  if (side === "bottom" && spaceBottom < requiredHeight && spaceTop > spaceBottom) return "top";
  if (side === "top" && spaceTop < requiredHeight && spaceBottom > spaceTop) return "bottom";
  if (side === "left" && spaceLeft < requiredWidth && spaceRight > spaceLeft) return "right";
  if (side === "right" && spaceRight < requiredWidth && spaceLeft > spaceRight) return "left";
  return side;
}

function resolveAlignedCoordinate(args: {
  align: Align;
  start: number;
  size: number;
  contentSize: number;
}): number {
  const { align, start, size, contentSize } = args;
  if (align === "start") return start;
  if (align === "end") return start + size - contentSize;
  return start + (size - contentSize) / 2;
}

function computePosition({
  triggerRect,
  contentSize,
  displayArea,
  side,
  align,
  offset,
}: {
  triggerRect: Rect;
  contentSize: { width: number; height: number };
  displayArea: Rect;
  side: Side;
  align: Align;
  offset: number;
}): { x: number; y: number; actualSide: Side } {
  const { width: contentWidth, height: contentHeight } = contentSize;
  const actualSide = resolveActualSide({ triggerRect, contentSize, displayArea, side, offset });

  let x = 0;
  let y = 0;

  if (actualSide === "bottom") {
    y = triggerRect.y + triggerRect.height + offset;
    x = resolveAlignedCoordinate({
      align,
      start: triggerRect.x,
      size: triggerRect.width,
      contentSize: contentWidth,
    });
  } else if (actualSide === "top") {
    y = triggerRect.y - contentHeight - offset;
    x = resolveAlignedCoordinate({
      align,
      start: triggerRect.x,
      size: triggerRect.width,
      contentSize: contentWidth,
    });
  } else if (actualSide === "left") {
    x = triggerRect.x - contentWidth - offset;
    y = resolveAlignedCoordinate({
      align,
      start: triggerRect.y,
      size: triggerRect.height,
      contentSize: contentHeight,
    });
  } else {
    x = triggerRect.x + triggerRect.width + offset;
    y = resolveAlignedCoordinate({
      align,
      start: triggerRect.y,
      size: triggerRect.height,
      contentSize: contentHeight,
    });
  }

  const padding = 12;
  x = Math.max(
    displayArea.x + padding,
    Math.min(displayArea.x + displayArea.width - contentWidth - padding, x),
  );
  y = Math.max(
    displayArea.y + padding,
    Math.min(displayArea.y + displayArea.height - contentHeight - padding, y),
  );

  return { x, y, actualSide };
}

/**
 * Touch layouts open tooltips by press instead of hover. Rows that pair a tooltip with their own
 * press behavior use this to stay in step with the tooltip.
 */
export function useTooltipTouchInteraction(): boolean {
  const isCompact = useIsCompactFormFactor();
  const touch = useVortonTouch();
  return isNative || isCompact || touch;
}

export function Tooltip({
  open,
  defaultOpen,
  onOpenChange,
  delayDuration = 0,
  enabledOnDesktop = true,
  enabledOnMobile = false,
  children,
}: PropsWithChildren<{
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  delayDuration?: number;
  enabledOnDesktop?: boolean;
  enabledOnMobile?: boolean;
}>): ReactElement {
  const contentId = useId();
  const triggerRef = useRef<TooltipTriggerElement>(null);
  const [isOpen, setIsOpen] = useControllableOpenState({
    open,
    defaultOpen,
    onOpenChange,
  });

  const useTouchInteraction = useTooltipTouchInteraction();
  const active = useRetainedPanelActive();
  const interactive = active && (useTouchInteraction ? enabledOnMobile : enabledOnDesktop);
  // A touchscreen laptop, a tablet with a trackpad and a narrow desktop window can all have a
  // mouse. Its hover still opens desktop tooltips there; a finger opens only the mobile ones.
  const enabled = interactive || (active && isWeb && useTouchInteraction && enabledOnDesktop);
  useEffect(() => {
    if (!active && isOpen) setIsOpen(false);
  }, [active, isOpen, setIsOpen]);

  useEffect(() => {
    if (!isWeb || !enabled || !isOpen) return;
    const dismissOutside = (event: PointerEvent) => {
      const trigger: unknown = triggerRef.current;
      if (
        trigger instanceof HTMLElement &&
        event.target instanceof Node &&
        trigger.contains(event.target)
      )
        return;
      setIsOpen(false);
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    return () => document.removeEventListener("pointerdown", dismissOutside, true);
  }, [enabled, isOpen, setIsOpen]);

  const value = useMemo<TooltipContextValue>(
    () => ({
      contentId,
      open: isOpen,
      setOpen: setIsOpen,
      triggerRef,
      enabled,
      interactive,
      openOnPress: useTouchInteraction,
      touch: useTouchInteraction,
      delayDuration,
    }),
    [contentId, isOpen, setIsOpen, enabled, interactive, useTouchInteraction, delayDuration],
  );

  return <TooltipContext.Provider value={value}>{children}</TooltipContext.Provider>;
}

export function TooltipTrigger({
  children,
  disabled,
  onHoverIn,
  onHoverOut,
  onFocus,
  onBlur,
  onPress,
  asChild = false,
  triggerRefProp = "ref",
  passive = false,
  ...props
}: PressableProps & {
  "aria-describedby"?: string;
  asChild?: boolean;
  triggerRefProp?: string;
  /** Do not make plain text inside another control a separate press target. */
  passive?: boolean;
}): ReactElement {
  const ctx = useTooltipContext("TooltipTrigger");
  const setTriggerRef = useCallback(
    (node: View | null) => {
      ctx.triggerRef.current = node;
    },
    [ctx.triggerRef],
  );
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }, []);

  const scheduleOpen = useCallback(() => {
    if (!ctx.enabled || disabled) return;
    clearOpenTimer();
    if (ctx.delayDuration <= 0) {
      ctx.setOpen(true);
      return;
    }
    openTimerRef.current = setTimeout(() => {
      ctx.setOpen(true);
      openTimerRef.current = null;
    }, ctx.delayDuration);
  }, [clearOpenTimer, ctx, disabled]);

  const close = useCallback(() => {
    clearOpenTimer();
    ctx.setOpen(false);
  }, [clearOpenTimer, ctx]);

  useEffect(() => {
    return () => {
      clearOpenTimer();
    };
  }, [clearOpenTimer]);

  useEffect(() => {
    if (!ctx.enabled) clearOpenTimer();
  }, [ctx.enabled, clearOpenTimer]);

  // On a narrow window with a mouse, hover opens the tooltip just before the click that should
  // show it; that click must not toggle it shut. Only a press-opened tooltip toggles closed.
  const openedByHoverRef = useRef(false);
  // After a tap, a browser whose mouse rests elsewhere sends a mouse-out of its own, without a
  // pointer type. Only a real mouse or pen leaving may close what a finger opened.
  const touchPressedRef = useRef(false);
  useEffect(() => {
    if (!ctx.open) touchPressedRef.current = false;
  }, [ctx.open]);
  // A press puts the label away until the mouse leaves. When the press swaps the icon under the
  // mouse, the browser reports the mouse as entering again, which would bring the label back. It
  // may then report no leaving at all, so a mouse move elsewhere on the page ends this too.
  const stopDismissalRef = useRef<(() => void) | null>(null);
  const endDismissal = useCallback(() => {
    stopDismissalRef.current?.();
    stopDismissalRef.current = null;
  }, []);
  const dismissUntilLeave = useCallback(() => {
    endDismissal();
    if (!isWeb) return;
    const handleMove = (event: PointerEvent) => {
      const trigger: unknown = ctx.triggerRef.current;
      const inside =
        trigger instanceof Node && event.target instanceof Node && trigger.contains(event.target);
      if (!inside) endDismissal();
    };
    document.addEventListener("pointermove", handleMove, true);
    stopDismissalRef.current = () => document.removeEventListener("pointermove", handleMove, true);
  }, [ctx.triggerRef, endDismissal]);
  useEffect(() => endDismissal, [endDismissal]);
  useEffect(() => {
    if (!isWeb || !ctx.open || !ctx.enabled) return undefined;
    // Browsers on touch-capable devices paired with a trackpad/mouse can drop pointerleave
    // after layout shifts or fast moves. Close any non-touch-tapped tooltip as soon as a
    // hover pointer moves outside the trigger, or when the window loses visibility/focus.
    const handleMoveOutside = (event: Event) => {
      if (touchPressedRef.current) return;
      if (!isHoverPointer(event)) return;
      const trigger: unknown = ctx.triggerRef.current;
      if (!(trigger instanceof HTMLElement)) return;
      if (event.target instanceof Node && trigger.contains(event.target)) return;
      const coords = readClientCoords(event);
      if (coords && isPointInsideElement(trigger, coords)) return;
      close();
    };
    const handleVisibility = () => {
      if (document.hidden) close();
    };
    document.addEventListener("pointermove", handleMoveOutside, true);
    document.addEventListener("mousemove", handleMoveOutside, true);
    window.addEventListener("blur", close);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      document.removeEventListener("pointermove", handleMoveOutside, true);
      document.removeEventListener("mousemove", handleMoveOutside, true);
      window.removeEventListener("blur", close);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [close, ctx.enabled, ctx.open, ctx.triggerRef]);

  const handleHoverIn = useCallback(
    (e?: unknown) => {
      if (isCallable(onHoverIn)) onHoverIn(e);
      const hovering = ctx.interactive ? !ctx.touch || isHoverPointer(e) : isMousePointer(e);
      if (hovering && !stopDismissalRef.current && !isSuppressedPostClickHover(e)) {
        openedByHoverRef.current = true;
        scheduleOpen();
      }
    },
    [onHoverIn, scheduleOpen, ctx.touch, ctx.interactive],
  );

  const handleHoverOut = useCallback(
    (e?: unknown) => {
      if (isCallable(onHoverOut)) onHoverOut(e);
      const wasHoverOpened = openedByHoverRef.current;
      openedByHoverRef.current = false;
      endDismissal();
      const left = touchPressedRef.current ? isMousePointer(e) : isHoverPointer(e);
      if (!ctx.touch || wasHoverOpened || left) close();
    },
    [onHoverOut, close, ctx.touch, endDismissal],
  );

  const handleFocus = useCallback(
    (e: unknown) => {
      if (isCallable(onFocus)) onFocus(e);
      if (!ctx.enabled || disabled) return;
      if (!shouldOpenOnFocus()) return;
      clearOpenTimer();
      ctx.setOpen(true);
    },
    [clearOpenTimer, ctx, disabled, onFocus],
  );

  const handleBlur = useCallback(
    (e: unknown) => {
      if (isCallable(onBlur)) onBlur(e);
      close();
    },
    [close, onBlur],
  );

  const handlePress = useCallback(
    (e: unknown) => {
      if (isCallable(onPress)) onPress(e);
      const dismisses = !ctx.interactive || disabled || !ctx.openOnPress;
      if (dismisses) {
        recordSuppressedHoverOrigin(e);
        if (openedByHoverRef.current) dismissUntilLeave();
      }
      if (!ctx.interactive || disabled) {
        // A press dismisses the label even if the hover delay hasn't elapsed.
        if (ctx.open) close();
        else clearOpenTimer();
        return;
      }
      if (ctx.openOnPress) {
        clearOpenTimer();
        const tapped = isTouchPress(e);
        // With a mouse resting elsewhere, every tap brings a mouse-over just before its click, so
        // that alone does not mean a mouse opened what this tap should close.
        const closesTap = tapped && touchPressedRef.current && ctx.open;
        touchPressedRef.current = tapped;
        const hoverOpened = openedByHoverRef.current;
        openedByHoverRef.current = false;
        ctx.setOpen(ctx.touch && (closesTap || !hoverOpened) ? !ctx.open : true);
        return;
      }
      close();
    },
    [clearOpenTimer, close, ctx, disabled, dismissUntilLeave, onPress],
  );

  const triggerProps = {
    ...props,
    "aria-describedby":
      [props["aria-describedby"], ctx.open && ctx.enabled ? ctx.contentId : undefined]
        .filter(Boolean)
        .join(" ") || undefined,
    disabled,
    onHoverIn: handleHoverIn,
    onHoverOut: handleHoverOut,
    onFocus: handleFocus,
    onBlur: handleBlur,
    onPress: handlePress,
    ...(isWeb
      ? ({
          // RN Web's hover handling can vary across environments; pointer events are the most reliable.
          onPointerEnter: handleHoverIn,
          onPointerLeave: handleHoverOut,
          onMouseEnter: handleHoverIn,
          onMouseLeave: handleHoverOut,
        } as object)
      : null),
  };

  if (asChild) {
    const child = Children.only(children);
    if (!isValidElement(child)) {
      throw new Error("TooltipTrigger with asChild expects a single React element child");
    }

    const rawProps: unknown = child.props;
    if (typeof rawProps !== "object" || rawProps === null) {
      throw new Error("TooltipTrigger asChild child must have props object");
    }
    const mergedProps: Record<string, unknown> = {
      ...Object.assign({}, rawProps),
      ...triggerProps,
      disabled: Reflect.get(rawProps, "disabled") || disabled,
      onHoverIn: composeEventHandlers(Reflect.get(rawProps, "onHoverIn"), handleHoverIn),
      onHoverOut: composeEventHandlers(Reflect.get(rawProps, "onHoverOut"), handleHoverOut),
      onFocus: composeEventHandlers(Reflect.get(rawProps, "onFocus"), handleFocus),
      onBlur: composeEventHandlers(Reflect.get(rawProps, "onBlur"), handleBlur),
      onPress: passive
        ? Reflect.get(rawProps, "onPress")
        : composeEventHandlers(Reflect.get(rawProps, "onPress"), handlePress),
      onPointerDown: passive
        ? composeEventHandlers(Reflect.get(rawProps, "onPointerDown"), close)
        : Reflect.get(rawProps, "onPointerDown"),
      onPointerEnter: composeEventHandlers(Reflect.get(rawProps, "onPointerEnter"), handleHoverIn),
      onPointerLeave: composeEventHandlers(Reflect.get(rawProps, "onPointerLeave"), handleHoverOut),
      onMouseEnter: composeEventHandlers(Reflect.get(rawProps, "onMouseEnter"), handleHoverIn),
      onMouseLeave: composeEventHandlers(Reflect.get(rawProps, "onMouseLeave"), handleHoverOut),
    };

    // Preserve descriptions supplied by the control while associating the open tooltip.
    const descriptions = [Reflect.get(rawProps, "aria-describedby"), props["aria-describedby"]];
    if (ctx.open && ctx.enabled) descriptions.push(ctx.contentId);
    mergedProps["aria-describedby"] = descriptions.filter(Boolean).join(" ") || undefined;

    const existingRefProp = Reflect.get(rawProps, triggerRefProp);
    mergedProps[triggerRefProp] = (node: TooltipTriggerElement) => {
      if (isCallable(existingRefProp)) {
        existingRefProp(node);
      } else if (existingRefProp && typeof existingRefProp === "object") {
        Object.assign(existingRefProp, { current: node });
      }
      Object.assign(ctx.triggerRef, { current: node });
    };

    return cloneElement(child, mergedProps);
  }

  return (
    <Pressable {...triggerProps} ref={setTriggerRef} collapsable={false}>
      {children}
    </Pressable>
  );
}

type TooltipContentProps = PropsWithChildren<{
  side?: Side;
  align?: Align;
  offset?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  maxWidth?: number;
}>;

/** A long list holds a tooltip per control, so a closed one runs nothing. */
export function TooltipContent(props: TooltipContentProps): ReactElement | null {
  const ctx = useTooltipContext("TooltipContent");
  return ctx.open && ctx.enabled ? <OpenTooltipContent {...props} /> : null;
}

function OpenTooltipContent({
  children,
  side = "top",
  align = "center",
  offset = 12,
  style,
  testID,
  maxWidth = 288,
}: TooltipContentProps): ReactElement {
  const ctx = useTooltipContext("TooltipContent");
  const host = useContext(TooltipHostContext);
  const area = useVisibleArea();
  const handleOverlayKey = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key !== "Escape") return false;
      event.preventDefault();
      ctx.setOpen(false);
      return true;
    },
    [ctx],
  );
  const setOverlayScope = useOverlayRegistration({
    active: isWeb,
    layer: OVERLAY_Z.tooltip,
    onKeyDown: handleOverlayKey,
    focusBehavior: "none",
    keys: ["Escape"],
    // A tooltip is passive: it never holds focus, so it must not wrap Tab into itself. With
    // focus management on, Tab from a keyboard-focused trigger had nowhere to go and stuck.
    manageFocus: false,
  });
  const [triggerRect, setTriggerRect] = useState<Rect | null>(null);
  const [contentSize, setContentSize] = useState<{ width: number; height: number } | null>(null);
  const [position, setPosition] = useState<ReturnType<typeof computePosition> | null>(null);

  useEffect(() => {
    if (!ctx.triggerRef.current) return () => {};

    let cancelled = false;

    void measureElement(ctx.triggerRef.current).then((rect) => {
      if (!cancelled) setTriggerRect(rect);
      return undefined;
    });

    return () => {
      cancelled = true;
    };
  }, [ctx.triggerRef, area]);

  useEffect(() => {
    if (!isWeb) return;
    // Vorteo: close only when the scroll moves the trigger. A streaming chat scrolls many times a
    // second, beside task cards on a wide screen and around them on a phone, where they stay in
    // place below the new text. Dismissing on every scroll made their tooltips vanish.
    const dismissOnScroll = (event: Event) => {
      const trigger: unknown = ctx.triggerRef.current;
      const source = event.target;
      if (trigger instanceof HTMLElement) {
        if (source instanceof Node && !source.contains(trigger)) return;
        // Without a rect the tooltip is not on screen yet.
        if (!triggerRect || !hasMoved(triggerRect, measureWebElement(trigger))) return;
      }
      ctx.setOpen(false);
    };
    window.addEventListener("scroll", dismissOnScroll, true);
    return () => window.removeEventListener("scroll", dismissOnScroll, true);
  }, [ctx, triggerRect]);

  useEffect(() => {
    if (!triggerRect || !contentSize) return;
    const result = computePosition({
      triggerRect,
      contentSize,
      displayArea: area,
      side,
      align,
      offset,
    });
    setPosition(result);
  }, [triggerRect, contentSize, side, align, offset, area]);

  const handleLayout = useCallback(
    (event: { nativeEvent: { layout: { width: number; height: number } } }) => {
      const { width, height } = event.nativeEvent.layout;
      setContentSize({ width, height });
    },
    [],
  );

  const frameStyle = useMemo(
    () => [
      {
        position: "absolute" as const,
        top: position?.y ?? -9999,
        left: position?.x ?? -9999,
        maxWidth: Math.min(maxWidth, Math.max(0, area.width - 24)),
      },
    ],
    [area.width, maxWidth, position?.x, position?.y],
  );
  const contentStyle = useMemo(() => [styles.content, style], [style]);

  const arrow =
    position && triggerRect && contentSize ? (
      <View
        testID="tooltip-arrow"
        accessible={false}
        aria-hidden
        style={[
          styles.arrow,
          styles.arrowPlacement(position.actualSide),
          {
            left: resolveArrowCoordinate({
              side: position.actualSide,
              axis: "x",
              trigger: triggerRect.x + triggerRect.width / 2 - position.x,
              size: contentSize.width,
            }),
            top: resolveArrowCoordinate({
              side: position.actualSide,
              axis: "y",
              trigger: triggerRect.y + triggerRect.height / 2 - position.y,
              size: contentSize.height,
            }),
          },
        ]}
      />
    ) : null;

  const handleDismiss = useCallback(() => ctx.setOpen(false), [ctx]);

  // On web, avoid React Native's <Modal/> implementation (it uses <dialog> and can
  // steal focus / disrupt hover). Rendering via Portal + position:fixed keeps the
  // exact same positioning math as DropdownMenu, without hover feedback loops.
  // Web layout animations clone exiting nodes outside React. An interrupted
  // animation can strand an unstyled shell, so React owns web tooltip removal.
  if (isWeb) {
    return createPortal(
      <View pointerEvents="none" style={styles.portalOverlay}>
        <FloatingSurface
          pointerEvents="none"
          ref={setOverlayScope}
          collapsable={false}
          role="tooltip"
          nativeID={ctx.contentId}
          testID={testID}
          onLayout={handleLayout}
          style={contentStyle}
          frameStyle={frameStyle}
        >
          {arrow}
          {children}
        </FloatingSurface>
      </View>,
      host ?? getOverlayRoot(),
    );
  }

  return (
    <Modal
      visible={ctx.open}
      transparent
      animationType="none"
      statusBarTranslucent={Platform.OS === "android"}
      onRequestClose={handleDismiss}
    >
      <Pressable testID="tooltip-dismiss" style={styles.overlay} onPress={handleDismiss}>
        <FloatingSurface
          pointerEvents="none"
          entering={FadeIn.duration(180).reduceMotion(ReduceMotion.System)}
          exiting={FadeOut.duration(180).reduceMotion(ReduceMotion.System)}
          collapsable={false}
          role="tooltip"
          nativeID={ctx.contentId}
          testID={testID}
          onLayout={handleLayout}
          style={contentStyle}
          frameStyle={frameStyle}
        >
          {arrow}
          {children}
        </FloatingSurface>
      </Pressable>
    </Modal>
  );
}

function resolveArrowCoordinate({
  side,
  axis,
  trigger,
  size,
}: {
  side: Side;
  axis: "x" | "y";
  trigger: number;
  size: number;
}): number {
  if (axis === "x" && side === "right") return -5;
  if (axis === "x" && side === "left") return size - 5;
  if (axis === "y" && side === "bottom") return -5;
  if (axis === "y" && side === "top") return size - 5;
  return Math.min(Math.max(18, trigger), Math.max(18, size - 18)) - 5;
}

/** Shared label and explanatory copy for non-interactive tooltips. */
export function TooltipText({ label, description }: { label: string; description?: ReactNode }) {
  return (
    <View style={styles.textBody}>
      <Text style={styles.label}>{label}</Text>
      {description ? <Text style={styles.description}>{description}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  arrow: {
    position: "absolute",
    width: 10,
    height: 10,
    backgroundColor: theme.colors.popover,
    borderColor: theme.colors.popoverBorder,
    transform: [{ rotate: "45deg" }],
  },
  arrowPlacement: (side: Side) => ({
    borderTopWidth: side === "bottom" || side === "left" ? 1 : 0,
    borderRightWidth: side === "top" || side === "left" ? 1 : 0,
    borderBottomWidth: side === "top" || side === "right" ? 1 : 0,
    borderLeftWidth: side === "bottom" || side === "right" ? 1 : 0,
  }),
  textBody: {
    alignItems: "center",
    gap: 4,
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
  },
  label: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.base * (13 / 14),
    fontWeight: theme.fontWeight.semibold,
    textAlign: "center",
    maxWidth: "100%",
    _web: { overflowWrap: "anywhere" },
  },
  description: {
    color: theme.colors.foregroundMuted,
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.5,
    textAlign: "center",
    maxWidth: "100%",
    _web: { overflowWrap: "anywhere" },
  },
  overlay: { flex: 1 },
  portalOverlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: OVERLAY_Z.tooltip,
  },
  content: {
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderRadius: 14,
    backgroundColor: theme.colors.popover,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.popoverBorder,
    ...theme.shadow.md,
    zIndex: 1000,
    _web: { overflowWrap: "anywhere" },
  },
}));
