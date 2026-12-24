import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ZoomableViewport } from "./index.web";

const CONTENT = { width: 400, height: 300 };

let root: Root;
let mount: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // The browser refuses to capture a pointer that no real device started.
  vi.spyOn(HTMLElement.prototype, "setPointerCapture").mockImplementation(() => {});
  mount = document.createElement("div");
  Object.assign(mount.style, { width: "400px", height: "300px", display: "flex" });
  document.body.appendChild(mount);
  root = createRoot(mount);
  await act(async () =>
    root.render(
      <ZoomableViewport contentSize={CONTENT} testID="picture">
        <div data-testid="content" />
      </ZoomableViewport>,
    ),
  );
  await expect.poll(() => picture().getBoundingClientRect().width).toBeGreaterThan(0);
});

afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function picture(): HTMLElement {
  return mount.querySelector<HTMLElement>('[data-testid="content"]')!.parentElement!;
}

async function tap(pointerType: "touch" | "mouse", movement: number) {
  const canvas = mount.querySelector<HTMLElement>('[data-testid="picture-canvas"]')!;
  const { left, top } = canvas.getBoundingClientRect();
  const start = { clientX: left + 200, clientY: top + 150 };
  const end = { ...start, clientX: start.clientX + movement };
  const pointer = { bubbles: true, pointerId: 1, pointerType, button: 0 };
  await act(async () => {
    canvas.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, ...start }));
    canvas.dispatchEvent(new PointerEvent("pointermove", { ...pointer, ...end }));
    canvas.dispatchEvent(new PointerEvent("pointerup", { ...pointer, ...end }));
    canvas.dispatchEvent(new MouseEvent("click", { bubbles: true, ...end }));
  });
}

it.each([
  { pointerType: "touch", movement: 7, scale: 2 },
  { pointerType: "touch", movement: 10, scale: 1 },
  { pointerType: "mouse", movement: 7, scale: 1 },
] as const)(
  "two $pointerType taps that each move $movement px leave the picture at scale $scale",
  async ({ pointerType, movement, scale }) => {
    await tap(pointerType, movement);
    await tap(pointerType, movement);
    expect(new DOMMatrix(getComputedStyle(picture()).transform).a).toBe(scale);
  },
);
