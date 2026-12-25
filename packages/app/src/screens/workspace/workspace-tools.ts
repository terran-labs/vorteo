import type { WorkspaceTab, WorkspaceTabTarget } from "@/workspace-tabs/model";

export type WorkspaceTool = "chat" | "files" | "changes" | "terminal";

/** The tool a tab belongs to, or null for one that is none of the four, such as a browser. */
export function workspaceToolForTarget(
  target: WorkspaceTabTarget | null | undefined,
): WorkspaceTool | null {
  switch (target?.kind) {
    case "agent":
    case "draft":
    case "provider_subagent":
      return "chat";
    case "files":
    case "file":
    case "shared_files":
      return "files";
    case "working_diff":
    case "changes_tree":
    case "commit_diff":
    case "pull_request":
      return "changes";
    case "terminal":
      return "terminal";
    default:
      return null;
  }
}

export type WorkspaceToolAction =
  | { kind: "select"; tabId: string }
  | { kind: "open"; target: WorkspaceTabTarget }
  | { kind: "new-thread" }
  | { kind: "new-terminal" };

/**
 * What choosing a tool does. Chat and Terminal keep the tab on screen when it is one, then take
 * the last such tab, and start a new one only when there is none. Files and Changes are views the
 * workspace has once, so they are always the same target. Changes is the list with each file's
 * diff inside it, which is why compact screens have no separate Diff.
 */
export function resolveWorkspaceToolAction(input: {
  tool: WorkspaceTool;
  tabs: readonly WorkspaceTab[];
  activeTabId: string | null;
}): WorkspaceToolAction {
  if (input.tool === "files") return { kind: "open", target: { kind: "files" } };
  if (input.tool === "changes") return { kind: "open", target: { kind: "changes_tree" } };
  const matching = input.tabs.filter((tab) => workspaceToolForTarget(tab.target) === input.tool);
  const tab = matching.find((entry) => entry.tabId === input.activeTabId) ?? matching.at(-1);
  if (tab) return { kind: "select", tabId: tab.tabId };
  return { kind: input.tool === "chat" ? "new-thread" : "new-terminal" };
}
