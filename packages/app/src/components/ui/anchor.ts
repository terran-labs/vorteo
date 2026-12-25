import { interfaceRect } from "@/appearance/interface-geometry";
import type { View } from "react-native";

/**
 * Where a floating surface goes relative to the thing that opened it. Menus and hover cards
 * place themselves with it.
 */

export type Placement = "top" | "bottom" | "left" | "right";
export type Alignment = "start" | "center" | "end";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Size {
  width: number;
  height: number;
}

/** Gap kept between the surface and the edge of the display area. */
export const EDGE_PADDING = 8;

export function measureElement(element: View): Promise<Rect> {
  return new Promise((resolve) => {
    element.measureInWindow((x, y, width, height) => {
      resolve(interfaceRect({ x, y, width, height }));
    });
  });
}

/**
 * A surface asked to open below the trigger flips above it when it doesn't fit below *and*
 * there is more room above. Both conditions matter: flipping into a side that is equally
 * cramped just moves the clipping, so a surface taller than the whole viewport stays put.
 *
 * Horizontal flipping is opt-in, for the surfaces that open beside their trigger: hover cards
 * and submenus. It counts the offset and the edge padding, so a side that only just fits is not
 * chosen and then pushed back over the trigger.
 */
function flipPlacement(input: {
  placement: Placement;
  triggerRect: Rect;
  contentHeight: number;
  contentWidth: number;
  offset: number;
  flipHorizontal: boolean;
  displayArea: Rect;
}): Placement {
  const { placement, triggerRect, contentHeight, displayArea } = input;
  const spaceTop = triggerRect.y - displayArea.y;
  const spaceBottom = displayArea.y + displayArea.height - (triggerRect.y + triggerRect.height);

  if (placement === "bottom" && spaceBottom < contentHeight && spaceTop > spaceBottom) {
    return "top";
  }
  if (placement === "top" && spaceTop < contentHeight && spaceBottom > spaceTop) {
    return "bottom";
  }
  if (input.flipHorizontal) {
    const spaceLeft = triggerRect.x - displayArea.x;
    const spaceRight = displayArea.x + displayArea.width - (triggerRect.x + triggerRect.width);
    const needed = input.contentWidth + input.offset + EDGE_PADDING;
    if (placement === "right" && spaceRight < needed && spaceLeft > spaceRight) return "left";
    if (placement === "left" && spaceLeft < needed && spaceRight > spaceLeft) return "right";
  }
  return placement;
}

/** Where the surface's top-left corner lands, before it is pulled back inside the display area. */
function anchorToPlacement(input: {
  placement: Placement;
  triggerRect: Rect;
  contentSize: Size;
  alignment: Alignment;
  offset: number;
}): { x: number; y: number } {
  const { placement, triggerRect, contentSize, alignment, offset } = input;

  if (placement === "left") {
    return { x: triggerRect.x - contentSize.width - offset, y: triggerRect.y };
  }
  if (placement === "right") {
    return { x: triggerRect.x + triggerRect.width + offset, y: triggerRect.y };
  }

  const y =
    placement === "bottom"
      ? triggerRect.y + triggerRect.height + offset
      : triggerRect.y - contentSize.height - offset;

  // Vertical placements align horizontally against the trigger; side placements sit flush
  // with its top edge and ignore alignment entirely.
  if (alignment === "start") {
    return { x: triggerRect.x, y };
  }
  if (alignment === "end") {
    return { x: triggerRect.x + triggerRect.width - contentSize.width, y };
  }
  return { x: triggerRect.x + (triggerRect.width - contentSize.width) / 2, y };
}

function clampToDisplayArea(input: {
  x: number;
  y: number;
  contentSize: Size;
  displayArea: Rect;
}): { x: number; y: number } {
  const { x, y, contentSize, displayArea } = input;
  return {
    x: Math.max(
      displayArea.x + EDGE_PADDING,
      Math.min(displayArea.x + displayArea.width - contentSize.width - EDGE_PADDING, x),
    ),
    y: Math.max(
      displayArea.y + EDGE_PADDING,
      Math.min(displayArea.y + displayArea.height - contentSize.height - EDGE_PADDING, y),
    ),
  };
}

/**
 * A surface beside its trigger that fits on neither side is pulled back over the trigger. This
 * moves it below the trigger instead, or above when only that has room, so the row that opened a
 * submenu stays in sight and under the pointer.
 */
function clearTrigger(input: {
  y: number;
  triggerRect: Rect;
  contentHeight: number;
  displayArea: Rect;
}): number {
  const { y, triggerRect, contentHeight, displayArea } = input;
  const below = triggerRect.y + triggerRect.height;
  const above = triggerRect.y - contentHeight;
  if (below + contentHeight <= displayArea.y + displayArea.height - EDGE_PADDING) return below;
  if (above >= displayArea.y + EDGE_PADDING) return above;
  return y;
}

export function computePosition({
  triggerRect,
  contentSize,
  displayArea,
  placement,
  alignment,
  offset,
  flipHorizontal = false,
  keepTriggerClear = false,
}: {
  triggerRect: Rect;
  contentSize: Size;
  displayArea: Rect;
  placement: Placement;
  alignment: Alignment;
  offset: number;
  /** Lets a surface beside its trigger open on the other side when only that has room. */
  flipHorizontal?: boolean;
  /** Puts a surface that fits on neither side below or above its trigger, not over it. */
  keepTriggerClear?: boolean;
}): { x: number; y: number; actualPlacement: Placement } {
  const actualPlacement = flipPlacement({
    placement,
    triggerRect,
    contentHeight: contentSize.height,
    contentWidth: contentSize.width,
    offset,
    flipHorizontal,
    displayArea,
  });
  const anchored = anchorToPlacement({
    placement: actualPlacement,
    triggerRect,
    contentSize,
    alignment,
    offset,
  });
  const beside = actualPlacement === "left" || actualPlacement === "right";
  const clamped = clampToDisplayArea({ ...anchored, contentSize, displayArea });
  if (keepTriggerClear && beside && clamped.x !== anchored.x) {
    clamped.y = clearTrigger({
      y: clamped.y,
      triggerRect,
      contentHeight: contentSize.height,
      displayArea,
    });
  }
  return { ...clamped, actualPlacement };
}

export function getTransformOrigin(
  placement: Placement,
  alignment: Alignment,
): [number | string, number | string, number] {
  let vertical: number | string;
  if (placement === "bottom") vertical = 0;
  else if (placement === "top") vertical = "100%";
  else vertical = "50%";

  let horizontal: number | string;
  if (alignment === "start") horizontal = 0;
  else if (alignment === "end") horizontal = "100%";
  else horizontal = "50%";

  // Native theme updates can bypass RN's JS string preprocessing. Supply the native
  // array shape directly; Reanimated's web style builder also accepts this form.
  return [horizontal, vertical, 0];
}
