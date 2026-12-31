import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cdp, page } from "vitest/browser";
import { UnistylesRuntime } from "react-native-unistyles";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@/contexts/toast-context";
import { registerFolderDialogHost } from "@/folders-view/list/folder-dialog-presence";
import { useFolderSidebarRequest } from "@/folders-view/list/folder-requests";
import { useSidebarFocusStore } from "@/sidebar-focus/store";
import { EMPTY_SIDEBAR_FOLDER_STATE, useSidebarFolderStore } from "@/sidebar-folders/store";
import { usePanelStore } from "@/stores/panel-store";
import { useSidebarPinsVisibilityStore } from "@/stores/sidebar-pins-visibility-store";
import { sidebarListMode } from "@/folders-view/directories/sidebar-list-mode";
import { readSidebarViewMode } from "@/folders-view/directories/view-mode";
import { useSidebarSyncStatus } from "@/sidebar-state/use-sidebar-sync";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { useSidebarListTop, useSidebarPinsPlace } from "./list-top";
import type { ThemeChrome } from "@/styles/theme";

vi.mock("expo-router", () => {
  const navigation = { push: vi.fn(), replace: vi.fn(), back: vi.fn(), navigate: vi.fn() };
  return {
    router: navigation,
    useRouter: () => navigation,
    usePathname: () => "/",
    useLocalSearchParams: () => ({}),
    useGlobalSearchParams: () => ({}),
    useFocusEffect: () => {},
    useRootNavigationState: () => ({ key: "root" }),
    useNavigationContainerRef: () => ({ current: null }),
    Redirect: () => null,
    Stack: Object.assign(() => null, { Screen: () => null }),
    ExpoRoot: () => null,
  };
});

const FOLDER_IDS = ["kitchen", "permits", "garden", "budget", "photos"];
const SECTION_STYLE = {
  position: "relative",
  // A layer of its own, as every view in the app has, so menus open above Pinned.
  zIndex: 0,
  display: "flex",
  flexDirection: "column",
  height: 600,
} as const;
const LIST_STYLE = { flex: 1 } as const;
const queryClient = new QueryClient();
const initialExpanded = { ...usePanelStore.getState().supportingCardExpanded };
let mount: HTMLDivElement;
let root: Root;

/** The list's section of the sidebar, with a plain block where the folder list goes. */
function ListSection() {
  const stored = useSidebarViewStore((state) => state.groupMode);
  const viewMode = useSidebarFolderStore((state) => readSidebarViewMode(state.sidebarViewMode));
  const groupMode = sidebarListMode({ structure: "folders", groupMode: stored, viewMode });
  const place = useSidebarPinsPlace("folders", groupMode);
  const top = useSidebarListTop({ place, groupMode, navigation: undefined });
  return (
    <div style={SECTION_STYLE}>
      {top.still}
      <div data-testid="list" style={LIST_STYLE} />
    </div>
  );
}

async function render() {
  mount = document.createElement("div");
  mount.style.width = "300px";
  document.body.appendChild(mount);
  root = createRoot(mount);
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <ListSection />
        </ToastProvider>
      </QueryClientProvider>,
    ),
  );
}

async function unmount() {
  await act(async () => root.unmount());
  mount.remove();
}

/** Pinned opens in steps, and a finger needs a grip that stands still. */
async function gripStandsStill(): Promise<void> {
  const grip = page.getByTestId("global-pinned-card-height-handle");
  await expect.element(grip).toBeVisible();
  let last = Number.NaN;
  let times = 0;
  await expect
    .poll(() => {
      const { top } = grip.element().getBoundingClientRect();
      times = top === last ? times + 1 : 0;
      last = top;
      return times;
    })
    .toBeGreaterThanOrEqual(3);
}

