import React, { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StatusIcon } from "@/components/status-icon";
import { ProjectStatusIndicator } from "@/components/sidebar/project-leading-visual";
import { StatusKey } from "@/components/sidebar/status-key";
import { ComposerTrackMark } from "@/composer/tracks";
import { statusKeyEntries, type SidebarStateBucket } from "@/utils/sidebar-agent-state";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

function mount(node: ReactElement): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

/** The states whose shared mark a surface drew, read from the mark itself. */
function drawnMarks(scope: Element | null): string[] {
  if (!scope) throw new Error("nothing to look in");
  return [...scope.querySelectorAll('[data-testid^="status-mark-"]')].map((element) =>
    (element.getAttribute("data-testid") ?? "").replace("status-mark-", ""),
  );
}

const STATES: SidebarStateBucket[] = ["needs_input", "failed", "attention", "running", "done"];

/**
 * Every place that shows how an agent is doing. A mark on an icon's corner leaves a quiet agent
 * unmarked, because the icon already holds the place; a slot of its own shows the idle dot.
 */
const SURFACES: {
  name: string;
  corner: boolean;
  render: (state: SidebarStateBucket) => ReactElement;
}[] = [
  {
    name: "a thread tab, palette entry or sub-agent row",
    corner: true,
    render: (state) => (
      <StatusIcon statusBucket={state} backdrop="surface0">
        <View />
      </StatusIcon>
    ),
  },
  {
    name: "a project icon",
    corner: true,
    render: (state) => (
      <ProjectStatusIndicator
        iconDataUri={null}
        displayName="Vorteo"
        projectViewKey="project"
        statusBucket={state}
        backdrop="surfaceSidebar"
      />
    ),
  },
  {
    name: "the sub-agent pill",
    corner: false,
    render: (state) => <ComposerTrackMark bucket={state} />,
  },
];

describe("status marks", () => {
  for (const surface of SURFACES) {
    it(`${surface.name} draws each state with the shared mark`, () => {
      for (const state of STATES) {
        const container = mount(surface.render(state));
        const expected = surface.corner && state === "done" ? [] : [state];
        expect(drawnMarks(container), state).toEqual(expected);
      }
    });
  }

  it("the hover key shows the mark each state really has beside its word", () => {
    const container = mount(<StatusKey current="failed" />);
    for (const { state } of statusKeyEntries("failed")) {
      const entry = container.querySelector(`[data-testid="sidebar-status-key-${state}"]`);
      expect(drawnMarks(entry), state).toEqual([state]);
    }
  });
});
