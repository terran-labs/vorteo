import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { attachDraggableMarker, LabPageStatus } from "./lab-page-status.web";
import { registerLiveDevMark, useLiveDevButton } from "./live-dev-button";

const STORAGE_KEY = "vorteo.live-dev-marker.position";

let cleanup: (() => void) | null = null;
let marker: HTMLDetailsElement | null = null;

function createMarker(): HTMLDetailsElement {
  const details = document.createElement("details");
  details.id = "vorteo-live-dev-marker";
  details.style.position = "fixed";
  details.style.right = "12px";
  details.style.bottom = "12px";
  const summary = document.createElement("summary");
  summary.style.width = "36px";
  summary.style.height = "36px";
  summary.textContent = "Live";
  const panel = document.createElement("div");
  panel.className = "vldm-panel";
  panel.textContent = "Live dev details";
  details.append(summary, panel);
  document.body.appendChild(details);
  return details;
}

function dragMarkerBy(target: HTMLDetailsElement, dx: number, dy: number): void {
  const summary = target.querySelector("summary")!;
  const startRect = target.getBoundingClientRect();
  const startX = startRect.left + 10;
  const startY = startRect.top + 10;
  summary.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      clientX: startX,
      clientY: startY,
    }),
  );
  window.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      pointerId: 1,
      pointerType: "mouse",
      clientX: startX + dx,
      clientY: startY + dy,
    }),
  );
  window.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      pointerId: 1,
      pointerType: "mouse",
      clientX: startX + dx,
      clientY: startY + dy,
    }),
  );
}

afterEach(() => {
  cleanup?.();
  cleanup = null;
  marker?.remove();
  marker = null;
  window.localStorage.removeItem(STORAGE_KEY);
});

describe("attachDraggableMarker", () => {
  it("preserves tap-to-open and drags without opening, persisting and restoring the corner-anchored position", async () => {
    await page.viewport(800, 600);
    marker = createMarker();
    cleanup = attachDraggableMarker(marker);
    const summary = marker.querySelector("summary")!;

    // Normal click opens the details panel.
    summary.click();
    expect(marker.open).toBe(true);
    summary.click();
    expect(marker.open).toBe(false);

    // Dragging past threshold moves the marker, persists it, and suppresses click toggle.
    const startRect = marker.getBoundingClientRect();
    dragMarkerBy(marker, -120, -100);
    summary.click();
    expect(marker.open).toBe(false);

    const movedRect = marker.getBoundingClientRect();
    expect(movedRect.left).toBeLessThan(startRect.left - 50);
    expect(movedRect.top).toBeLessThan(startRect.top - 50);

    const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null") as {
      anchorX: "left" | "right";
      offsetX: number;
      anchorY: "top" | "bottom";
      offsetY: number;
    } | null;
    expect(saved).not.toBeNull();
    expect(saved!.anchorX).toBe("right");
    expect(saved!.anchorY).toBe("bottom");

    // Remounting restores the saved position.
    cleanup();
    marker.remove();
    marker = createMarker();
    cleanup = attachDraggableMarker(marker);
    const restoredRect = marker.getBoundingClientRect();
    expect(Math.round(window.innerWidth - restoredRect.right)).toBe(Math.round(saved!.offsetX));
    expect(Math.round(window.innerHeight - restoredRect.bottom)).toBe(Math.round(saved!.offsetY));
  });

  it("keeps a marker dragged near the lower-right corner anchored there when the window resizes", async () => {
    await page.viewport(800, 600);
    marker = createMarker();
    cleanup = attachDraggableMarker(marker);

    // Drag slightly inward while staying in the lower-right quadrant.
    dragMarkerBy(marker, -40, -30);
    const beforeResize = marker.getBoundingClientRect();
    const rightInsetBefore = window.innerWidth - beforeResize.right;
    const bottomInsetBefore = window.innerHeight - beforeResize.bottom;
    expect(rightInsetBefore).toBeGreaterThan(40);
    expect(bottomInsetBefore).toBeGreaterThan(30);

    // Grow the viewport: the button should stay in the lower-right corner at the same insets.
    await page.viewport(1280, 900);
    window.dispatchEvent(new Event("resize"));
    const afterGrow = marker.getBoundingClientRect();
    expect(Math.round(window.innerWidth - afterGrow.right)).toBe(Math.round(rightInsetBefore));
    expect(Math.round(window.innerHeight - afterGrow.bottom)).toBe(Math.round(bottomInsetBefore));
    expect(afterGrow.left).toBeGreaterThan(1100);
    expect(afterGrow.top).toBeGreaterThan(800);
  });

  it("anchors to the top-left corner when dragged there and migrates legacy top-left storage on resize", async () => {
    await page.viewport(800, 600);
    marker = createMarker();
    cleanup = attachDraggableMarker(marker);

    // Drag into the top-left quadrant.
    dragMarkerBy(marker, -700, -500);
    const beforeResize = marker.getBoundingClientRect();
    expect(beforeResize.left).toBeLessThan(100);
    expect(beforeResize.top).toBeLessThan(100);

    await page.viewport(1280, 900);
    window.dispatchEvent(new Event("resize"));
    const afterResize = marker.getBoundingClientRect();
    expect(Math.round(afterResize.left)).toBe(Math.round(beforeResize.left));
    expect(Math.round(afterResize.top)).toBe(Math.round(beforeResize.top));

    // Legacy { x, y } stored near the lower-right corner migrates to bottom-right anchoring.
    cleanup();
    marker.remove();
    await page.viewport(800, 600);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ x: 740, y: 540 }));
    marker = createMarker();
    cleanup = attachDraggableMarker(marker);
    const legacyBefore = marker.getBoundingClientRect();
    const legacyRightInset = window.innerWidth - legacyBefore.right;
    const legacyBottomInset = window.innerHeight - legacyBefore.bottom;

    await page.viewport(1200, 860);
    window.dispatchEvent(new Event("resize"));
    const legacyAfter = marker.getBoundingClientRect();
    expect(Math.round(window.innerWidth - legacyAfter.right)).toBe(Math.round(legacyRightInset));
    expect(Math.round(window.innerHeight - legacyAfter.bottom)).toBe(Math.round(legacyBottomInset));
  });
});

