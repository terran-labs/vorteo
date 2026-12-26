import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { Text } from "react-native";
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalProvider } from "@gorhom/portal";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { IsolatedBottomSheetModal, useIsolatedBottomSheetVisibility } from "./index";

// Browser tests draw sheets as nothing. What a sheet does while its owner leaves is the library's
// own opening and closing, so this suite runs the real one, with our patch: the build the web page
// loads.
vi.mock("@gorhom/bottom-sheet", () => import("@gorhom/bottom-sheet/lib/module/index.js"));

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

const ROOT_STYLE = { flex: 1 } as const;
const SNAP_POINTS = ["60%"];
/** Longer than the opening animation, so a sheet left behind would be fully open. */
const OPENING_MS = 1_000;
const BODY = "Thread tabs body";
const noop = () => undefined;

let mounted: { root: Root; container: HTMLDivElement } | null = null;

afterEach(() => {
  mounted?.root.unmount();
  mounted?.container.remove();
  mounted = null;
  vi.unstubAllGlobals();
});

function OpenSheet() {
  const { sheetRef, handleSheetChange, handleSheetDismiss } = useIsolatedBottomSheetVisibility({
    visible: true,
    onClose: noop,
  });
  return (
    <IsolatedBottomSheetModal
      ref={sheetRef}
      contextBridge={null}
      snapPoints={SNAP_POINTS}
      enableDynamicSizing={false}
      onChange={handleSheetChange}
      onDismiss={handleSheetDismiss}
    >
      <Text>{BODY}</Text>
    </IsolatedBottomSheetModal>
  );
}

function Screen({ owner }: { owner: boolean }) {
  return (
    <GestureHandlerRootView style={ROOT_STYLE}>
      <PortalProvider>
        <BottomSheetModalProvider>{owner ? <OpenSheet /> : null}</BottomSheetModalProvider>
      </PortalProvider>
    </GestureHandlerRootView>
  );
}

const isSheetDrawn = () => document.body.textContent?.includes(BODY) ?? false;

function untilSheetDrawn(): Promise<void> {
  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      if (!isSheetDrawn()) return;
      observer.disconnect();
      resolve();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

it.each([
  ["before it starts to open", 0],
  ["once it is open", OPENING_MS],
])("a sheet leaves the screen when its owner does %s", async (_when, openFor) => {
  await page.viewport(390, 844);
  const container = document.createElement("div");
  container.style.cssText = "width:100%;height:100vh;display:flex;flex-direction:column";
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted = { root, container };

  const drawn = untilSheetDrawn();
  root.render(<Screen owner />);
  await drawn;
  if (openFor > 0) await new Promise((resolve) => setTimeout(resolve, openFor));
  expect(isSheetDrawn()).toBe(true);

  flushSync(() => root.render(<Screen owner={false} />));
  await new Promise((resolve) => setTimeout(resolve, OPENING_MS));
  expect(isSheetDrawn()).toBe(false);
});
