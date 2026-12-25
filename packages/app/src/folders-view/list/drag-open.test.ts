import { THREAD_FOLDER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { expect, test } from "vitest";
import {
  buildFolderTree,
  flattenFolderTree,
  folderViewThreadKey,
  hideFoldedThreadRows,
  type FolderViewThread,
} from "@/folders-view/model/rows";
import { readTreeState } from "@/folders-view/model/tree-wire";
import { useFolderThreadFoldStore } from "../state/thread-fold-store";
import { withFoldersOpened } from "./drag-open";

function thread(id: string, starterId: string | null = null): FolderViewThread {
  return {
    serverId: "host",
    id,
    title: id,
    labels: { [THREAD_FOLDER_ID_LABEL]: "kitchen" },
    spaceId: null,
    projectKey: null,
    directoryKey: "kitchen",
    worktree: false,
    starterId,
    archived: false,
  };
}

const LEAD = folderViewThreadKey({ serverId: "host", id: "lead" });

function drawnRows(collapsed: boolean) {
  const tree = readTreeState({
    treeFolders: {
      kitchen: {
        id: "kitchen",
        name: "Kitchen",
        parentId: null,
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    },
    treeCollapsed: { kitchen: collapsed },
  });
  const threads = [thread("lead"), thread("helper", "lead"), thread("other")];
  return hideFoldedThreadRows(
    flattenFolderTree(buildFolderTree({ tree, threads })),
    (key) => key === LEAD,
  );
}

test("a folded thread stays folded in a folder that a drag opens", () => {
  const { opened } = useFolderThreadFoldStore.getState();
  const openedByDrag = withFoldersOpened(drawnRows(true), new Set(["kitchen"]), opened);

  expect(openedByDrag.map((row) => row.key)).toEqual(drawnRows(false).map((row) => row.key));
});
