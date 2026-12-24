import { describe, expect, it } from "vitest";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import type { PinnedSidebarThread } from "@/hooks/use-sidebar-thread-pins";
import { EMPTY_TREE_STATE } from "@/folders-view/model/tree-wire";
import { folderPlace, groupPins, pinnedThreadPlaces, workspacePlace } from "./pinned-groups";

function pinnedThread(agentId: string, project = "house"): PinnedSidebarThread {
  return {
    key: `host:${agentId}`,
    serverId: "host",
    agentId,
    workspaceId: "space",
    workspaceKey: "host:space",
    projectViewKey: project,
    projectName: project,
    workspaceEntry: {} as SidebarWorkspaceEntry,
    title: agentId,
    state: "done",
    openQuestions: 0,
    pinnedAt: "2026-12-20T10:00:00.000Z",
  };
}

const kitchenPlan = pinnedThread("kitchen-plan");
const gardenPlan = pinnedThread("garden-plan");
const kitchenTiles = pinnedThread("kitchen-tiles", "shop");
const loose = pinnedThread("loose");

function groupsOf(input: { pinnedFolders?: string[]; savedOrder?: string[] }) {
  const folderOf: Record<string, string> = {
    "kitchen-plan": "kitchen",
    "kitchen-tiles": "kitchen",
    "garden-plan": "garden",
  };
  return groupPins({
    pinnedPlaces: (input.pinnedFolders ?? []).map(folderPlace),
    threads: [gardenPlan, kitchenPlan, loose, kitchenTiles],
    placeOf: (thread) => folderPlace(folderOf[thread.agentId] ?? "loose"),
    savedOrder: input.savedOrder ?? [],
  }).map((group) => ({
    place: group.place.id,
    pinned: group.pinned,
    threads: group.threads.map((thread) => thread.agentId),
    project: group.project?.name ?? null,
  }));
}

describe("the Pinned section by place", () => {
  it("names each place once, with its pinned threads in pin order below it", () => {
    expect(groupsOf({ pinnedFolders: ["kitchen", "attic"] })).toEqual([
      {
        place: "kitchen",
        pinned: true,
        threads: ["kitchen-plan", "kitchen-tiles"],
        project: null,
      },
      { place: "attic", pinned: true, threads: [], project: null },
      { place: "garden", pinned: false, threads: ["garden-plan"], project: "house" },
      { place: "loose", pinned: false, threads: ["loose"], project: "house" },
    ]);
  });

  it("follows the order the owner dragged, whatever else that order lists", () => {
    const savedOrder = ["folder:loose", "host:elsewhere", "folder:kitchen", "folder:garden"];
    expect(groupsOf({ savedOrder }).map((group) => group.place)).toEqual([
      "loose",
      "kitchen",
      "garden",
    ]);
  });

  it("keeps a pinned workspace's row, with its pinned threads outside folders below it", () => {
    const threads = [kitchenPlan, loose];
    const kitchen = {
      id: "kitchen",
      name: "Kitchen",
      parentId: null,
      createdAt: "2026-12-20T00:00:00.000Z",
    };
    const groups = groupPins({
      pinnedPlaces: [workspacePlace("host:space")],
      threads,
      placeOf: pinnedThreadPlaces({
        threads,
        tree: { ...EMPTY_TREE_STATE, treeFolders: { kitchen } },
        pinnedWorkspaces: new Map([["host:space", {}]]),
        labelsOf: (thread) => (thread === kitchenPlan ? { "vorteo.folder-id": "kitchen" } : null),
      }),
      savedOrder: [],
    });
    expect(groups.map(({ place, pinned, threads: rows }) => [place.id, pinned, rows])).toEqual([
      ["host:space", true, [loose]],
      ["kitchen", false, [kitchenPlan]],
    ]);
  });
});
