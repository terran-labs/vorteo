import React, { act, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { EMPTY_SIDEBAR_FOLDER_STATE, useSidebarFolderStore } from "@/sidebar-folders/store";
import { FolderSettingsScreen } from "./folder-settings-screen";

vi.mock("@/components/adaptive-modal-sheet", () => ({
  AdaptiveModalSheet: ({
    header,
    children,
  }: {
    header: { title: string };
    children: ReactNode;
  }) => (
    <div role="dialog" aria-label={header.title}>
      {children}
    </div>
  ),
}));

// The project settings page is covered by its own suite; here it only shows what it was handed.
vi.mock("@/screens/project-settings-screen", () => ({
  default: (props: {
    serverId: string;
    projectId: string;
    folder: { title: string; notice: ReactNode };
  }) => (
    <div role="dialog" aria-label={props.folder.title}>
      <span>{`settings of ${props.serverId}/${props.projectId}`}</span>
      {props.folder.notice}
    </div>
  ),
}));

vi.mock("@/hooks/use-projects", () => ({
  useProjects: () => ({
    projects: [{ hosts: [{ serverId: "host", projectId: "orchard", repoRoot: "/srv/orchard" }] }],
  }),
}));

vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => [{ serverId: "host", label: "Studio" }],
}));

beforeEach(() => {
  vi.stubGlobal("React", React);
});

const NO_CLOSE = () => {};
const mounted: { root: Root; container: HTMLDivElement }[] = [];

function mount(node: ReactElement): void {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
}

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  useSidebarFolderStore.setState(EMPTY_SIDEBAR_FOLDER_STATE, true);
});

function folder(id: string, name: string) {
  return { id, name, parentId: null, createdAt: "2026-12-23T00:00:00.000Z" };
}

it("opens the directory's project settings and names the folders that share the directory", async () => {
  useSidebarFolderStore.setState({
    treeFolders: {
      apples: folder("apples", "Apples"),
      pears: folder("pears", "Pears"),
      plums: folder("plums", "Plums"),
    },
    folderPlaces: {
      apples: { serverId: "host", path: "/srv/orchard" },
      // The same directory, written with a trailing separator.
      pears: { serverId: "host", path: "/srv/orchard/" },
      plums: { serverId: "host", path: "/srv/elsewhere" },
    },
  });

  mount(<FolderSettingsScreen folderId="apples" onClose={NO_CLOSE} />);
  const shared = page.getByRole("dialog", { name: "Apples" });
  await expect.element(shared.getByText("settings of host/orchard")).toBeVisible();
  await expect.element(shared.getByText("/srv/orchard on Studio")).toBeVisible();
  await expect.element(shared.getByText(/which Pears also uses/)).toBeVisible();

  // A directory no project is rooted at says so instead of opening someone else's settings.
  mount(<FolderSettingsScreen folderId="plums" onClose={NO_CLOSE} />);
  const empty = page.getByRole("dialog", { name: "Plums" });
  await expect
    .element(empty.getByText(/No settings are kept for this directory yet/))
    .toBeVisible();
});
