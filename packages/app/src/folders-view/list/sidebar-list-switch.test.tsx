import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { SidebarViewMode } from "@/folders-view/directories/view-mode";
import type { SidebarStructure } from "@/folders-view/model/structure";
import type { SidebarListMode } from "@/stores/sidebar-view-store";
import { SidebarListSwitch } from "./sidebar-list-switch";

type Drawn = "today" | "folders" | "byDirectory" | "loading" | "shortcuts";

const cases: {
  name: string;
  structure: SidebarStructure;
  groupMode?: SidebarListMode;
  viewMode?: SidebarViewMode;
  drawn: Drawn[];
}[] = [
  {
    // The folder lists hold the open Space's shortcuts, which today's rows hold otherwise.
    name: "T1 draws the folder sidebar and its shortcuts only",
    structure: "folders",
    drawn: ["folders", "shortcuts"],
  },
  {
    name: "T2 draws today's sidebar without rendering the folder sidebar or its shortcuts",
    structure: "today",
    drawn: ["today"],
  },
  { name: "T4 draws the loading sidebar only", structure: "loading", drawn: ["loading"] },
  {
    name: "T5 draws By directory and the shortcuts in place of the folder list",
    structure: "folders",
    viewMode: "directory",
    drawn: ["byDirectory", "shortcuts"],
  },
  {
    name: "T6 draws today's sidebar while grouped by status, even where folders are drawn",
    structure: "folders",
    groupMode: "status",
    viewMode: "directory",
    drawn: ["today"],
  },
  {
    name: "T7 draws Recent with the list that draws the statuses",
    structure: "folders",
    groupMode: "recent",
    viewMode: "recent",
    drawn: ["today"],
  },
];

it.each(cases)("$name", ({ structure, groupMode = "project", viewMode = "folders", drawn }) => {
  const rendered: Drawn[] = [];

  function Sidebar({ kind }: { kind: Drawn }) {
    rendered.push(kind);
    return <div data-sidebar={kind} />;
  }

  renderToStaticMarkup(
    createElement(SidebarListSwitch, {
      structure,
      groupMode,
      viewMode,
      today: createElement(Sidebar, { kind: "today" }),
      folders: createElement(Sidebar, { kind: "folders" }),
      byDirectory: createElement(Sidebar, { kind: "byDirectory" }),
      loading: createElement(Sidebar, { kind: "loading" }),
      folderShortcuts: createElement(Sidebar, { kind: "shortcuts" }),
    }),
  );

  expect(rendered).toEqual(drawn);
});
