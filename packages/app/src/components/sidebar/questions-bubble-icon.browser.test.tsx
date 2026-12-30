import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { i18n } from "@/i18n/i18next";
import { SidebarGraphsPageRow } from "@/graph-flows/sidebar-row";
import { QuestionsBubbleIcon } from "./questions-bubble-icon";
import { SidebarPageGrid } from "./sidebar-page-grid";

const mocks = vi.hoisted(() => ({
  openFactories: vi.fn(),
  navigate: vi.fn(),
  factories: {
    shown: true,
    selected: false,
    title: "All Factories",
    label: "All Factories · 34 issues",
    status: null,
    total: 34,
    notOn: "warning" as "warning" | "error" | "success" | null,
    open: () => mocks.openFactories(),
  },
}));

vi.mock("expo-router", () => ({
  router: { navigate: mocks.navigate },
  usePathname: () => "/",
}));
vi.mock("@/graph-flows/availability", () => ({
  useGraphFlowsServerId: () => "srv-1",
}));
vi.mock("@/components/sidebar/factory-page-row", () => ({
  useAllFactoriesLink: () => mocks.factories,
}));

const ROW_STYLE = { display: "flex", gap: 16, padding: 16 } as const;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  void i18n;
  mocks.openFactories.mockReset();
  mocks.navigate.mockReset();
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("QuestionsBubbleIcon and static Graphs sidebar row", () => {
  it("caps 999 to 99+ inside the bubble bounds at 19px, 20px, and 22px and only shows a green dot when unread", async () => {
    await page.viewport(640, 480);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <div style={ROW_STYLE}>
            <div data-testid="bubble-19">
              <QuestionsBubbleIcon
                count={999}
                size={19}
                state="success"
                countTestID="bubble-19-count"
              />
            </div>
            <div data-testid="bubble-20">
              <QuestionsBubbleIcon
                count={999}
                size={20}
                state="success"
                countTestID="bubble-20-count"
              />
            </div>
            <div data-testid="bubble-22">
              <QuestionsBubbleIcon
                count={999}
                size={22}
                state={null}
                countTestID="bubble-22-count"
              />
            </div>
          </div>,
        );
      });

      for (const size of [19, 20, 22]) {
        const wrap = container.querySelector(`[data-testid="bubble-${size}"]`) as HTMLElement;
        const countEl = container.querySelector(
          `[data-testid="bubble-${size}-count"]`,
        ) as HTMLElement;
        const bubbleBox = wrap.firstElementChild as HTMLElement;
        expect(countEl.textContent).toBe("99+");
        const boxRect = bubbleBox.getBoundingClientRect();
        const textRect = countEl.getBoundingClientRect();
        expect(Math.round(boxRect.width)).toBe(size);
        expect(Math.round(boxRect.height)).toBe(size);
        // Text stays strictly inside the speech-bubble frame with no horizontal overflow.
        expect(textRect.left).toBeGreaterThanOrEqual(boxRect.left);
        expect(textRect.right).toBeLessThanOrEqual(boxRect.right);
        expect(textRect.top).toBeGreaterThanOrEqual(boxRect.top);
        expect(textRect.bottom).toBeLessThanOrEqual(boxRect.bottom);
      }

      expect(container.querySelector('[data-testid="bubble-19-count-dot"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="bubble-20-count-dot"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="bubble-22-count-dot"]')).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it("renders Graphs in the sidebar grid as a static line-art icon without counts or status dots", async () => {
    await page.viewport(640, 480);
    const container = document.createElement("div");
    container.style.width = "300px";
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <SidebarPageGrid>
            <SidebarGraphsPageRow />
          </SidebarPageGrid>,
        );
      });

      const row = container.querySelector('[data-testid="sidebar-graphs"]') as HTMLElement | null;
      expect(row).not.toBeNull();
      expect(row!.textContent).toBe("Graphs");
      expect(row!.textContent).not.toContain("34");
      expect(row!.getAttribute("aria-label")).toContain("Graphs");
    } finally {
      act(() => root.unmount());
    }
  });
});
