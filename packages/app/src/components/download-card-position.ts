import { isWeb } from "@/constants/platform";

export type HorizontalAnchor = "left" | "right";
export type VerticalAnchor = "top" | "bottom";

export interface CornerAnchorPosition {
  anchorX: HorizontalAnchor;
  offsetX: number;
  anchorY: VerticalAnchor;
  offsetY: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export interface CardSize {
  width: number;
  height: number;
}

export interface EdgeInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export const DOWNLOAD_CARD_POSITION_STORAGE_KEY = "vorteo.download-card.position";
export const DOWNLOAD_CARD_EDGE_MARGIN = 16;

export const DEFAULT_DOWNLOAD_CARD_POSITION: CornerAnchorPosition = {
  anchorX: "right",
  offsetX: DOWNLOAD_CARD_EDGE_MARGIN,
  anchorY: "bottom",
  offsetY: DOWNLOAD_CARD_EDGE_MARGIN,
};

const ZERO_INSETS: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };

function clamp(value: number, min: number, max: number): number {
  if (max <= min) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * Clamps a corner-anchored offset so the card remains completely inside the visible viewport
 * (accounting for safe-area insets and edge margins) even after the window shrinks or the card
 * grows vertically as downloads stack.
 */
export function clampCornerPosition(
  position: CornerAnchorPosition,
  card: CardSize,
  viewport: ViewportSize,
  insets: EdgeInsets = ZERO_INSETS,
  edgeMargin: number = DOWNLOAD_CARD_EDGE_MARGIN,
): CornerAnchorPosition {
  const minOffsetX = edgeMargin + (position.anchorX === "left" ? insets.left : insets.right);
  const farMarginX = edgeMargin + (position.anchorX === "left" ? insets.right : insets.left);
  const maxOffsetX = Math.max(minOffsetX, viewport.width - card.width - farMarginX);

  const minOffsetY = edgeMargin + (position.anchorY === "top" ? insets.top : insets.bottom);
  const farMarginY = edgeMargin + (position.anchorY === "top" ? insets.bottom : insets.top);
  const maxOffsetY = Math.max(minOffsetY, viewport.height - card.height - farMarginY);

  return {
    anchorX: position.anchorX,
    offsetX: Math.round(clamp(position.offsetX, minOffsetX, maxOffsetX)),
    anchorY: position.anchorY,
    offsetY: Math.round(clamp(position.offsetY, minOffsetY, maxOffsetY)),
  };
}

/**
 * Converts absolute top-left card coordinates (e.g. during or at the end of a drag) into a
 * position anchored relative to whichever viewport corner the card center is nearest to.
 */
export function cornerPositionFromCoords(
  left: number,
  top: number,
  card: CardSize,
  viewport: ViewportSize,
  insets: EdgeInsets = ZERO_INSETS,
  edgeMargin: number = DOWNLOAD_CARD_EDGE_MARGIN,
): CornerAnchorPosition {
  const minLeft = edgeMargin + insets.left;
  const maxLeft = Math.max(minLeft, viewport.width - card.width - edgeMargin - insets.right);
  const minTop = edgeMargin + insets.top;
  const maxTop = Math.max(minTop, viewport.height - card.height - edgeMargin - insets.bottom);

  const clampedLeft = clamp(left, minLeft, maxLeft);
  const clampedTop = clamp(top, minTop, maxTop);

  const anchorX: HorizontalAnchor =
    clampedLeft + card.width / 2 >= viewport.width / 2 ? "right" : "left";
  const anchorY: VerticalAnchor =
    clampedTop + card.height / 2 >= viewport.height / 2 ? "bottom" : "top";

  const offsetX = anchorX === "left" ? clampedLeft : viewport.width - (clampedLeft + card.width);
  const offsetY = anchorY === "top" ? clampedTop : viewport.height - (clampedTop + card.height);

  return clampCornerPosition(
    { anchorX, offsetX, anchorY, offsetY },
    card,
    viewport,
    insets,
    edgeMargin,
  );
}

/**
 * Resolves a corner-anchored position back to top-left viewport coordinates for initiating a drag.
 */
export function coordsFromCornerPosition(
  position: CornerAnchorPosition,
  card: CardSize,
  viewport: ViewportSize,
  insets: EdgeInsets = ZERO_INSETS,
  edgeMargin: number = DOWNLOAD_CARD_EDGE_MARGIN,
): { left: number; top: number } {
  const clamped = clampCornerPosition(position, card, viewport, insets, edgeMargin);
  const left =
    clamped.anchorX === "left" ? clamped.offsetX : viewport.width - clamped.offsetX - card.width;
  const top =
    clamped.anchorY === "top" ? clamped.offsetY : viewport.height - clamped.offsetY - card.height;
  return { left, top };
}

/**
 * Produces CSS/RN positioning edges bound to the anchored corner so stacking items grows away
 * from that corner and window resizes preserve the card's distance from its nearest corner.
 */
export function cornerAnchorStyle(
  position: CornerAnchorPosition,
  card: CardSize,
  viewport: ViewportSize,
  insets: EdgeInsets = ZERO_INSETS,
  edgeMargin: number = DOWNLOAD_CARD_EDGE_MARGIN,
): { left?: number; right?: number; top?: number; bottom?: number } {
  const clamped = clampCornerPosition(position, card, viewport, insets, edgeMargin);
  return {
    ...(clamped.anchorX === "left" ? { left: clamped.offsetX } : { right: clamped.offsetX }),
    ...(clamped.anchorY === "top" ? { top: clamped.offsetY } : { bottom: clamped.offsetY }),
  };
}

function isHorizontalAnchor(value: unknown): value is HorizontalAnchor {
  return value === "left" || value === "right";
}

function isVerticalAnchor(value: unknown): value is VerticalAnchor {
  return value === "top" || value === "bottom";
}

export function parseCornerAnchorPosition(raw: unknown): CornerAnchorPosition | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Partial<CornerAnchorPosition>;
  if (
    isHorizontalAnchor(candidate.anchorX) &&
    isVerticalAnchor(candidate.anchorY) &&
    typeof candidate.offsetX === "number" &&
    typeof candidate.offsetY === "number" &&
    Number.isFinite(candidate.offsetX) &&
    Number.isFinite(candidate.offsetY)
  ) {
    return {
      anchorX: candidate.anchorX,
      offsetX: candidate.offsetX,
      anchorY: candidate.anchorY,
      offsetY: candidate.offsetY,
    };
  }
  return null;
}

export function readStoredDownloadCardPosition(): CornerAnchorPosition {
  if (!isWeb || typeof window === "undefined") {
    return DEFAULT_DOWNLOAD_CARD_POSITION;
  }
  try {
    const raw = window.localStorage.getItem(DOWNLOAD_CARD_POSITION_STORAGE_KEY);
    if (!raw) return DEFAULT_DOWNLOAD_CARD_POSITION;
    return parseCornerAnchorPosition(JSON.parse(raw)) ?? DEFAULT_DOWNLOAD_CARD_POSITION;
  } catch {
    return DEFAULT_DOWNLOAD_CARD_POSITION;
  }
}

export function writeStoredDownloadCardPosition(position: CornerAnchorPosition): void {
  if (!isWeb || typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(DOWNLOAD_CARD_POSITION_STORAGE_KEY, JSON.stringify(position));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}
