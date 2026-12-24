import { describe, expect, it } from "vitest";
import {
  allocateGlobalCardHeights,
  computeGlobalCardBudget,
  FOOTER_CHROME_RESERVE,
  GLOBAL_CARD_HEADER_HEIGHT,
  MIN_TOP_SECTION_SHARE,
  TOP_CHROME_RESERVE,
} from "./global-card-budget";

describe("global-card-budget", () => {
  it("always reserves at least 25% of sidebar height plus chrome for the top workspace switcher", () => {
    const sidebarHeight = 900;
    const budget = computeGlobalCardBudget({ sidebarHeight, shownCount: 2 });
    const chrome = TOP_CHROME_RESERVE + FOOTER_CHROME_RESERVE + 2 * GLOBAL_CARD_HEADER_HEIGHT;
    const topRemaining = sidebarHeight - chrome - budget;
    expect(topRemaining).toBeGreaterThanOrEqual(sidebarHeight * MIN_TOP_SECTION_SHARE);
    expect(budget).toBe(900 - 225 - (56 + 72 + 88));
  });

  it("clamps an oversized dragged Open Questions card while preserving a compact Live Previews card", () => {
    const budget = computeGlobalCardBudget({ sidebarHeight: 900, shownCount: 2 }); // 459
    const allocation = allocateGlobalCardHeights({
      totalBodyBudget: budget,
      defaultMaxBodyHeight: 225,
      expandedKinds: ["globalPreviews", "globalQuestions"],
      draggedHeights: { globalQuestions: 700 },
      contentHeights: { globalPreviews: 96, globalQuestions: 800 },
    });

    // Live previews keeps all 96px it needs; Open questions absorbs the clamp to 363px.
    expect(allocation.globalQuestions.maxHeight).toBe(budget - 96);
    expect(allocation.globalQuestions.maxDraggable).toBe(budget - 96);
    expect(allocation.globalPreviews.maxHeight).toBe(96);
    expect(96 + allocation.globalQuestions.maxHeight).toBeLessThanOrEqual(budget);

    // When Live previews adds another row (150px), Open questions automatically yields room.
    const grown = allocateGlobalCardHeights({
      totalBodyBudget: budget,
      defaultMaxBodyHeight: 225,
      expandedKinds: ["globalPreviews", "globalQuestions"],
      draggedHeights: { globalQuestions: 700 },
      contentHeights: { globalPreviews: 150, globalQuestions: 800 },
    });
    expect(grown.globalPreviews.maxHeight).toBe(150);
    expect(grown.globalQuestions.maxHeight).toBe(budget - 150);
    expect(grown.globalPreviews.maxHeight + grown.globalQuestions.maxHeight).toBeLessThanOrEqual(
      budget,
    );
  });

  it("caps two oversized dragged cards together so their combined height never exceeds the shared budget", () => {
    const budget = computeGlobalCardBudget({ sidebarHeight: 900, shownCount: 2 }); // 459
    const allocation = allocateGlobalCardHeights({
      totalBodyBudget: budget,
      defaultMaxBodyHeight: 225,
      expandedKinds: ["globalPreviews", "globalQuestions"],
      draggedHeights: { globalPreviews: 500, globalQuestions: 500 },
      contentHeights: { globalPreviews: 400, globalQuestions: 800 },
    });

    const combined = allocation.globalPreviews.maxHeight + allocation.globalQuestions.maxHeight;
    expect(combined).toBeLessThanOrEqual(budget);
    // Each gets an equal share (~230 / 229) and neither can drag taller while the sibling holds its share.
    expect(allocation.globalPreviews.maxHeight).toBe(230);
    expect(allocation.globalQuestions.maxHeight).toBe(229);
    expect(allocation.globalPreviews.maxDraggable).toBe(230);
    expect(allocation.globalQuestions.maxDraggable).toBe(229);
  });

  it("gives a lone expanded card the full shared budget when its sibling is collapsed", () => {
    const budget = computeGlobalCardBudget({ sidebarHeight: 900, shownCount: 2 }); // 459
    const allocation = allocateGlobalCardHeights({
      totalBodyBudget: budget,
      defaultMaxBodyHeight: 225,
      expandedKinds: ["globalQuestions"],
      draggedHeights: { globalQuestions: 600 },
      contentHeights: { globalQuestions: 800 },
    });

    expect(allocation.globalQuestions.maxHeight).toBe(budget);
    expect(allocation.globalQuestions.maxDraggable).toBe(budget);
  });

  it("never produces negative budgets on very short viewports", () => {
    expect(computeGlobalCardBudget({ sidebarHeight: 150, shownCount: 2 })).toBe(0);
    const allocation = allocateGlobalCardHeights({
      totalBodyBudget: 0,
      defaultMaxBodyHeight: 120,
      expandedKinds: ["globalPreviews", "globalQuestions"],
      draggedHeights: { globalQuestions: 400 },
      contentHeights: { globalPreviews: 96, globalQuestions: 400 },
    });
    expect(allocation.globalPreviews.maxHeight).toBe(0);
    expect(allocation.globalQuestions.maxHeight).toBe(0);
  });
  it("lets one card grow to its own cap while the others keep the default", () => {
    // The System section holding the install card may reach half of a 900 px sidebar.
    const budget = computeGlobalCardBudget({ sidebarHeight: 900, shownCount: 2 }); // 459
    const allocation = allocateGlobalCardHeights({
      totalBodyBudget: budget,
      defaultMaxBodyHeight: 225,
      maxBodyHeights: { globalSystem: 450 },
      expandedKinds: ["globalSystem"],
      draggedHeights: {},
      contentHeights: { globalSystem: 330 },
    });
    expect(allocation.globalSystem.maxHeight).toBe(450);
    const both = allocateGlobalCardHeights({
      totalBodyBudget: budget,
      defaultMaxBodyHeight: 225,
      maxBodyHeights: { globalSystem: 450 },
      expandedKinds: ["globalSystem", "globalQuestions"],
      draggedHeights: {},
      contentHeights: { globalSystem: 330, globalQuestions: 600 },
    });
    // Open questions keeps its 225 cap; the shared budget still holds.
    expect(both.globalQuestions.maxHeight).toBeLessThanOrEqual(225);
    expect(both.globalSystem.maxHeight + both.globalQuestions.maxHeight).toBeLessThanOrEqual(
      budget,
    );
  });
});
