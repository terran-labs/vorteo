import { createPortal } from "react-dom";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { AlertTriangle, Zap } from "lucide-react-native";
import { documentSource, isLocalRecovery } from "./live-dev-document.web";
import { useLiveDevButton } from "./live-dev-button";

export interface LabPageStatusProps {
  ready: boolean;
  locked?: boolean;
  serverState?: "stopped" | "starting" | "ready" | "failed" | null;
  serverDetail?: string | null;
  httpsOrigin?: string | null;
  onUnlock?: () => void;
}

const MARKER_POSITION_STORAGE_KEY = "vorteo.live-dev-marker.position";
const DRAG_THRESHOLD_PX = 6;
const MARKER_EDGE_MARGIN = 8;

type HorizontalAnchor = "left" | "right";
type VerticalAnchor = "top" | "bottom";

interface CornerMarkerPosition {
  anchorX: HorizontalAnchor;
  offsetX: number;
  anchorY: VerticalAnchor;
  offsetY: number;
}

interface LegacyMarkerPosition {
  x: number;
  y: number;
}

function readMarkerDimensions(marker: HTMLDetailsElement): { width: number; height: number } {
  const summary = marker.querySelector("summary");
  const rect = (summary ?? marker).getBoundingClientRect();
  return {
    width: rect.width || 32,
    height: rect.height || 32,
  };
}

function clampCornerPosition(
  position: CornerMarkerPosition,
  markerWidth: number,
  markerHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): CornerMarkerPosition {
  const maxOffsetX = Math.max(MARKER_EDGE_MARGIN, viewportWidth - markerWidth - MARKER_EDGE_MARGIN);
  const maxOffsetY = Math.max(
    MARKER_EDGE_MARGIN,
    viewportHeight - markerHeight - MARKER_EDGE_MARGIN,
  );
  return {
    anchorX: position.anchorX,
    offsetX: Math.min(Math.max(position.offsetX, MARKER_EDGE_MARGIN), maxOffsetX),
    anchorY: position.anchorY,
    offsetY: Math.min(Math.max(position.offsetY, MARKER_EDGE_MARGIN), maxOffsetY),
  };
}

function markerPositionFromCoords(
  left: number,
  top: number,
  markerWidth: number,
  markerHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): CornerMarkerPosition {
  const maxLeft = Math.max(MARKER_EDGE_MARGIN, viewportWidth - markerWidth - MARKER_EDGE_MARGIN);
  const maxTop = Math.max(MARKER_EDGE_MARGIN, viewportHeight - markerHeight - MARKER_EDGE_MARGIN);
  const clampedLeft = Math.min(Math.max(left, MARKER_EDGE_MARGIN), maxLeft);
  const clampedTop = Math.min(Math.max(top, MARKER_EDGE_MARGIN), maxTop);
  const anchorX: HorizontalAnchor =
    clampedLeft + markerWidth / 2 >= viewportWidth / 2 ? "right" : "left";
  const anchorY: VerticalAnchor =
    clampedTop + markerHeight / 2 >= viewportHeight / 2 ? "bottom" : "top";
  const offsetX = anchorX === "left" ? clampedLeft : viewportWidth - (clampedLeft + markerWidth);
  const offsetY = anchorY === "top" ? clampedTop : viewportHeight - (clampedTop + markerHeight);
  return clampCornerPosition(
    { anchorX, offsetX, anchorY, offsetY },
    markerWidth,
    markerHeight,
    viewportWidth,
    viewportHeight,
  );
}

function isHorizontalAnchor(value: unknown): value is HorizontalAnchor {
  return value === "left" || value === "right";
}

function isVerticalAnchor(value: unknown): value is VerticalAnchor {
  return value === "top" || value === "bottom";
}

function parseStoredMarkerPosition(
  parsed: Partial<CornerMarkerPosition & LegacyMarkerPosition>,
  markerWidth: number,
  markerHeight: number,
): CornerMarkerPosition | null {
  if (
    isHorizontalAnchor(parsed.anchorX) &&
    isVerticalAnchor(parsed.anchorY) &&
    typeof parsed.offsetX === "number" &&
    typeof parsed.offsetY === "number" &&
    Number.isFinite(parsed.offsetX) &&
    Number.isFinite(parsed.offsetY)
  ) {
    return {
      anchorX: parsed.anchorX,
      offsetX: parsed.offsetX,
      anchorY: parsed.anchorY,
      offsetY: parsed.offsetY,
    };
  }
  if (
    typeof parsed.x === "number" &&
    typeof parsed.y === "number" &&
    Number.isFinite(parsed.x) &&
    Number.isFinite(parsed.y)
  ) {
    return markerPositionFromCoords(
      parsed.x,
      parsed.y,
      markerWidth,
      markerHeight,
      window.innerWidth,
      window.innerHeight,
    );
  }
  return null;
}

