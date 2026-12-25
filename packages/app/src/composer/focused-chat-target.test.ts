import { beforeEach, describe, expect, it } from "vitest";
import {
  findPaneById,
  useWorkspaceLayoutStore,
  type WorkspaceLayout,
} from "@/stores/workspace-layout-store";
import { resolveFocusedChatTarget } from "./focused-chat-target";

function layoutWithTarget(
  target: import("@/workspace-tabs/model").WorkspaceTab["target"],
): WorkspaceLayout {
  return {
    root: {
      kind: "pane",
      pane: {
        id: "pane-1",
        tabIds: ["focused-tab"],
        focusedTabId: "focused-tab",
        tabs: [{ tabId: "focused-tab", target, createdAt: 1 }],
      },
    },
    focusedPaneId: "pane-1",
  } as WorkspaceLayout;
}

describe("focused chat target", () => {
  it("targets the focused agent draft", () => {
    expect(
      resolveFocusedChatTarget({
        serverId: "server-1",
        layout: layoutWithTarget({ kind: "agent", agentId: "agent-1" }),
      }),
    ).toEqual({ tabId: "focused-tab", draftKey: "agent:server-1:agent-1" });
  });

  it("targets the focused unsent draft", () => {
    expect(
      resolveFocusedChatTarget({
        serverId: "server-1",
        layout: layoutWithTarget({ kind: "draft", draftId: "draft-1" }),
      }),
    ).toEqual({ tabId: "focused-tab", draftKey: "draft:server-1:draft-1" });
  });

  it("does not guess when the focused tab is not a chat", () => {
    expect(
      resolveFocusedChatTarget({
        serverId: "server-1",
        layout: layoutWithTarget({ kind: "terminal", terminalId: "terminal-1" }),
      }),
    ).toBeNull();
  });

  it("targets a utility tab's parent chat", () => {
    const layout = {
      root: {
        kind: "pane",
        pane: {
          id: "pane-1",
          tabIds: ["agent-tab", "changes-tab"],
          focusedTabId: "changes-tab",
          tabs: [
            {
              tabId: "agent-tab",
              target: { kind: "agent", agentId: "agent-1" },
              createdAt: 1,
            },
            { tabId: "changes-tab", target: { kind: "working_diff" }, createdAt: 2 },
          ],
        },
      },
      focusedPaneId: "pane-1",
      parentTabIdByTabId: { "changes-tab": "agent-tab" },
    } as WorkspaceLayout;

    expect(resolveFocusedChatTarget({ serverId: "server-1", layout })).toEqual({
      tabId: "agent-tab",
      draftKey: "agent:server-1:agent-1",
    });
  });
  it("targets a chat in a neighbouring pane when the focused pane holds none", () => {
    const layout = {
      root: {
        kind: "group",
        group: {
          id: "group-1",
          direction: "horizontal",
          sizes: [0.5, 0.5],
          children: [
            {
              kind: "pane",
              pane: {
                id: "main",
                tabIds: ["agent-tab"],
                focusedTabId: "agent-tab",
                tabs: [
                  {
                    tabId: "agent-tab",
                    target: { kind: "agent", agentId: "agent-1" },
                    createdAt: 1,
                  },
                ],
              },
            },
            {
              kind: "pane",
              pane: {
                id: "explorer",
                tabIds: ["changes-tab"],
                focusedTabId: "changes-tab",
                tabs: [{ tabId: "changes-tab", target: { kind: "working_diff" }, createdAt: 2 }],
              },
            },
          ],
        },
      },
      focusedPaneId: "explorer",
    } as unknown as WorkspaceLayout;

    expect(resolveFocusedChatTarget({ serverId: "server-1", layout })).toEqual({
      tabId: "agent-tab",
      draftKey: "agent:server-1:agent-1",
    });
  });
});

