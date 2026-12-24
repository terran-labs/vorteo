export type DragPickup = "atOnce" | "pressAndHold";

export const PRESS_AND_HOLD_PICKUP = {
  delayMs: 350,
  mouseTolerance: 6,
  touchTolerance: 8,
} as const;

export type PointerActivationConstraint =
  | { distance: number }
  | { delay: number; tolerance: number };

export interface DragActivationConfig {
  movementDistance: number;
  touchHoldDelayMs: number;
  touchHoldTolerance: number;
  pickup?: DragPickup;
}

export interface DragActivationConstraints {
  mouse: PointerActivationConstraint;
  touch: PointerActivationConstraint;
}

/**
 * How a drag starts on web. A list that takes a `pickup` setting drags whole rows, and a finger on
 * a row must be able to scroll the list: touch always presses and holds there, and "atOnce" only
 * lets a mouse pick a row up as soon as it moves. Lists without the setting keep a short hold on
 * touch, or movement when `touchHold` is false for a dedicated grip that does not scroll.
 */
export function getDragActivationConstraints(
  touchHold: boolean,
  config: DragActivationConfig,
): DragActivationConstraints {
  const movement = { distance: config.movementDistance };
  if (config.pickup) {
    const { delayMs, mouseTolerance, touchTolerance } = PRESS_AND_HOLD_PICKUP;
    return {
      mouse:
        config.pickup === "pressAndHold" ? { delay: delayMs, tolerance: mouseTolerance } : movement,
      touch: { delay: delayMs, tolerance: touchTolerance },
    };
  }

  const touch = touchHold
    ? { delay: config.touchHoldDelayMs, tolerance: config.touchHoldTolerance }
    : movement;

  return { mouse: movement, touch };
}

/** Native rows are always under a finger, so both settings arm after the same hold. */
export function getNativeDragPickup(pickup: DragPickup) {
  const arm = {
    armDelayMs: PRESS_AND_HOLD_PICKUP.delayMs,
    armTolerance: PRESS_AND_HOLD_PICKUP.touchTolerance,
  };
  // "atOnce" keeps the long-press menu, which opens when the armed row is held still.
  return { ...arm, menuDelayMs: pickup === "pressAndHold" ? null : 650 };
}