function readStoredMarkerPosition(
  markerWidth: number,
  markerHeight: number,
): CornerMarkerPosition | null {
  try {
    const raw = window.localStorage.getItem(MARKER_POSITION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CornerMarkerPosition & LegacyMarkerPosition>;
    return parseStoredMarkerPosition(parsed, markerWidth, markerHeight);
  } catch {
    return null;
  }
}

function writeStoredMarkerPosition(position: CornerMarkerPosition): void {
  try {
    window.localStorage.setItem(MARKER_POSITION_STORAGE_KEY, JSON.stringify(position));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function applyMarkerPosition(
  marker: HTMLDetailsElement,
  position: CornerMarkerPosition,
): CornerMarkerPosition {
  const { width, height } = readMarkerDimensions(marker);
  const clamped = clampCornerPosition(
    position,
    width,
    height,
    window.innerWidth,
    window.innerHeight,
  );
  marker.style.left = clamped.anchorX === "left" ? `${clamped.offsetX}px` : "auto";
  marker.style.right = clamped.anchorX === "right" ? `${clamped.offsetX}px` : "auto";
  marker.style.top = clamped.anchorY === "top" ? `${clamped.offsetY}px` : "auto";
  marker.style.bottom = clamped.anchorY === "bottom" ? `${clamped.offsetY}px` : "auto";

  const left =
    clamped.anchorX === "left" ? clamped.offsetX : window.innerWidth - clamped.offsetX - width;
  const top =
    clamped.anchorY === "top" ? clamped.offsetY : window.innerHeight - clamped.offsetY - height;
  const panel = marker.querySelector<HTMLElement>(".vldm-panel, [data-live-dev-panel]");
  if (panel) {
    const openRight = left + width / 2 < window.innerWidth / 2;
    const openBelow = top < 240;
    panel.style.left = openRight ? "0px" : "auto";
    panel.style.right = openRight ? "auto" : "0px";
    panel.style.top = openBelow ? `${height + 12}px` : "auto";
    panel.style.bottom = openBelow ? "auto" : `${height + 12}px`;
  }
  return clamped;
}

/**
 * Makes a Live dev floating marker draggable via mouse or touch while preserving tap-to-open.
 * Anchors the saved position to the nearest viewport corner across reloads and resizes.
 */
export function attachDraggableMarker(marker: HTMLDetailsElement): () => void {
  const summary = marker.querySelector("summary");
  if (!summary) return () => {};

  summary.style.touchAction = "none";
  summary.style.userSelect = "none";
  summary.style.cursor = "grab";

  const initialDimensions = readMarkerDimensions(marker);
  let currentPosition = readStoredMarkerPosition(initialDimensions.width, initialDimensions.height);
  if (currentPosition) {
    applyMarkerPosition(marker, currentPosition);
  }

  let drag: {
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null = null;
  let suppressClick = false;

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    const rect = marker.getBoundingClientRect();
    drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: rect.left,
      originY: rect.top,
      moved: false,
    };
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      drag.moved = true;
      suppressClick = true;
      if (marker.open) marker.open = false;
      summary.style.cursor = "grabbing";
      try {
        summary.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic events in tests may not have an active browser pointer capture.
      }
    }
    event.preventDefault();
    const { width, height } = readMarkerDimensions(marker);
    const nextPosition = markerPositionFromCoords(
      drag.originX + dx,
      drag.originY + dy,
      width,
      height,
      window.innerWidth,
      window.innerHeight,
    );
    currentPosition = applyMarkerPosition(marker, nextPosition);
  };

  const finishDrag = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const wasMoved = drag.moved;
    drag = null;
    summary.style.cursor = "grab";
    if (wasMoved && currentPosition) {
      writeStoredMarkerPosition(currentPosition);
    }
  };

  const onClick = (event: MouseEvent) => {
    if (!suppressClick) return;
    suppressClick = false;
    event.preventDefault();
    event.stopPropagation();
  };

  const onResize = () => {
    if (!currentPosition) return;
    applyMarkerPosition(marker, currentPosition);
  };

  summary.addEventListener("pointerdown", onPointerDown);
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", finishDrag);
  window.addEventListener("pointercancel", finishDrag);
  summary.addEventListener("click", onClick);
  window.addEventListener("resize", onResize);

  return () => {
    summary.removeEventListener("pointerdown", onPointerDown);
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", finishDrag);
    window.removeEventListener("pointercancel", finishDrag);
    summary.removeEventListener("click", onClick);
    window.removeEventListener("resize", onResize);
  };
}