describe("chat target of a view opened over a chat", () => {
  const WORKSPACE = "server-1:workspace-1";
  const OTHER_WORKSPACE = "server-1:workspace-2";
  const store = () => useWorkspaceLayoutStore.getState();
  const target = (workspaceKey = WORKSPACE) =>
    resolveFocusedChatTarget({
      serverId: "server-1",
      layout: store().layoutByWorkspace[workspaceKey],
    });
  const openChat = (agentId: string, workspaceKey = WORKSPACE) =>
    store().openTab({ workspaceKey, target: { kind: "agent", agentId }, intent: "reveal" })!;
  // What the + menu does: a new tab in the pane that shows the chat.
  const openFromMenu = (kind: "working_diff" | "files", workspaceKey = WORKSPACE) =>
    store().openTab({
      workspaceKey,
      target: { kind },
      intent: "new",
      placement: { mode: "pane", paneId: "main" },
    })!;

  beforeEach(() => {
    useWorkspaceLayoutStore.setState({
      layoutMode: "split-panes",
      sheetsByWorkspace: {},
      layoutByWorkspace: {},
      explorerSidebarPaneIdByWorkspace: {},
      sidePaneIdByWorkspace: {},
    });
  });

  it("is the chat that was showing, also through a second view", () => {
    openChat("agent-1");
    openChat("agent-2");
    openFromMenu("working_diff");
    expect(target()?.draftKey).toBe("agent:server-1:agent-2");
    openFromMenu("files");
    expect(target()?.draftKey).toBe("agent:server-1:agent-2");
  });

  it("is the chat behind a New tab page that became the view", () => {
    openChat("agent-1");
    const newTabId = store().openTab({
      workspaceKey: WORKSPACE,
      target: { kind: "new_tab" },
      intent: "new",
    })!;
    store().replaceTab(WORKSPACE, newTabId, { kind: "working_diff" });
    expect(target()?.draftKey).toBe("agent:server-1:agent-1");
  });

  it("does not tie other tabs launched from a New tab page to the chat", () => {
    openChat("agent-1");
    const [first, second] = ["terminal-1", "terminal-2"].map((terminalId) => {
      const tabId = store().openTab({
        workspaceKey: WORKSPACE,
        target: { kind: "new_tab" },
        intent: "new",
      })!;
      return store().replaceTab(WORKSPACE, tabId, { kind: "terminal", terminalId })!;
    });

    store().closeTab(WORKSPACE, second);

    const { root } = store().layoutByWorkspace[WORKSPACE];
    expect(findPaneById(root, "main")?.focusedTabId).toBe(first);
  });

  it("is the chat in use when the revealed view sits over another chat", () => {
    const leftChat = openChat("agent-1");
    store().openTab({ workspaceKey: WORKSPACE, target: { kind: "files" }, intent: "reveal" });
    const rightPaneId = store().splitPane(WORKSPACE, {
      tabId: "files",
      targetPaneId: "main",
      position: "right",
    })!;
    store().openTab({
      workspaceKey: WORKSPACE,
      target: { kind: "agent", agentId: "agent-2" },
      intent: "reveal",
      placement: { mode: "pane", paneId: rightPaneId },
    });
    store().focusTab(WORKSPACE, leftChat);

    store().openTab({ workspaceKey: WORKSPACE, target: { kind: "files" }, intent: "reveal" });

    expect(store().layoutByWorkspace[WORKSPACE].focusedPaneId).toBe(rightPaneId);
    expect(target()?.draftKey).toBe("agent:server-1:agent-1");
  });

  it("follows an unsent chat once it is sent", () => {
    const draftTabId = store().openTab({
      workspaceKey: WORKSPACE,
      target: { kind: "draft", draftId: "draft-1" },
      intent: "new",
    })!;
    openFromMenu("working_diff");
    expect(target()?.tabId).toBe(draftTabId);
    store().replaceTab(WORKSPACE, draftTabId, { kind: "agent", agentId: "agent-1" });
    expect(target()?.draftKey).toBe("agent:server-1:agent-1");
  });

  it("is none once that chat closes, or when only another workspace has a chat", () => {
    const chatTabId = openChat("agent-1");
    openFromMenu("working_diff");
    openFromMenu("working_diff", OTHER_WORKSPACE);
    expect(target(OTHER_WORKSPACE)).toBeNull();
    store().closeTab(WORKSPACE, chatTabId);
    expect(target()).toBeNull();
  });
});