/** A real finger, so the browser itself picks which element gets the press. */
async function dragGripWithFinger(distance: number) {
  const grip = page.getByTestId("global-pinned-card-height-handle").element();
  const box = grip.getBoundingClientRect();
  const frame = window.frameElement?.getBoundingClientRect();
  const scale = frame ? frame.width / window.innerWidth : 1;
  const x = (frame?.left ?? 0) + (box.left + 60) * scale;
  const y = (frame?.top ?? 0) + (box.top + box.height / 2) * scale;
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", moved?: number) =>
    cdp().send("Input.dispatchTouchEvent", {
      type,
      touchPoints: moved === undefined ? [] : [{ x, y: y + moved * scale }],
    });
  await touch("touchStart", 0);
  for (let step = 1; step <= 5; step += 1) await touch("touchMove", (distance * step) / 5);
  await touch("touchEnd");
}

function setChrome(chrome: ThemeChrome) {
  const name = UnistylesRuntime.themeName;
  if (name) UnistylesRuntime.updateTheme(name, (theme) => ({ ...theme, chrome }));
}

beforeEach(async () => {
  await page.viewport(1280, 800);
  setChrome("docked");
  useSidebarFolderStore.setState({
    ...EMPTY_SIDEBAR_FOLDER_STATE,
    treeFolders: Object.fromEntries(
      FOLDER_IDS.map((id) => [
        id,
        { id, name: id, parentId: null, createdAt: "2026-12-20T00:00:00.000Z" },
      ]),
    ),
    treePinned: Object.fromEntries(FOLDER_IDS.map((id) => [id, true])),
  });
  useSidebarPinsVisibilityStore.setState({ pinsVisible: true, statusPinsVisible: false });
  useSidebarViewStore.setState({ groupMode: "project" });
  usePanelStore.setState({ supportingCardExpanded: { ...initialExpanded, globalPinned: true } });
  usePanelStore.getState().setCardHeight("global-pinned-card", null);
});

afterEach(async () => {
  await unmount();
  setChrome("floating");
  useSidebarFolderStore.setState(EMPTY_SIDEBAR_FOLDER_STATE);
  useSidebarFocusStore.setState({ focus: null });
  useSidebarViewStore.setState({ groupMode: "project" });
  usePanelStore.setState({ supportingCardExpanded: initialExpanded });
  usePanelStore.getState().setCardHeight("global-pinned-card", null);
});

test("a finger on the grip drags it, not the row beside it", async () => {
  await render();
  await gripStandsStill();

  // No visible resting grab handle pill; every child indicator starts invisible until hovered/dragged.
  const grip = page.getByTestId("global-pinned-card-height-handle").element();
  const visibleChildren = [...grip.children].filter(
    (child) => Number.parseFloat(getComputedStyle(child).opacity) > 0,
  );
  expect(visibleChildren).toHaveLength(0);

  await act(async () => dragGripWithFinger(-50));
  await expect
    .poll(() => usePanelStore.getState().cardHeights["global-pinned-card"])
    .toBeGreaterThan(0);
});

test("short accordion sections (two rows) are also resizable without a visible grab handle", async () => {
  const twoFolders = FOLDER_IDS.slice(0, 2);
  useSidebarFolderStore.setState({
    ...EMPTY_SIDEBAR_FOLDER_STATE,
    treeFolders: Object.fromEntries(
      twoFolders.map((id) => [
        id,
        { id, name: id, parentId: null, createdAt: "2026-12-20T00:00:00.000Z" },
      ]),
    ),
    treePinned: Object.fromEntries(twoFolders.map((id) => [id, true])),
  });
  await render();
  await gripStandsStill();

  const grip = page.getByTestId("global-pinned-card-height-handle").element();
  const visibleChildren = [...grip.children].filter(
    (child) => Number.parseFloat(getComputedStyle(child).opacity) > 0,
  );
  expect(visibleChildren).toHaveLength(0);

  await act(async () => dragGripWithFinger(-30));
  await expect
    .poll(() => usePanelStore.getState().cardHeights["global-pinned-card"])
    .toBeGreaterThan(0);
});

