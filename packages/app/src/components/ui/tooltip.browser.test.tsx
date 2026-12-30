import React, { useCallback, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { Pressable, Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "./tooltip";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

const triggerStyle = { position: "absolute", top: 180, left: 220 } as const;
const iconRowStyle = { flexDirection: "row", alignItems: "center", gap: 8 } as const;
const iconBoxStyle = { width: 16, height: 16, flexShrink: 0 } as const;

function Harness({ open }: { open?: boolean }) {
  return (
    <Tooltip open={open} enabledOnMobile>
      <TooltipTrigger asChild>
        <Pressable testID="tooltip-trigger" style={triggerStyle}>
          <Text>Details</Text>
        </Pressable>
      </TooltipTrigger>
      <TooltipContent>
        <TooltipText label="Details" description="Conversation information" />
      </TooltipContent>
    </Tooltip>
  );
}

/** Pressing swaps the icon under the mouse, as Toggle replace does in Find. */
function IconSwapHarness() {
  const [on, setOn] = useState(false);
  const toggle = useCallback(() => setOn((value) => !value), []);
  return (
    <Tooltip delayDuration={50}>
      <TooltipTrigger testID="tooltip-trigger" style={triggerStyle} onPress={toggle}>
        <View key={String(on)} style={iconBoxStyle} testID={on ? "icon-on" : "icon-off"} />
      </TooltipTrigger>
      <TooltipContent>
        <TooltipText label="Details" description="Conversation information" />
      </TooltipContent>
    </Tooltip>
  );
}

/** Clicking unmounts one toggle button and mounts a different one at the same coordinates, as collapsing/expanding the sidebar does. */
function ButtonSwapHarness() {
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  return expanded ? (
    <Tooltip key="collapse" delayDuration={0}>
      <TooltipTrigger testID="tooltip-collapse" style={triggerStyle} onPress={toggle}>
        <Text>Collapse</Text>
      </TooltipTrigger>
      <TooltipContent>
        <TooltipText label="Use compact sidebar" />
      </TooltipContent>
    </Tooltip>
  ) : (
    <Tooltip key="expand" delayDuration={0}>
      <TooltipTrigger testID="tooltip-expand" style={triggerStyle} onPress={toggle}>
        <Text>Expand</Text>
      </TooltipTrigger>
      <TooltipContent>
        <TooltipText label="Expand sidebar" />
      </TooltipContent>
    </Tooltip>
  );
}

describe("Tooltip portal cleanup", () => {
  let root: Root;
  let container: HTMLDivElement;
  let interruptedAnimations: HTMLStyleElement;

  beforeEach(() => {
    vi.stubGlobal("React", React);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    // Suppress animationstart and animationend, as when an animation is removed
    // before it starts. Keep the real Reanimated surface and its DOM lifecycle.
    interruptedAnimations = document.createElement("style");
    interruptedAnimations.textContent = '[role="tooltip"] { animation: none !important; }';
    document.head.append(interruptedAnimations);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    document.body.replaceChildren();
    interruptedAnimations.remove();
    vi.unstubAllGlobals();
  });

  async function expectVisible() {
    await expect
      .poll(() => document.querySelector('[role="tooltip"]')?.textContent)
      .toBe("DetailsConversation information");
    await expect
      .poll(() => document.querySelector('[role="tooltip"]')?.getBoundingClientRect().x)
      .toBeGreaterThanOrEqual(0);
  }

  async function expectRemoved() {
    await nextFrame();
    await expect.poll(() => document.querySelectorAll('[role="tooltip"]').length).toBe(0);
  }

  it("removes the entire tooltip when closing before a web animation can start", async () => {
    flushSync(() => root.render(<Harness open />));
    await expectVisible();
    flushSync(() => root.render(<Harness open={false} />));
    await expectRemoved();
  });

  it("stays open while scrolling leaves its trigger in place and closes once it moves", async () => {
    const elsewhere = document.createElement("div");
    document.body.append(elsewhere);
    container.style.cssText = "position: relative; height: 400px; overflow: auto";
    // A chat grows above the card at its end and follows, so the card keeps its place.
    const chat = document.createElement("div");
    chat.style.cssText = "height: 1200px";
    container.append(chat);
    const content = document.createElement("div");
    content.style.cssText = "position: relative; height: 400px";
    container.append(content);
    root = createRoot(content);
    flushSync(() => root.render(<Harness />));
    const trigger = document.querySelector('[data-testid="tooltip-trigger"]')!;
    const scrolled = () =>
      new Promise((resolve) => container.addEventListener("scroll", resolve, { once: true }));
    container.scrollTop = container.scrollHeight;
    await scrolled();
    await userEvent.hover(trigger);
    await expectVisible();
    elsewhere.dispatchEvent(new Event("scroll"));
    const top = trigger.getBoundingClientRect().top;
    for (const height of [1300, 1400]) {
      const delivered = scrolled();
      chat.style.height = `${height}px`;
      container.scrollTop = container.scrollHeight;
      await delivered;
    }
    expect(trigger.getBoundingClientRect().top).toBe(top);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await nextFrame();
    expect(document.querySelectorAll('[role="tooltip"]').length).toBe(1);
    // Still under the pointer, so only the scroll can close it.
    container.scrollTop -= 5;
    await expectRemoved();
  });

  it("removes the tooltip when its trigger unmounts during navigation", async () => {
    flushSync(() => root.render(<Harness open />));
    await expectVisible();
    flushSync(() => root.render(null));
    await expectRemoved();
  });

  it("does not accumulate floating shells across repeated open and close cycles", async () => {
    for (let cycle = 0; cycle < 10; cycle += 1) {
      flushSync(() => root.render(<Harness open />));
      await expectVisible();
      expect(document.querySelectorAll('[role="tooltip"]').length).toBe(1);
      flushSync(() => root.render(<Harness open={false} />));
      await expectRemoved();
    }
  });

  it("preserves hover, Escape dismissal and keyboard focus without animation copies", async () => {
    interruptedAnimations.remove();
    flushSync(() => root.render(<Harness />));
    const trigger = container.querySelector<HTMLElement>('[data-testid="tooltip-trigger"]');
    if (!trigger) throw new Error("Tooltip trigger did not render");
    await userEvent.hover(trigger);
    await expectVisible();
    await userEvent.unhover(trigger);
    await expectRemoved();
    await userEvent.keyboard("{Tab}");
    await expectVisible();
    expect(document.activeElement).toBe(trigger);
    await userEvent.keyboard("{Escape}");
    await expectRemoved();
    expect(document.activeElement).toBe(trigger);
  });

  it("stays away after a click that swaps the icon until the mouse comes back", async () => {
    flushSync(() => root.render(<IconSwapHarness />));
    const trigger = document.querySelector('[data-testid="tooltip-trigger"]')!;
    await userEvent.hover(trigger);
    await expectVisible();
    await userEvent.click(trigger);
    await expect.poll(() => document.querySelector('[data-testid="icon-on"]')).not.toBeNull();
    await expectRemoved();
    // Well past the hover delay: the browser reports the mouse as entering the new icon.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(document.querySelectorAll('[role="tooltip"]').length).toBe(0);
    await userEvent.unhover(trigger);
    await userEvent.hover(trigger);
    await expectVisible();
  });

  it("comes back after a press when the browser never reports the mouse as leaving", async () => {
    flushSync(() => root.render(<IconSwapHarness />));
    const trigger = document.querySelector('[data-testid="tooltip-trigger"]')!;
    await userEvent.hover(trigger);
    await expectVisible();
    await userEvent.click(trigger);
    await expectRemoved();
    // As when the icon under the mouse is replaced just before the mouse moves away.
    const lost = ["pointerout", "pointerleave", "mouseout", "mouseleave"];
    const swallow = (event: Event) => event.stopImmediatePropagation();
    for (const type of lost) window.addEventListener(type, swallow, true);
    await userEvent.unhover(trigger);
    for (const type of lost) window.removeEventListener(type, swallow, true);
    await userEvent.hover(trigger);
    await expectVisible();
  });

  it("does not immediately open a replacement button's tooltip at the same click spot until the pointer moves", async () => {
    flushSync(() => root.render(<ButtonSwapHarness />));
    const expand = document.querySelector('[data-testid="tooltip-expand"]')!;
    await userEvent.hover(expand);
    await expect
      .poll(() => document.querySelector('[role="tooltip"]')?.textContent)
      .toBe("Expand sidebar");

    await userEvent.click(expand);
    await expect
      .poll(() => document.querySelector('[data-testid="tooltip-collapse"]'))
      .not.toBeNull();
    await nextFrame();
    // Moving nowhere after clicking Expand must not flash "Use compact sidebar".
    expect(document.querySelectorAll('[role="tooltip"]').length).toBe(0);

    // Moving the pointer away and back opens the new button's tooltip normally.
    const collapse = document.querySelector('[data-testid="tooltip-collapse"]')!;
    await userEvent.unhover(collapse);
    await userEvent.hover(collapse);
    await expect
      .poll(() => document.querySelector('[role="tooltip"]')?.textContent)
      .toBe("Use compact sidebar");
  });

  it("closes a hover tooltip when the pointer moves away even if pointerleave is dropped", async () => {
    flushSync(() => root.render(<Harness />));
    const trigger = document.querySelector('[data-testid="tooltip-trigger"]')!;
    await userEvent.hover(trigger);
    await expectVisible();

    const lost = ["pointerout", "pointerleave", "mouseout", "mouseleave"];
    const swallow = (event: Event) => event.stopImmediatePropagation();
    for (const type of lost) window.addEventListener(type, swallow, true);
    try {
      await userEvent.unhover(trigger);
      await expectRemoved();
    } finally {
      for (const type of lost) window.removeEventListener(type, swallow, true);
    }
  });

  it("keeps a disabled button inert while its wrapper exposes hover and keyboard guidance", async () => {
    const press = vi.fn();
    const longPress = vi.fn();
    flushSync(() =>
      root.render(
        <Tooltip delayDuration={0} enabledOnMobile>
          <TooltipTrigger asChild passive>
            <View
              focusable
              accessibilityLabel="Select a profile before sending"
              testID="disabled-help"
            >
              <Pressable
                disabled
                accessibilityRole="button"
                accessibilityLabel="Send message"
                onPress={press}
                onLongPress={longPress}
              >
                <Text>Send</Text>
              </Pressable>
            </View>
          </TooltipTrigger>
          <TooltipContent>
            <Text>Select a profile before sending</Text>
          </TooltipContent>
        </Tooltip>,
      ),
    );
    const wrapper = container.querySelector<HTMLElement>('[data-testid="disabled-help"]');
    const button = container.querySelector<HTMLButtonElement>('[role="button"]');
    if (!wrapper || !button) throw new Error("Disabled Send fixture did not render");
    expect(container.querySelectorAll('[role="button"]').length).toBe(1);
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    await userEvent.hover(wrapper);
    await expect
      .poll(() => document.querySelector('[role="tooltip"]')?.textContent)
      .toBe("Select a profile before sending");
    expect(wrapper.getAttribute("aria-describedby")).toBe(
      document.querySelector('[role="tooltip"]')?.id,
    );
    await userEvent.unhover(wrapper);
    await expectRemoved();
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(wrapper);
    await expect
      .poll(() => document.querySelector('[role="tooltip"]')?.textContent)
      .toBe("Select a profile before sending");
    await userEvent.keyboard("{Enter} ");
    await userEvent.click(wrapper);
    expect(press).not.toHaveBeenCalled();
    expect(longPress).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    await expectRemoved();
    expect(document.activeElement).toBe(wrapper);
  });

  it("wraps TooltipText beside an icon and long unbroken strings inside the tooltip frame", async () => {
    flushSync(() =>
      root.render(
        <Tooltip open enabledOnMobile>
          <TooltipTrigger asChild>
            <Pressable testID="tooltip-trigger" style={triggerStyle}>
              <Text>Status</Text>
            </Pressable>
          </TooltipTrigger>
          <TooltipContent>
            <View style={iconRowStyle}>
              <View style={iconBoxStyle} />
              <TooltipText
                label="Unfinished"
                description="Work has stopped with open tasks and no confirmed wait. https://very-long-unbroken-preview-subdomain.tailnet-example.ts.net/path/to/resource"
              />
            </View>
          </TooltipContent>
        </Tooltip>,
      ),
    );
    await expect
      .poll(() => document.querySelector('[role="tooltip"]')?.getBoundingClientRect().x)
      .toBeGreaterThanOrEqual(0);
    const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]');
    if (!tooltip) throw new Error("Tooltip did not render");
    const box = tooltip.getBoundingClientRect();
    for (const child of tooltip.querySelectorAll<HTMLElement>("*")) {
      if (child.getAttribute("data-testid") === "tooltip-arrow") continue;
      const rect = child.getBoundingClientRect();
      expect(rect.right).toBeLessThanOrEqual(box.right + 1);
    }
    expect(tooltip.scrollWidth).toBeLessThanOrEqual(tooltip.clientWidth + 1);
  });
});
