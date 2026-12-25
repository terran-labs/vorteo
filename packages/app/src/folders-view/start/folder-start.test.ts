import { describe, expect, it } from "vitest";
import { THREAD_FOLDER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { startFromFolder } from "@/folders-view/dialogs/start-from-folder";
import {
  fileByLabel,
  folderStartFolder,
  folderThreadOptions,
  planFolderStart,
  retainedThreadLabels,
  routePickedPlace,
  sheetComposerDirectory,
  sheetPickedPlace,
  sheetStartTarget,
} from "./folder-start";

const tree = {
  treeFolders: {
    house: { id: "house", name: "Oak St", parentId: null, createdAt: "" },
    kitchen: { id: "kitchen", name: "Oak St Kitchen", parentId: "house", createdAt: "" },
  },
  folderPlacesByServer: {},
  folderPlaces: { house: { serverId: "demo", path: "/redwood/oak" } },
  folderForward: { cabinets: "kitchen", attic: null },
  startingPlaces: {},
};

describe("folderStartFolder", () => {
  const ready = {
    structure: "folders" as const,
    folderId: "cabinets",
    tree,
    threadFoldersSupported: true,
  };

  it("is off while today's sidebar is drawn", () => {
    expect(folderStartFolder({ ...ready, structure: "today" })).toBeNull();
  });

  it("is off for a folder the tree does not hold", () => {
    expect(folderStartFolder({ ...ready, folderId: "garage" })).toBeNull();
  });

  it("is off when the sidebar's Host does not file threads", () => {
    expect(folderStartFolder({ ...ready, threadFoldersSupported: false })).toBeNull();
  });

  it("follows a removed folder's forward when every condition holds", () => {
    expect(folderStartFolder(ready)).toEqual({ folderId: "kitchen", removed: true });
  });

  it("keeps folder mode at the top level for a folder removed to the top", () => {
    expect(folderStartFolder({ ...ready, folderId: "attic" })).toEqual({
      folderId: null,
      removed: true,
    });
  });
});

describe("planFolderStart", () => {
  const start = startFromFolder({
    folderId: "kitchen",
    serverId: "demo",
    picked: null,
    supported: true,
    tree,
    directoryAvailable: () => true,
  });
  const base = {
    start,
    launch: "chat" as const,
    createsWorktree: false,
    sheetDirectory: "/redwood",
    draftId: "draft-1",
  };
  const label = { [THREAD_FOLDER_ID_LABEL]: "kitchen" };

  it("creates a filed thread in the folder's place and reuses its live workspace", () => {
    expect(planFolderStart(base)).toEqual({
      route: "create-agent",
      cwd: "/redwood/oak",
      labels: label,
      reuseDirectoryRecord: true,
      idempotencyKey: "draft-1:thread",
      withPrompt: true,
    });
  });

  it("sends as before, unlabelled, outside folder mode", () => {
    expect(planFolderStart({ ...base, start: null })).toEqual({ route: "today" });
  });

  it("creates a worktree's workspace with the label on its thread when the daemon needs one", () => {
    expect(planFolderStart({ ...base, createsWorktree: true })).toEqual({
      route: "create-workspace",
      labels: label,
    });
  });

  it("creates a filed thread without a prompt for an empty send", () => {
    expect(planFolderStart({ ...base, launch: "empty" })).toMatchObject({
      route: "create-agent",
      withPrompt: false,
    });
  });

  it("launches a terminal as before", () => {
    expect(planFolderStart({ ...base, launch: "terminal" })).toEqual({ route: "today" });
  });

  it("sends nothing and asks for a directory when no place resolves and none is chosen", () => {
    const placeless = startFromFolder({
      folderId: "kitchen",
      serverId: "studio",
      picked: null,
      supported: true,
      tree,
      directoryAvailable: () => true,
    });
    expect(planFolderStart({ ...base, start: placeless, sheetDirectory: "" })).toEqual({
      route: "needs-directory",
    });
  });

  it("sends nothing once folder mode is lost, while a terminal launches as before", () => {
    expect(planFolderStart({ ...base, folderModeLost: true })).toEqual({
      route: "folder-mode-lost",
    });
    expect(planFolderStart({ ...base, launch: "terminal", folderModeLost: true })).toEqual({
      route: "today",
    });
  });

  it("waits while the sidebar has unsent edits, so a new folder reaches the Host first", () => {
    expect(planFolderStart({ ...base, sidebarSaving: true })).toEqual({ route: "folders-saving" });
    expect(planFolderStart({ ...base, launch: "related", sidebarSaving: true })).toEqual({
      route: "folders-saving",
    });
  });

  it("sends a retry after a failed attempt under a new key", () => {
    expect(planFolderStart({ ...base, attempt: 1 })).toMatchObject({
      idempotencyKey: "draft-1:thread:1",
    });
  });

  it("files an empty send on the worktree route by label, and never places it", () => {
    expect(fileByLabel(planFolderStart({ ...base, launch: "empty", createsWorktree: true }))).toBe(
      true,
    );
    expect(fileByLabel(planFolderStart({ ...base, start: null }))).toBe(false);
  });

  it("files a thread sent into a related workspace", () => {
    expect(planFolderStart({ ...base, launch: "related" })).toEqual({
      route: "existing-workspace",
      labels: label,
    });
  });
});

describe("folderThreadOptions", () => {
  it("sends today's agent with the folder's directory, label and reuse choice", () => {
    const agent = {
      config: { provider: "codex" as const, cwd: "/redwood" },
      initialPrompt: "Measure the cabinets",
      clientMessageId: "draft-1:initial-message",
    };
    const options = folderThreadOptions(agent, {
      route: "create-agent",
      cwd: "/redwood/oak",
      labels: { [THREAD_FOLDER_ID_LABEL]: "kitchen" },
      reuseDirectoryRecord: true,
      idempotencyKey: "draft-1:thread",
      withPrompt: true,
    });
    expect(options).toEqual({
      config: { provider: "codex", cwd: "/redwood/oak" },
      initialPrompt: "Measure the cabinets",
      clientMessageId: "draft-1:initial-message",
      cwd: "/redwood/oak",
      labels: { [THREAD_FOLDER_ID_LABEL]: "kitchen" },
      reuseDirectoryRecord: true,
      idempotencyKey: "draft-1:thread",
    });
  });
});

describe("sheetPickedPlace", () => {
  const pick = {
    pick: { serverId: "demo", viewKey: "redwood" },
    selectedViewKey: "redwood",
    selectedSourceDirectory: "/redwood/oak",
  };

  it("drops a pick made on another daemon than the sheet now targets", () => {
    expect(sheetPickedPlace({ ...pick, serverId: "studio" })).toBeNull();
    expect(sheetPickedPlace({ ...pick, serverId: "demo" })).toEqual({
      serverId: "demo",
      path: "/redwood/oak",
    });
  });

  it("does not count a pick the picker refused", () => {
    expect(sheetPickedPlace({ ...pick, serverId: "demo", selectedViewKey: "cedar" })).toBeNull();
  });
});

describe("retainedThreadLabels", () => {
  it("keeps the labels consumed with the pending submission for a retried create", () => {
    const labels = { [THREAD_FOLDER_ID_LABEL]: "kitchen" };
    expect(retainedThreadLabels(undefined, labels)).toEqual(labels);
  });
});

describe("sheetComposerDirectory", () => {
  it("browses the folder's place while the thread starts there, else the shown project", () => {
    const input = {
      folderPlace: "/redwood/oak",
      isolation: "local" as const,
      multiplicity: true,
      selectedSourceDirectory: "/other/repo",
    };
    expect(sheetComposerDirectory(input)).toBe("/redwood/oak");
    expect(sheetComposerDirectory({ ...input, isolation: "worktree" })).toBe("/other/repo");
    expect(sheetComposerDirectory({ ...input, folderPlace: null })).toBe("/other/repo");
  });
});

describe("sheetStartTarget", () => {
  const oak = { name: "oak", hosts: [{ serverId: "demo", iconWorkingDir: "/redwood/oak" }] };
  const elm = { name: "elm", hosts: [{ serverId: "demo", iconWorkingDir: "/redwood/elm" }] };
  const base = {
    picker: { project: elm, sourceDirectory: "/redwood/elm" },
    projects: [oak, elm],
    serverId: "demo",
  };

  it.each([
    // The folder's directory decides, and the project rooted there comes with it unasked.
    ["/redwood/oak/", { project: oak, sourceDirectory: "/redwood/oak/" }],
    // A directory with no project yet is sent alone; the daemon finds or makes its record.
    ["/redwood/new", { project: null, sourceDirectory: "/redwood/new" }],
    // Nothing resolved: the node's home, with no project.
    [null, { project: null, sourceDirectory: null }],
  ])("starts in %s with no project chosen", (startDirectory, expected) => {
    expect(sheetStartTarget({ ...base, projectScreensShown: false, startDirectory })).toEqual(
      expected,
    );
  });

  it("keeps the picker's project and directory while the project screens are shown", () => {
    expect(
      sheetStartTarget({ ...base, projectScreensShown: true, startDirectory: "/redwood/oak" }),
    ).toEqual(base.picker);
  });

  it.each([
    // The route's project gives the first pick; a folder on the route decides instead.
    [undefined, "demo", { serverId: "demo", path: "/redwood/oak" }],
    ["house", "demo", null],
    // On another daemon neither the project's root nor the route's directory applies.
    [undefined, "other", null],
  ])("picks the route's directory for folder %s on %s", (routeFolderId, serverId, expected) => {
    expect(
      routePickedPlace({
        routeFolderId,
        serverId,
        routeServerId: "demo",
        routeProject: oak,
        routeDirectory: "/redwood/dir",
      }),
    ).toEqual(expected);
  });

  it("matches a project only on the daemon the thread starts on", () => {
    const target = sheetStartTarget({
      ...base,
      serverId: "other",
      projectScreensShown: false,
      startDirectory: "/redwood/oak",
    });
    expect(target.project).toBeNull();
  });
});
