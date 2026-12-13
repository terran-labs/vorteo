import { describe, expect, it } from "vitest";
import {
  DEFAULT_DOWNLOAD_CARD_POSITION,
  clampCornerPosition,
  coordsFromCornerPosition,
  cornerAnchorStyle,
  cornerPositionFromCoords,
  parseCornerAnchorPosition,
} from "./download-card-position";

const CARD = { width: 340, height: 120 };
const DESKTOP = { width: 1440, height: 900 };

describe("download card corner anchoring", () => {
  it("defaults to the lower-right corner", () => {
    expect(DEFAULT_DOWNLOAD_CARD_POSITION).toEqual({
      anchorX: "right",
      offsetX: 16,
      anchorY: "bottom",
      offsetY: 16,
    });
    expect(cornerAnchorStyle(DEFAULT_DOWNLOAD_CARD_POSITION, CARD, DESKTOP)).toEqual({
      right: 16,
      bottom: 16,
    });
  });

  it("anchors to whichever corner the card center is nearest to after dragging", () => {
    // Upper-left quadrant
    expect(cornerPositionFromCoords(40, 32, CARD, DESKTOP)).toEqual({
      anchorX: "left",
      offsetX: 40,
      anchorY: "top",
      offsetY: 32,
    });

    // Upper-right quadrant
    expect(cornerPositionFromCoords(1060, 48, CARD, DESKTOP)).toEqual({
      anchorX: "right",
      offsetX: 40,
      anchorY: "top",
      offsetY: 48,
    });

    // Lower-left quadrant
    expect(cornerPositionFromCoords(24, 720, CARD, DESKTOP)).toEqual({
      anchorX: "left",
      offsetX: 24,
      anchorY: "bottom",
      offsetY: 60,
    });

    // Lower-right quadrant
    expect(cornerPositionFromCoords(1070, 750, CARD, DESKTOP)).toEqual({
      anchorX: "right",
      offsetX: 30,
      anchorY: "bottom",
      offsetY: 30,
    });
  });

  it("preserves distance from its nearest corner across window resizes and clamps when small", () => {
    const topRight = cornerPositionFromCoords(1050, 28, CARD, DESKTOP);
    expect(topRight).toEqual({
      anchorX: "right",
      offsetX: 50,
      anchorY: "top",
      offsetY: 28,
    });

    // Window narrows: stays 50px from the right edge and 28px from the top edge
    expect(cornerAnchorStyle(topRight, CARD, { width: 900, height: 700 })).toEqual({
      right: 50,
      top: 28,
    });

    // Window shrinks tighter than offset + card width: clamps within viewport margins
    expect(cornerAnchorStyle(topRight, CARD, { width: 380, height: 300 })).toEqual({
      right: 24,
      top: 28,
    });
  });

  it("clamps dragged coordinates inside safe-area insets", () => {
    const insets = { top: 44, right: 10, bottom: 34, left: 10 };
    const topLeft = cornerPositionFromCoords(-50, -20, CARD, { width: 800, height: 600 }, insets);
    expect(topLeft).toEqual({
      anchorX: "left",
      offsetX: 26,
      anchorY: "top",
      offsetY: 60,
    });

    const roundTrip = coordsFromCornerPosition(topLeft, CARD, { width: 800, height: 600 }, insets);
    expect(roundTrip).toEqual({ left: 26, top: 60 });
  });

  it("rejects malformed stored positions", () => {
    expect(parseCornerAnchorPosition(null)).toBeNull();
    expect(parseCornerAnchorPosition({ anchorX: "center", offsetX: 10 })).toBeNull();
    expect(
      parseCornerAnchorPosition({
        anchorX: "left",
        offsetX: Number.NaN,
        anchorY: "top",
        offsetY: 16,
      }),
    ).toBeNull();
    expect(
      parseCornerAnchorPosition({
        anchorX: "left",
        offsetX: 24,
        anchorY: "bottom",
        offsetY: 32,
      }),
    ).toEqual({
      anchorX: "left",
      offsetX: 24,
      anchorY: "bottom",
      offsetY: 32,
    });
  });

  it("keeps bottom-anchored cards inside viewport when height grows from stacked downloads", () => {
    const anchoredNearBottom = {
      anchorX: "right" as const,
      offsetX: 16,
      anchorY: "bottom" as const,
      offsetY: 200,
    };
    const tallCard = { width: 340, height: 320 };
    const clamped = clampCornerPosition(anchoredNearBottom, tallCard, { width: 1000, height: 480 });
    expect(clamped.offsetY).toBe(144);
  });
});