const TONES = {
  success: "var(--vorteo-status-success,#8fbf8a)",
  warning: "var(--vorteo-status-warning,#f59e0b)",
  danger: "var(--vorteo-status-danger,#ef4444)",
} as const;

const TRIGGER_BASE = {
  listStyle: "none",
  cursor: "pointer",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  width: 32,
  height: 32,
  borderRadius: "50%",
  background: "var(--vorteo-floating-background,#161110)",
  border: "1px solid var(--vorteo-floating-border,#3b2a20)",
  boxShadow: "0 4px 8px rgba(0,0,0,.2)",
} as const;

const PANEL_BASE = {
  position: "absolute",
  right: 0,
  bottom: 44,
  width: 300,
  maxWidth: "85vw",
  padding: "14px 16px",
  borderRadius: 14,
  background: "var(--vorteo-floating-background,#161110)",
  border: "1px solid var(--vorteo-floating-border,#3b2a20)",
  boxShadow: "0 4px 12px rgba(0,0,0,.28)",
} as const;

const TITLE_BASE = { fontWeight: 600, margin: "0 0 6px" } as const;

const styles = {
  marker: {
    position: "fixed",
    right: 12,
    bottom: 12,
    zIndex: 2147483647,
    color: "var(--vorteo-floating-foreground,#f2ece8)",
    font: "400 13px/1.45 var(--paseo-ui-font,system-ui),system-ui,sans-serif",
  },
  body: { margin: "0 0 8px", color: "var(--vorteo-floating-muted,#c9bbb2)" },
  recovery: { margin: "0 0 10px", color: "var(--vorteo-floating-foreground,#f2ece8)" },
  actions: { display: "flex", flexWrap: "wrap", gap: "6px 12px" },
  link: {
    color: "var(--vorteo-floating-accent,#c96a3e)",
    fontWeight: 500,
    textDecoration: "none",
  },
  actionButton: {
    background: "none",
    border: "none",
    padding: 0,
    font: "inherit",
    fontWeight: 500,
    color: "var(--vorteo-floating-accent,#c96a3e)",
    cursor: "pointer",
  },
} as const;

const TRIGGER_STYLES = {
  success: TRIGGER_BASE,
  warning: {
    ...TRIGGER_BASE,
    border: `1px solid ${TONES.warning}`,
    boxShadow: "0 0 0 2px rgba(245,158,11,.22), 0 4px 10px rgba(0,0,0,.28)",
  },
  danger: {
    ...TRIGGER_BASE,
    border: `1px solid ${TONES.danger}`,
    boxShadow: "0 0 0 2px rgba(239,68,68,.24), 0 4px 10px rgba(0,0,0,.28)",
  },
} as const;

const PANEL_STYLES = {
  success: PANEL_BASE,
  warning: { ...PANEL_BASE, border: `1px solid ${TONES.warning}` },
  danger: { ...PANEL_BASE, border: `1px solid ${TONES.danger}` },
} as const;

const TITLE_STYLES = {
  success: TITLE_BASE,
  warning: { ...TITLE_BASE, color: TONES.warning },
  danger: { ...TITLE_BASE, color: TONES.danger },
} as const;

export function labPageDescription() {
  switch (documentSource()) {
    case "live":
      return "This tab loaded the live checkout. Interface edits appear here through Fast Refresh.";
    case "static":
      return "This tab loaded the static fallback interface instead of Live dev. Live edits are not shown here.";
    default:
      return "This tab’s interface source could not be verified.";
  }
}