test("a floating frame has neither the header nor Pinned above the list", async () => {
  setChrome("floating");
  await render();
  await expect.element(page.getByTestId("list")).toBeInTheDocument();
  await expect.element(page.getByTestId("sidebar-list-header")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("global-pinned-card")).not.toBeInTheDocument();
});

test("the header hides Pinned, brings it back unfolded, and keeps Status apart", async () => {
  await render();
  const card = page.getByTestId("global-pinned-card");
  const pins = page.getByTestId("sidebar-header-pins");
  const status = page.getByTestId("sidebar-header-status");
  await expect.element(card).toBeVisible();

  await page.getByTestId("global-pinned-card-toggle").click();
  await pins.click();
  await expect.element(card).not.toBeInTheDocument();
  await expect.element(pins).toHaveAttribute("aria-pressed", "false");
  await pins.click();
  await expect
    .element(page.getByTestId("global-pinned-card-toggle"))
    .toHaveAttribute("aria-expanded", "true");

  await status.click();
  await expect.element(status).toHaveAttribute("aria-pressed", "true");
  await expect.element(card).not.toBeInTheDocument();
  await pins.click();
  await expect.element(card).toBeVisible();

  // A pinned folder shows in the folder list, so pressing it leaves the status view.
  await page.getByTestId("global-pinned-folder-kitchen").click();
  expect(useSidebarViewStore.getState().groupMode).toBe("project");
  expect(useSidebarFocusStore.getState().focus?.target).toEqual({
    kind: "folder",
    folderId: "kitchen",
  });
});

test("the header opens Recent, and leaving it by either button never returns to it", async () => {
  const synced = useSidebarSyncStatus.getState();
  await render();
  const header = page.getByTestId("sidebar-list-header");
  const recent = page.getByTestId("sidebar-header-recent");
  const status = page.getByTestId("sidebar-header-status");
  // A Host that files no threads cannot store the choice, so the button is not offered.
  await expect.element(recent).not.toBeInTheDocument();
  await act(async () =>
    useSidebarSyncStatus.setState({ threadFoldersSupported: true, hostSnapshotApplied: true }),
  );
  try {
    await recent.click();
    await expect.element(recent).toHaveAttribute("aria-pressed", "true");
    await expect.element(header).toHaveTextContent("Recent");
    expect(useSidebarViewStore.getState().groupMode).toBe("project");
    expect(useSidebarFolderStore.getState().sidebarViewMode).toBe("recent");

    await status.click();
    await expect.element(recent).toHaveAttribute("aria-pressed", "false");
    await status.click();
    await expect.element(header).toHaveTextContent("Folders");

    await recent.click();
    await recent.click();
    await expect.element(header).toHaveTextContent("Folders");

    // A pinned folder shows in the folder list, so pressing it leaves Recent.
    await recent.click();
    await page.getByTestId("global-pinned-folder-kitchen").click();
    await expect.element(header).toHaveTextContent("Folders");
  } finally {
    await act(async () => useSidebarSyncStatus.setState(synced));
  }
});

test("New offers a folder only where the folder list's dialog can answer", async () => {
  await render();
  const open = page.getByTestId("folder-sidebar-new-top");
  const folder = page.getByTestId("folder-sidebar-new-top-folder");
  await open.click();
  await expect.element(page.getByTestId("folder-sidebar-new-top-thread")).toBeVisible();
  await expect.element(folder).not.toBeInTheDocument();
  await unmount();

  const removeHost = registerFolderDialogHost();
  try {
    await render();
    await open.click();
    await folder.click();
    await expect
      .poll(() => useFolderSidebarRequest.getState().request)
      .toEqual({ kind: "new-folder", parentId: null });
  } finally {
    useFolderSidebarRequest.getState().close();
    removeHost();
  }
});
