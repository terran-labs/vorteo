import { describe, expect, it } from "vitest";
import {
  resolveWorkspaceToolAction,
  type WorkspaceTool,
  type WorkspaceToolAction,
} from "@/screens/workspace/workspace-tools";
import type { WorkspaceTab } from "@/workspace-tabs/model";

const firstThread: WorkspaceTab = {
  tabId: "thread-1",
  target: { kind: "agent", agentId: "agent-1" },
  createdAt: 1,
};
const lastThread: WorkspaceTab = {
  tabId: "thread-2",
  target: { kind: "agent", agentId: "agent-2" },
  createdAt: 2,
};
const terminal: WorkspaceTab = {
  tabId: "terminal-1",
  target: { kind: "terminal", terminalId: "terminal-1" },
  createdAt: 3,
};

describe("resolveWorkspaceToolAction", () => {
  const cases: {
    name: string;
    tool: WorkspaceTool;
    tabs: WorkspaceTab[];
    activeTabId: string | null;
    expected: WorkspaceToolAction;
  }[] = [
    {
      name: "opens Files when no tab shows it",
      tool: "files",
      tabs: [firstThread],
      activeTabId: "thread-1",
      expected: { kind: "open", target: { kind: "files" } },
    },
    {
      name: "opens the Changes list that has the diffs in it",
      tool: "changes",
      tabs: [firstThread],
      activeTabId: "thread-1",
      expected: { kind: "open", target: { kind: "changes_tree" } },
    },
    {
      name: "keeps the thread on screen",
      tool: "chat",
      tabs: [firstThread, lastThread],
      activeTabId: "thread-1",
      expected: { kind: "select", tabId: "thread-1" },
    },
    {
      name: "returns from a terminal to the last thread",
      tool: "chat",
      tabs: [firstThread, lastThread, terminal],
      activeTabId: "terminal-1",
      expected: { kind: "select", tabId: "thread-2" },
    },
    {
      name: "starts a terminal when there is none",
      tool: "terminal",
      tabs: [firstThread],
      activeTabId: "thread-1",
      expected: { kind: "new-terminal" },
    },
  ];

  it.each(cases)("$name", ({ tool, tabs, activeTabId, expected }) => {
    expect(resolveWorkspaceToolAction({ tool, tabs, activeTabId })).toEqual(expected);
  });
});