function isSafeHttpsOrigin(value: string | null | undefined): value is string {
  if (!value) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

interface ClientIndicatorCopy {
  state: "live" | "locked" | "local" | "starting" | "down" | "static";
  tone: "success" | "warning" | "danger";
  title: string;
  body: string;
  detail: string | null;
  recovery: string | null;
}

function resolveClientIndicator({
  source,
  local,
  locked,
  serverState,
  serverDetail,
}: {
  source: "live" | "static" | undefined;
  local: boolean;
  locked: boolean;
  serverState: LabPageStatusProps["serverState"];
  serverDetail: string | null | undefined;
}): ClientIndicatorCopy {
  if (source === "live") {
    return {
      state: "live",
      tone: "success",
      title: "Live dev",
      body: "This tab runs the Host's live checkout. Edits appear within seconds through Fast Refresh.",
      detail: null,
      recovery: null,
    };
  }
  if (local) {
    return {
      state: "local",
      tone: "warning",
      title: "Non-dev fallback: Local recovery address",
      body: "Local loopback addresses (localhost / 127.0.0.1) always serve the static release bundle as a safe recovery path.",
      detail: null,
      recovery: "Open this installation's HTTPS address in this browser to use Live dev.",
    };
  }
  if (locked) {
    return {
      state: "locked",
      tone: "warning",
      title: "Non-dev fallback: Owner session locked",
      body: "This tab loaded the static release bundle instead of Live dev because this browser does not have an active owner session cookie.",
      detail: null,
      recovery:
        "Unlock with your owner password to switch back to Live dev. Once unlocked, this browser stays signed in automatically.",
    };
  }
  if (serverState === "failed" || serverState === "stopped") {
    return {
      state: "down",
      tone: "danger",
      title: "Non-dev fallback: Live dev is unavailable",
      body: "The Live dev server is stopped or failed to start, so this tab loaded the static release bundle.",
      detail: serverDetail ?? null,
      recovery:
        "Open Installation settings to inspect the Live dev status or restart it, then select Retry Live dev once it is running.",
    };
  }
  if (serverState === "starting") {
    return {
      state: "starting",
      tone: "warning",
      title: "Non-dev fallback: Live dev is starting",
      body: "The Live dev server or live checkout is still starting up, so this tab loaded the static release bundle.",
      detail: serverDetail ?? null,
      recovery:
        "Wait a few seconds for startup to finish (this tab will also switch automatically once ready), or select Retry Live dev below.",
    };
  }
  return {
    state: "static",
    tone: "warning",
    title: "Non-dev fallback: Static release bundle",
    body: "This tab loaded the static release bundle instead of Live dev, so live edits are not shown here.",
    detail: null,
    recovery: "Select Return to Live dev below (or open /?interface=live) to switch back.",
  };
}

function PrimaryAction({
  state,
  httpsOrigin,
  onUnlock,
  hasUnlockHandler,
}: {
  state: ClientIndicatorCopy["state"];
  httpsOrigin: string | null;
  onUnlock: () => void;
  hasUnlockHandler: boolean;
}) {
  if (state === "locked") {
    if (hasUnlockHandler) {
      return (
        <button
          type="button"
          data-live-dev-unlock="true"
          style={styles.actionButton}
          onClick={onUnlock}
        >
          Unlock for Live dev
        </button>
      );
    }
    return (
      <a style={styles.link} href="/settings/general">
        Unlock for Live dev
      </a>
    );
  }
  if (state === "local") {
    if (!isSafeHttpsOrigin(httpsOrigin)) return null;
    return (
      <a style={styles.link} href={httpsOrigin}>
        Open HTTPS address
      </a>
    );
  }
  if (state === "live") {
    return (
      <a style={styles.link} href="/?interface=safe">
        Use the static interface
      </a>
    );
  }
  const label = state === "static" ? "Return to Live dev" : "Retry Live dev";
  return (
    <a style={styles.link} href="/?interface=live">
      {label}
    </a>
  );
}

// A document opened before owner unlock has no coordinator-injected control unless a returning-owner
// hint cookie was present. Keep the coordinator's control when present (enhancing it with dragging
// and in-place unlock), and render a matching floating fallback warning otherwise.
export function LabPageStatus({
  ready,
  locked = false,
  serverState = null,
  serverDetail = null,
  httpsOrigin = null,
  onUnlock,
}: LabPageStatusProps) {
  useEffect(() => {
    const marker = document.getElementById("vorteo-live-dev-marker")?.dataset.state;
    if (!ready || locked || marker === "safe" || documentSource() === "live" || isLocalRecovery()) {
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    // Unlocking or restoring an owner session can leave the already-loaded document static.
    // Ask the normal route what it would serve before replacing the current document.
    async function check() {
      try {
        if (document.visibilityState === "visible") {
          const response = await fetch(location.href, {
            headers: { Accept: "text/html" },
            cache: "no-store",
            redirect: "error",
            signal: controller.signal,
          });
          if (response.ok && response.headers.get("content-type")?.includes("text/html")) {
            const html = await response.text();
            if (controller.signal.aborted) return;
            if (html.includes('<details id="vorteo-live-dev-marker" data-state="live">')) {
              location.reload();
              return;
            }
            if (html.includes('<details id="vorteo-live-dev-marker" data-state="safe">')) return;
          }
        }
      } catch {
        // A temporarily disconnected tab retries when the coordinator is reachable again.
      }
      if (!controller.signal.aborted) timer = setTimeout(check, 15000);
    }
    void check();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [ready, locked]);

  const ref = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    const dismiss = (event: PointerEvent | KeyboardEvent) => {
      const panel = ref.current;
      if (!panel?.open) return;
      if (
        event instanceof KeyboardEvent
          ? event.key === "Escape"
          : !panel.contains(event.target as Node)
      ) {
        panel.open = false;
      }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", dismiss);
    };
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const coordinatorMarker = document.getElementById(
      "vorteo-live-dev-marker",
    ) as HTMLDetailsElement | null;
    const marker = coordinatorMarker ?? ref.current;
    if (!marker) return;
    const detachDrag = attachDraggableMarker(marker);
    if (!coordinatorMarker || !onUnlock) return detachDrag;
    const handleUnlockClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest('[data-live-dev-unlock="true"]')) return;
      event.preventDefault();
      coordinatorMarker.open = false;
      onUnlock();
    };
    coordinatorMarker.addEventListener("click", handleUnlockClick);
    return () => {
      coordinatorMarker.removeEventListener("click", handleUnlockClick);
      detachDrag();
    };
  }, [onUnlock]);

  // A healthy live page needs no floating button while a sidebar draws the Live dev mark.
  // Everything else gets the button back: a sidebar that is not drawn or that a live edit
  // broke, and the app itself stopping, because the button works without the app.
  const markDrawn = useLiveDevButton((button) => button.marks > 0);
  const healthy = ready && !locked && markDrawn && documentSource() === "live";
  useLayoutEffect(() => {
    const marker = document.getElementById("vorteo-live-dev-marker");
    if (!healthy || !marker) return;
    marker.hidden = true;
    return () => {
      marker.hidden = false;
    };
  }, [healthy]);

  // Read after every draw, because the coordinator's button stands outside React.
  useEffect(() => {
    const button = document.getElementById("vorteo-live-dev-marker") ?? ref.current;
    useLiveDevButton.setState({ shown: button !== null && !button.hidden });
  });
  useEffect(() => () => useLiveDevButton.setState({ shown: false }), []);

  const openUnlock = useCallback(() => {
    if (ref.current) ref.current.open = false;
    onUnlock?.();
  }, [onUnlock]);

  if (
    healthy ||
    typeof document === "undefined" ||
    document.getElementById("vorteo-live-dev-marker")
  )
    return null;

  const copy = resolveClientIndicator({
    source: documentSource(),
    local: isLocalRecovery(),
    locked,
    serverState,
    serverDetail,
  });
  const Icon = copy.state === "live" ? Zap : AlertTriangle;

  return createPortal(
    <details
      ref={ref}
      data-vorteo-lab-status="client"
      data-state={copy.state}
      style={styles.marker}
    >
      <summary
        aria-label={`${copy.title}. Show details.`}
        title={copy.title}
        style={TRIGGER_STYLES[copy.tone]}
      >
        <Icon size={16} color={TONES[copy.tone]} />
      </summary>
      <div data-live-dev-panel="" role="status" style={PANEL_STYLES[copy.tone]}>
        <p style={TITLE_STYLES[copy.tone]}>{copy.title}</p>
        <p style={styles.body}>{copy.body}</p>
        {copy.detail ? <p style={styles.body}>{copy.detail}</p> : null}
        {copy.recovery ? (
          <p style={styles.recovery}>
            <strong>How to get Live dev back:</strong> {copy.recovery}
          </p>
        ) : null}
        <div style={styles.actions}>
          <PrimaryAction
            state={copy.state}
            httpsOrigin={httpsOrigin}
            onUnlock={openUnlock}
            hasUnlockHandler={Boolean(onUnlock)}
          />
          <a style={styles.link} href="/settings/maintenance">
            Installation settings
          </a>
        </div>
      </div>
    </details>,
    document.body,
  );
}
