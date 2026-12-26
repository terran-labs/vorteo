// @vitest-environment jsdom
import React, { act, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Pencil } from "lucide-react-native";

vi.mock("@/vorton-touch", () => ({
  useVortonTouch: () => false,
}));

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => children,
  TooltipContent: () => null,
  TooltipText: () => null,
}));

import { CardDisclosure } from "./card-disclosure";
import { CardTileContext } from "./card-grid";
import { CountBadge } from "@/components/ui/count-badge";
import { TaskCardAction, TaskCardActions, TaskCardHeader, TaskCardTitle } from "./task-card";
import { TaskCardHeaderHoverContext } from "./task-card-styles";

function HoverContextProbe({ testID }: { testID: string }) {
  const owned = useContext(TaskCardHeaderHoverContext);
  return <span data-testid={testID}>{String(owned)}</span>;
}

const HEADING_ICON = <span />;
const MEDIUM_TILE = { compact: true, width: 145 };
const TIGHT_TILE = { compact: true, width: 100 };
const SKILLS_COUNT = <CountBadge label="41" accessibilityLabel="41 skills" testID="skills-count" />;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("TaskCardHeader full-width hover ownership", () => {
  it("delegates full-width header hover to TaskCardHeader for disclosure cards while keeping disclosure and trailing actions independent", () => {
    const onToggle = vi.fn();
    const onEdit = vi.fn();

    act(() => {
      root.render(
        <TaskCardHeader testID="tasks-header">
          <HoverContextProbe testID="interactive-hover-owned" />
          <CardDisclosure
            icon={HEADING_ICON}
            title="Tasks"
            expanded
            onPress={onToggle}
            testID="tasks-toggle"
          />
          <TaskCardActions>
            <TaskCardAction
              iconOnly
              leftIcon={Pencil}
              accessibilityLabel="Edit tasks"
              onPress={onEdit}
              testID="tasks-edit"
            />
          </TaskCardActions>
        </TaskCardHeader>,
      );
    });

    expect(container.querySelector('[data-testid="interactive-hover-owned"]')?.textContent).toBe(
      "true",
    );

    const toggleEl = container.querySelector<HTMLElement>('[data-testid="tasks-toggle"]');
    const editEl = container.querySelector<HTMLElement>('[data-testid="tasks-edit"]');
    expect(toggleEl).not.toBeNull();
    expect(editEl).not.toBeNull();

    act(() => toggleEl!.click());
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onEdit).not.toHaveBeenCalled();

    act(() => editEl!.click());
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("keeps static TaskCardTitle headers and hoverless headers non-hoverable", () => {
    act(() => {
      root.render(
        <>
          <TaskCardHeader testID="static-header">
            <HoverContextProbe testID="static-hover-owned" />
            <TaskCardTitle>Static title</TaskCardTitle>
          </TaskCardHeader>
          <TaskCardHeader testID="hoverless-header" hoverless>
            <HoverContextProbe testID="hoverless-hover-owned" />
            <CardDisclosure
              icon={HEADING_ICON}
              title="Global"
              expanded
              onPress={vi.fn()}
              testID="global-toggle"
            />
          </TaskCardHeader>
        </>,
      );
    });

    expect(container.querySelector('[data-testid="static-hover-owned"]')?.textContent).toBe(
      "false",
    );
    expect(container.querySelector('[data-testid="hoverless-hover-owned"]')?.textContent).toBe(
      "false",
    );
  });

  it("shows collapsedTitle and count chip when a collapsed tile has room, and keeps the title when tighter", () => {
    const onPress = vi.fn();

    act(() => {
      root.render(
        <CardTileContext.Provider value={MEDIUM_TILE}>
          <CardDisclosure
            icon={HEADING_ICON}
            title="Setup & skills"
            collapsedTitle="Skills"
            expanded={false}
            onPress={onPress}
            count={SKILLS_COUNT}
            testID="skills-toggle"
          />
        </CardTileContext.Provider>,
      );
    });

    const mediumTitle = container.querySelector<HTMLElement>('[data-testid="skills-toggle-title"]');
    const mediumMeta = container.querySelector<HTMLElement>(
      '[data-testid="skills-toggle-metadata"]',
    );
    expect(mediumTitle?.textContent).toBe("Skills");
    expect(mediumTitle?.style.display).not.toBe("none");
    expect(mediumMeta?.style.display).not.toBe("none");
    expect(container.querySelector('[data-testid="skills-count"]')?.textContent).toBe("41");

    act(() => {
      root.render(
        <CardTileContext.Provider value={TIGHT_TILE}>
          <CardDisclosure
            icon={HEADING_ICON}
            title="Setup & skills"
            collapsedTitle="Skills"
            expanded={false}
            onPress={onPress}
            count={SKILLS_COUNT}
            testID="skills-toggle"
          />
        </CardTileContext.Provider>,
      );
    });

    const tightTitle = container.querySelector<HTMLElement>('[data-testid="skills-toggle-title"]');
    const tightMeta = container.querySelector<HTMLElement>(
      '[data-testid="skills-toggle-metadata"]',
    );
    expect(tightTitle?.textContent).toBe("Skills");
    expect(tightTitle?.style.display).toBe("none");
    expect(tightMeta?.style.display).not.toBe("none");
    expect(container.querySelector('[data-testid="skills-count"]')?.textContent).toBe("41");
  });
});