describe("LabPageStatus and the coordinator's button", () => {
  // The button is the only way to the static interface that needs no app code.
  it.each([
    { state: "live", hidden: true },
    { state: "safe", hidden: false },
    { state: "starting", hidden: false },
    { state: "down", hidden: false },
  ])("hides the $state button while healthy: $hidden", async ({ state, hidden }) => {
    marker = document.createElement("details");
    marker.id = "vorteo-live-dev-marker";
    marker.dataset.state = state;
    document.body.appendChild(marker);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const shown = () => getComputedStyle(marker!).display !== "none";
    const show = (status: ReactNode) => act(async () => root.render(status));
    let removeMark = () => {};
    try {
      // Without the sidebar's mark the button is the only sign of Live dev, so it stays.
      await show(<LabPageStatus ready />);
      expect(shown()).toBe(true);
      await act(async () => {
        removeMark = registerLiveDevMark();
      });
      expect(shown()).toBe(!hidden);
      await show(<LabPageStatus ready={false} serverState="failed" />);
      expect(shown()).toBe(true);
      await show(<LabPageStatus ready />);
      expect(shown()).toBe(!hidden);
      await show(<LabPageStatus ready locked />);
      expect(shown()).toBe(true);
      await show(<LabPageStatus ready />);
      await show(null);
      expect(shown()).toBe(true);
    } finally {
      await act(async () => {
        removeMark();
        root.unmount();
      });
      container.remove();
    }
  });
});

describe("LabPageStatus fallback warnings", () => {
  it("intercepts unlock links on a coordinator-injected locked fallback marker", async () => {
    const details = document.createElement("details");
    details.id = "vorteo-live-dev-marker";
    details.dataset.state = "locked";
    const summary = document.createElement("summary");
    summary.textContent = "Locked";
    const link = document.createElement("a");
    link.href = "/settings/general";
    link.dataset.liveDevUnlock = "true";
    link.textContent = "Unlock for Live dev";
    details.append(summary, link);
    document.body.appendChild(details);
    marker = details;

    const onUnlock = vi.fn();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<LabPageStatus ready={false} locked onUnlock={onUnlock} />);
      });
      details.open = true;
      link.click();
      expect(onUnlock).toHaveBeenCalledTimes(1);
      expect(details.open).toBe(false);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("renders a clear fallback warning with recovery instructions when no coordinator marker is present", async () => {
    const onUnlock = vi.fn();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <LabPageStatus
            ready={false}
            locked
            httpsOrigin="https://lab.example.com"
            onUnlock={onUnlock}
          />,
        );
      });
      const fallback = document.querySelector<HTMLDetailsElement>(
        '[data-vorteo-lab-status="client"]',
      );
      expect(fallback).not.toBeNull();
      expect(fallback!.textContent).toContain("Non-dev fallback:");
      expect(fallback!.textContent).toContain("How to get Live dev back:");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});

// The notices take their distance from the lower edge from this state.
it("keeps notices clear of the button in the corner", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const shown = () => useLiveDevButton.getState().shown;
  try {
    // The app draws the button itself.
    await act(async () => {
      root.render(<LabPageStatus ready={false} locked onUnlock={vi.fn()} />);
    });
    expect(shown()).toBe(true);
    await act(async () => {
      root.render(null);
    });
    expect(shown()).toBe(false);

    // The page came with the button, and hides it later.
    marker = createMarker();
    await act(async () => {
      root.render(<LabPageStatus ready={false} locked onUnlock={vi.fn()} />);
    });
    expect(shown()).toBe(true);
    marker.hidden = true;
    await act(async () => {
      root.render(<LabPageStatus ready={false} onUnlock={vi.fn()} />);
    });
    expect(shown()).toBe(false);
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});
