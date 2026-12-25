/** @vitest-environment jsdom */
import { type ReactNode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { leanRunnerGroups } from "@/screens/factory/lean/lean-model";
import { FactoryLeanStatusSchema } from "../../../../../plugins/factory/shared/lean";
import { FactoryLeanRunners, FactoryNeedsYou } from "./factory-card-lean-runners";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("@/utils/navigate-to-agent", () => ({ navigateToAgent: navigate }));
vi.mock("@/vorton-touch", () => ({ useVortonTouch: () => false }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { number?: number; title?: string }) =>
      options?.number ? `#${options.number} ${options.title}` : key,
  }),
}));
vi.mock("lucide-react-native", () => ({
  CircleAlert: () => null,
  CircleDashed: () => null,
  CircleX: () => null,
  Clock: () => null,
  Hourglass: () => null,
}));
vi.mock("@/components/ui/press-highlight", () => ({
  PressHighlight: ({
    children,
    disabled,
    onPress,
    testID,
  }: {
    children: ReactNode;
    disabled?: boolean;
    onPress: () => void;
    testID: string;
  }) => (
    <button type="button" data-testid={testID} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("@/stores/sidebar-collapsed-sections-store", async () => {
  const { create } = await import("zustand");
  return {
    useSidebarCollapsedSectionsStore: create<{
      collapsedWorkspaceGroupKeys: Set<string>;
      toggleWorkspaceGroupCollapsed: (key: string) => void;
    }>((set) => ({
      collapsedWorkspaceGroupKeys: new Set<string>(),
      toggleWorkspaceGroupCollapsed: (key) =>
        set(({ collapsedWorkspaceGroupKeys }) => {
          const next = new Set(collapsedWorkspaceGroupKeys);
          if (!next.delete(key)) next.add(key);
          return { collapsedWorkspaceGroupKeys: next };
        }),
    })),
  };
});
vi.mock("./container-row", () => ({
  SidebarSectionRow: ({
    title,
    testID,
    onToggle,
    collapsed,
  }: {
    title: string;
    testID: string;
    onToggle: () => void;
    collapsed: boolean;
  }) => (
    <button type="button" data-testid={testID} aria-expanded={!collapsed} onClick={onToggle}>
      {title}
    </button>
  ),
}));
vi.mock("./disclosure-body", () => ({
  SidebarDisclosureBody: ({ expanded, children }: { expanded: boolean; children: ReactNode }) =>
    expanded ? children : null,
}));
vi.mock("@/components/ui/context-menu", () => ({
  ContextMenu: () => null,
  ContextMenuContent: () => null,
  ContextMenuTrigger: () => null,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("groups simultaneous runners by issue and opens the exact reachable runner", () => {
  const status = FactoryLeanStatusSchema.parse({
    projectId: "project",
    mode: "lean",
    installation: "primary/project",
    revision: 2,
    lanes: [],
    alerts: [],
    escalations: [],
    issues: [
      {
        issue: 7,
        title: "Keyboard navigation",
        stage: "review",
        installation: "secondary/project",
        runner: { agentId: "builder", role: "lead", serverId: null },
        runners: [
          { agentId: "builder", role: "lead", serverId: null, friendlyName: "Build Mac" },
          {
            agentId: "reviewer",
            role: "reviewer",
            serverId: null,
            installation: "primary/project",
          },
        ],
        pr: null,
        lastActivityAt: null,
        deadline: null,
        waitingOn: null,
      },
    ],
  });
  render(
    <FactoryLeanRunners
      groupKey="factories:project"
      level={1}
      groups={leanRunnerGroups(status, null, "primary")}
    />,
  );
  const issue = screen.getByTestId("factory-card-issue-runners-7");
  expect(issue.textContent).toBe("#7 Keyboard navigation");
  const builder = screen.getByTestId<HTMLButtonElement>("factory-card-lean-runner-builder");
  expect(builder.textContent).toContain("Build Mac");
  expect(builder.disabled).toBe(true);
  fireEvent.click(builder);
  expect(navigate).not.toHaveBeenCalled();
  const reviewer = screen.getByTestId("factory-card-lean-runner-reviewer");
  expect(reviewer.textContent).toContain("primary");
  fireEvent.click(reviewer);
  expect(navigate).toHaveBeenCalledExactlyOnceWith({ agentId: "reviewer", serverId: "primary" });
  fireEvent.click(issue);
  expect(screen.queryByTestId("factory-card-lean-runner-reviewer")).toBeNull();
  fireEvent.click(issue);
  expect(screen.getByTestId("factory-card-lean-runner-reviewer")).toBeTruthy();
});

it("offers the overview only while a question needs the owner", () => {
  const open = vi.fn();
  const { rerender } = render(<FactoryNeedsYou level={1} summary={undefined} onPress={open} />);
  expect(screen.queryByTestId("factory-card-needs-you")).toBeNull();
  rerender(<FactoryNeedsYou level={1} summary="Which account should review?" onPress={open} />);
  fireEvent.click(screen.getByTestId("factory-card-needs-you"));
  expect(open).toHaveBeenCalledTimes(1);
});
