import { useMemo, useSyncExternalStore } from "react";
import { interfaceRect } from "@/appearance/interface-geometry";
import { useInterfaceZoom } from "@/appearance/interface-zoom";
import type { VisibleArea } from "./visible-area";

const NO_AREA: VisibleArea = { x: 0, y: 0, width: 0, height: 0, windowHeight: 0 };

/**
 * Read from the page, not the nearest provider: a sheet tells its content that no inset is left,
 * and a menu opened in there still covers the whole window.
 */
function readSafeAreas() {
  if (
    typeof window === "undefined" ||
    typeof document === "undefined" ||
    !document.body ||
    typeof window.getComputedStyle !== "function"
  ) {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }
  const probe = document.createElement("div");
  probe.style.cssText =
    "position:fixed;visibility:hidden;pointer-events:none;width:0;height:0;" +
    "padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
  document.body.appendChild(probe);
  try {
    const style = window.getComputedStyle(probe);
    const side = (value: string) => Number.parseFloat(value) || 0;
    return {
      top: side(style.paddingTop),
      right: side(style.paddingRight),
      bottom: side(style.paddingBottom),
      left: side(style.paddingLeft),
    };
  } finally {
    probe.remove();
  }
}

let safeAreas: ReturnType<typeof readSafeAreas> | null = null;
let current: VisibleArea | null = null;
const subscribers = new Set<() => void>();

/** In browser pixels; interface zoom is applied by the hook. */
function measure(): VisibleArea {
  safeAreas ??= readSafeAreas();
  const viewport = window.visualViewport;
  // The keyboard shrinks the visual viewport and Safari pans it. Pinch zoom does both as well, and
  // must not move a menu.
  const visible =
    viewport && Math.abs(viewport.scale - 1) < 0.01
      ? {
          top: viewport.offsetTop,
          left: viewport.offsetLeft,
          bottom: viewport.offsetTop + viewport.height,
          right: viewport.offsetLeft + viewport.width,
        }
      : { top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth };
  const x = Math.max(visible.left, safeAreas.left);
  const y = Math.max(visible.top, safeAreas.top);
  const right = Math.min(visible.right, window.innerWidth - safeAreas.right);
  const bottom = Math.min(visible.bottom, window.innerHeight - safeAreas.bottom);
  return {
    x,
    y,
    width: Math.max(0, right - x),
    height: Math.max(0, bottom - y),
    windowHeight: window.innerHeight,
  };
}

function refresh() {
  const next = measure();
  if (
    current &&
    current.x === next.x &&
    current.y === next.y &&
    current.width === next.width &&
    current.height === next.height &&
    current.windowHeight === next.windowHeight
  ) {
    return;
  }
  current = next;
  for (const subscriber of subscribers) subscriber();
}

/** Safe areas change with the window, as when a phone folds; panning leaves them alone. */
function handleResize() {
  safeAreas = null;
  refresh();
}

function subscribe(callback: () => void) {
  subscribers.add(callback);
  return () => {
    subscribers.delete(callback);
  };
}

/** The first reader starts the one set of window listeners every surface shares. */
function readArea(): VisibleArea {
  if (current) return current;
  current = measure();
  window.addEventListener("resize", handleResize);
  window.visualViewport?.addEventListener("resize", handleResize);
  window.visualViewport?.addEventListener("scroll", refresh);
  return current;
}

const subscribeNever = () => () => {};
const noArea = () => NO_AREA;

export function useVisibleArea({ active }: { active: boolean } = { active: true }): VisibleArea {
  const area = useSyncExternalStore(active ? subscribe : subscribeNever, readArea, noArea);
  const [zoom] = useInterfaceZoom();
  return useMemo(
    () => ({
      ...interfaceRect(area, zoom / 100),
      windowHeight: (area.windowHeight * 100) / zoom,
    }),
    [area, zoom],
  );
}
