import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { i18n } from "@/i18n/i18next";
import { deriveBuildQueueView, type BuildQueueView } from "./model";

const state = vi.hoisted(() => ({
  pathname: "/",
  navigate: vi.fn(),
  view: null as BuildQueueView | null,
}));

vi.mock("expo-router", () => ({
  router: { navigate: state.navigate },
  usePathname: () => state.pathname,
}));
// The queue's reads need connected hosts; this file is about the row and the page it opens.
vi.mock("./use-build-queue", () => ({ useBuildQueue: () => state.view }));

import { SidebarPageGrid } from "@/components/sidebar/sidebar-page-grid";
import { SidebarWidthContext } from "@/components/sidebar/sidebar-width";
import { SidebarBuildQueuePageRow } from "./sidebar-row";

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  state.pathname = "/";
  state.navigate.mockReset();
  const job = { label: "build" };
  state.view = deriveBuildQueueView(
    [
      {
        serverId: "host",
        label: "Host",
        status: {
          version: 1,
          kind: "slot",
          observedAt: 0,
          jobs: [
            { ...job, id: "a", state: "running" },
            { ...job, id: "b", state: "waiting" },
            { ...job, id: "c", state: "waiting" },
          ],
        },
      },
    ],
    { now: 0, viewerServerId: "", viewerAgentId: null, threadOwner: () => null },
  );
  container = document.createElement("div");
  container.style.width = "300px";
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function mount(onBeforeNavigate?: () => void) {
  act(() => root.render(<SidebarBuildQueuePageRow onBeforeNavigate={onBeforeNavigate} />));
}

describe("Build queue row in the sidebar", () => {
  it("counts the jobs and opens the full page, closing a phone's sidebar first", async () => {
    const closeSidebar = vi.fn();
    mount(closeSidebar);
    await page.getByRole("button", { name: "Build queue (1 running · 2 waiting)" }).click();
    expect(state.navigate).toHaveBeenCalledExactlyOnceWith("/build-queue");
    expect(closeSidebar).toHaveBeenCalledBefore(state.navigate);
  });

  it("counts every job in one number beside other links, and still names the split", () => {
    act(() =>
      root.render(
        <SidebarWidthContext.Provider value={600}>
          <SidebarPageGrid>
            <SidebarBuildQueuePageRow />
          </SidebarPageGrid>
        </SidebarWidthContext.Provider>,
      ),
    );
    const cell = page.getByRole("button", { name: "Build queue (1 running · 2 waiting)" });
    expect(cell.getByText("3", { exact: true }).elements()).toHaveLength(1);
  });

  it("hides while nothing is queued, except as the current row of its own page", () => {
    state.view = null;
    mount();
    expect(page.getByRole("button").elements()).toHaveLength(0);

    state.pathname = "/build-queue";
    mount();
    const row = page.getByRole("button", { name: "Build queue", exact: true }).element();
    expect(row.getAttribute("aria-current")).toBe("page");
  });
});
