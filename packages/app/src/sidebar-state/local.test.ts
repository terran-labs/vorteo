import { beforeEach, describe, expect, test } from "vitest";
import {
  emptySidebarState,
  SidebarStateSchema,
  type SidebarState,
} from "@getpaseo/protocol/sidebar-state";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { applyLocalSidebar, commitSidebarPatch } from "./local";

beforeEach(() => {
  applyLocalSidebar(emptySidebarState());
});

describe("applyLocalSidebar", () => {
  test("is a no-op when the remote snapshot differs only by explicit false collapsed flags", () => {
    applyLocalSidebar({
      ...emptySidebarState(),
      projectOrder: ["host:srv_local:/work/app"],
      collapsedProjects: { "host:srv_local:/work/collapsed": true },
      collapsedWorkspaceGroups: { "standing:host:srv_local:/work/app": true },
    });

    let orderWrites = 0;
    let viewWrites = 0;
    let collapsedWrites = 0;
    let folderWrites = 0;
    const unsubs = [
      useSidebarOrderStore.subscribe(() => {
        orderWrites += 1;
      }),
      useSidebarViewStore.subscribe(() => {
        viewWrites += 1;
      }),
      useSidebarCollapsedSectionsStore.subscribe(() => {
        collapsedWrites += 1;
      }),
      useSidebarFolderStore.subscribe(() => {
        folderWrites += 1;
      }),
    ];

    try {
      applyLocalSidebar({
        ...emptySidebarState(),
        projectOrder: ["host:srv_local:/work/app"],
        collapsedProjects: {
          "host:srv_local:/work/collapsed": true,
          "host:srv_local:/work/app": false,
          "system:srv_local": false,
        },
        collapsedWorkspaceGroups: {
          "standing:host:srv_local:/work/app": true,
          "factory:host:srv_local:/work/app": false,
        },
      });
    } finally {
      for (const unsub of unsubs) unsub();
    }

    expect(orderWrites).toBe(0);
    expect(viewWrites).toBe(0);
    expect(collapsedWrites).toBe(0);
    expect(folderWrites).toBe(0);
  });

  // The Host's state arrives parsed, so none of its fields is the object the stores hold.
  test.each([
    ["a local edit", () => commitSidebarPatch({ treeCollapsed: { house: true } })],
    [
      "a state from the Host",
      () =>
        applyLocalSidebar(
          SidebarStateSchema.parse({ ...treeSidebar(), treeCollapsed: { house: true } }),
        ),
    ],
  ])("%s leaves every unchanged field and store as it was", (_name, foldHouse) => {
    applyLocalSidebar(treeSidebar());
    const order = useSidebarOrderStore.getState();
    const view = useSidebarViewStore.getState();
    const collapsed = useSidebarCollapsedSectionsStore.getState();
    const folders = useSidebarFolderStore.getState();

    foldHouse();

    expect(useSidebarOrderStore.getState()).toBe(order);
    expect(useSidebarViewStore.getState()).toBe(view);
    expect(useSidebarCollapsedSectionsStore.getState()).toBe(collapsed);
    const after = useSidebarFolderStore.getState();
    expect(after.treeCollapsed).toEqual({ house: true });
    expect(after.treeFolders).toBe(folders.treeFolders);
    expect(after.treeOrder).toBe(folders.treeOrder);
    expect(after.childOrder).toBe(folders.childOrder);
  });
});

function treeSidebar(): SidebarState {
  return {
    ...emptySidebarState(),
    projectOrder: ["project"],
    labelFilters: ["later"],
    collapsedProjects: { project: true },
    sidebarFolders: {},
    itemFolder: {},
    childOrder: {},
    collapsedFolders: {},
    treeFolders: {
      house: { id: "house", name: "House", parentId: null, createdAt: "2026-12-23T00:00:00Z" },
    },
    treeOrder: { root: ["folder:house"] },
    treeCollapsed: {},
  };
}
