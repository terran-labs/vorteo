import { describe, expect, it } from "vitest";
import { getDragActivationConstraints, getNativeDragPickup } from "./pointer-activation";
import { decideLongPressMove } from "@/utils/sidebar-gesture-arbitration";

const config = { movementDistance: 6, touchHoldDelayMs: 180, touchHoldTolerance: 8 };

describe("sidebar drag pickup", () => {
  it.each([
    { pickup: "atOnce", pointer: "mouse", expected: { distance: 6 } },
    { pickup: "atOnce", pointer: "touch", expected: { delay: 350, tolerance: 8 } },
    { pickup: "pressAndHold", pointer: "mouse", expected: { delay: 350, tolerance: 6 } },
    { pickup: "pressAndHold", pointer: "touch", expected: { delay: 350, tolerance: 8 } },
  ] as const)("$pickup pickup with $pointer", ({ pickup, pointer, expected }) => {
    // Sidebar lists differ in whether the row is a handle; a finger must scroll either way.
    for (const touchHold of [true, false]) {
      expect(getDragActivationConstraints(touchHold, { ...config, pickup })[pointer]).toEqual(
        expected,
      );
    }
  });

  it.each([
    { touchHold: true, expected: { delay: 180, tolerance: 8 } },
    { touchHold: false, expected: { distance: 6 } },
  ])("lists without the setting keep their touch activation", ({ touchHold, expected }) => {
    expect(getDragActivationConstraints(touchHold, config).touch).toEqual(expected);
  });

  it.each(["atOnce", "pressAndHold"] as const)(
    "%s native pickup arms after a hold and lets a moving finger scroll",
    (pickup) => {
      const { armDelayMs, armTolerance } = getNativeDragPickup(pickup);
      expect(armDelayMs).toBe(350);
      expect(
        decideLongPressMove({
          dragArmed: false,
          didStartDrag: false,
          startPoint: { x: 0, y: 0 },
          currentPoint: { x: 0, y: 9 },
          cancelSlopPx: armTolerance,
          scrollSlopPx: armTolerance,
        }),
      ).toBe("vertical_scroll");
    },
  );

  it.each([
    { pickup: "atOnce", expected: 650 },
    { pickup: "pressAndHold", expected: null },
  ] as const)("$pickup pickup context menu timer", ({ pickup, expected }) => {
    expect(getNativeDragPickup(pickup).menuDelayMs).toBe(expected);
  });
});
