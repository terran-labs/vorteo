import React, {
  act,
  Profiler,
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { useAgentStreamTail } from "@/agent-stream/use-agent-stream-tail";
import { useSessionStore } from "@/stores/session-store";
import type { StreamItem } from "@/types/stream";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RetainedPanelActivity, useRetainedPanelActive } from "@/components/retained-panel";
import { RetainedChatContent as NativeChat } from "./retained-chat-content.native";
import { RetainedChatContent as WebChat } from "./retained-chat-content.web";
import { useMountedTabSet } from "@/screens/workspace/use-mounted-tab-set";

import {
  ComposerEditingScope,
  ComposerEditingSessionsProvider,
  WorkspaceComposerEditingSessionsProvider,
  useComposerEditingSession,
} from "@/composer/editing-session";
import {
  DiffDocumentWorkspaceCacheProvider,
  useDiffDocumentWorkspaceCache,
} from "@/git/diff-document/workspace-cache";
import {
  AssistantFileLinkResolverProvider,
  useAssistantFileLinkEnvironment,
} from "@/assistant-file-links";
import type { ContextBridge } from "@/components/ui/isolated-bottom-sheet-modal";

import { render as renderEnvironment } from "@testing-library/react";
import {
  SheetPaneHostProvider,
  useSheetPaneBridge,
  type SheetPaneHost,
} from "@/screens/workspace/sheet-pane/host";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useAssistantFileLinkActions, type InlinePathTarget } from "@/assistant-file-links";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const SHEET_PANE_HOST: SheetPaneHost = {
  workspaceKey: "host:workspace",
  serverId: "host",
  workspaceId: "workspace",
  isWorkspaceFocused: true,
  buildContent: () => {
    throw new Error("The environment probe builds no pane content");
  },
};
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

for (const [runtime, Chat] of [
  ["native", NativeChat],
  ["web", WebChat],
] as const) {
  it(`${runtime} retains local state while applying its hidden rendering policy`, async () => {
    let version = 0,
      commits = 0,
      mounts = 0;
    const listeners = new Set<() => void>();
    const subscribe = (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    };
    function Content() {
      const value = useSyncExternalStore(subscribe, () => version);
      const [local] = useState(() => "unsaved-local-draft");
      useLayoutEffect(() => {
        mounts++;
      }, []);
      useLayoutEffect(() => {
        commits++;
      });
      return (
        <span>
          {local}:{value}
        </span>
      );
    }
    const render = (active: boolean) =>
      act(() =>
        root.render(
          <RetainedPanelActivity active={active}>
            <Chat>
              <Content />
            </Chat>
          </RetainedPanelActivity>,
        ),
      );
    render(true);
    render(false);
    const hiddenCommits = commits;
    await act(async () => {
      version++;
      listeners.forEach((listener) => listener());
    });
    expect(commits - hiddenCommits).toBe(runtime === "native" ? 1 : 0);
    render(true);
    expect(container.textContent).toBe("unsaved-local-draft:1");
    // Web Suspense reruns layout effects on reveal; local state survives in both runtimes.
    expect(mounts).toBe(runtime === "native" ? 1 : 2);
  });
}

it("web chats come to rest after two hidden ones each took an update", async () => {
  // React schedules for itself here: `act` would hide work that never ends.
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const updates: Array<() => void> = [];
  const profile = {
    passes: 0,
    onRender() {
      profile.passes++;
    },
  };
  function Content({ index }: { index: number }) {
    const [value, setValue] = useState(0);
    useEffect(() => {
      updates[index] = () => setValue((current) => current + 1);
    }, [index]);
    return <span>{value}</span>;
  }
  const render = (active: boolean) =>
    root.render(
      <Profiler id="hidden-chats" onRender={profile.onRender}>
        {[0, 1].map((index) => (
          <RetainedPanelActivity key={index} active={active}>
            <WebChat>
              <Content index={index} />
            </WebChat>
          </RetainedPanelActivity>
        ))}
      </Profiler>,
    );
  try {
    render(true);
    await expect.poll(() => container.textContent).toBe("00");
    for (const shown of ["11", "22", "33"]) {
      render(false);
      // Past the time React holds a retry back after a tree was hidden.
      await pause(400);
      // Two updates in one task, as when one message reaches the stores of two chats.
      flushSync(updates[0]!);
      flushSync(updates[1]!);
      await pause(100);
      const settled = profile.passes;
      await pause(100);
      expect(profile.passes).toBe(settled);
      render(true);
      await expect.poll(() => container.textContent).toBe(shown);
    }
  } finally {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  }
});

it("retains modified panels beyond the LRU cap and evicts them normally after save", () => {
  let mounted: string[] = [];
  const allTabIds = ["a", "b", "c", "d", "e"];
  function Host({ active, modified }: { active: string; modified: Set<string> }) {
    const { mountedTabIds } = useMountedTabSet({
      activeTabId: active,
      allTabIds,
      retainedTabIds: modified,
      cap: 3,
    });
    mounted = [...mountedTabIds];
    return null;
  }
  const render = (active: string, modified = new Set<string>()) =>
    act(() => root.render(<Host active={active} modified={modified} />));
  render("a");
  render("b");
  render("c");
  render("d");
  expect(mounted).toEqual(["d", "c", "b"]);
  render("e", new Set(["a", "b", "c", "d"]));
  expect(mounted).toEqual(["e", "a", "b", "c", "d"]);
  render("e");
  expect(mounted).toEqual(["e", "a", "b"]);
});

describe("workspace sheet environment", () => {
  it("shares editing sessions and diff cache across the host, keeping resolver updates live", async () => {
    let bridge: ContextBridge = (children) => children;
    const observations = new Map<string, ReturnType<typeof useEnvironment>>();
    let mounts = 0;
    const queryClient = new QueryClient();
    const opened: Array<{ root: string; path: string }> = [];
    function useEnvironment() {
      return {
        session: useComposerEditingSession("chat"),
        cache: useDiffDocumentWorkspaceCache(),
        files: useAssistantFileLinkEnvironment(),
        active: useRetainedPanelActive(),
        actions: useAssistantFileLinkActions(),
      };
    }
    function Probe({ name }: { name: string }) {
      observations.set(name, useEnvironment());
      useEffect(() => {
        if (name === "sheet") mounts++;
      }, [name]);
      return null;
    }
    function CaptureBridge() {
      bridge = useSheetPaneBridge();
      return (
        <ComposerEditingScope tabId="file" targetKey="file:a">
          <Probe name="pane" />
        </ComposerEditingScope>
      );
    }
    function Capture() {
      return (
        <SheetPaneHostProvider value={SHEET_PANE_HOST}>
          <CaptureBridge />
        </SheetPaneHostProvider>
      );
    }
    function Source({ workspaceRoot, active }: { workspaceRoot: string; active: boolean }) {
      const onOpenFile = useCallback(
        (target: InlinePathTarget) => {
          opened.push({ root: workspaceRoot, path: target.path });
        },
        [workspaceRoot],
      );
      return (
        <QueryClientProvider client={queryClient}>
          <ComposerEditingSessionsProvider>
            <WorkspaceComposerEditingSessionsProvider
              workspaceKey="host:workspace"
              tabIds={["file"]}
            >
              <DiffDocumentWorkspaceCacheProvider>
                <AssistantFileLinkResolverProvider
                  workspaceRoot={workspaceRoot}
                  onOpenWorkspaceFile={onOpenFile}
                >
                  <RetainedPanelActivity active={active}>
                    <Capture />
                  </RetainedPanelActivity>
                </AssistantFileLinkResolverProvider>
              </DiffDocumentWorkspaceCacheProvider>
            </WorkspaceComposerEditingSessionsProvider>
          </ComposerEditingSessionsProvider>
        </QueryClientProvider>
      );
    }
    const source = renderEnvironment(<Source workspaceRoot="/before" active />);
    const sheetContent = (
      <ComposerEditingScope tabId="file" targetKey="file:a">
        <Probe name="sheet" />
      </ComposerEditingScope>
    );
    const sheet = renderEnvironment(
      <QueryClientProvider client={queryClient}>{bridge(sheetContent)}</QueryClientProvider>,
    );
    const pane = observations.get("pane")!;
    expect(observations.get("sheet")?.session).toBe(pane.session);
    expect(observations.get("sheet")?.cache).toBe(pane.cache);
    expect(observations.get("sheet")?.files.workspaceRoot).toBe("/before");
    const actions = observations.get("sheet")!.actions;
    act(() => pane.session.setFullscreen(true));
    source.rerender(<Source workspaceRoot="/after" active={false} />);
    // An action captured before the provider update must already use the live resolver value.
    await act(async () => actions.open({ href: "/after/linked.ts" }, "preferred"));
    expect(opened).toEqual([{ root: "/after", path: "/after/linked.ts" }]);
    sheet.rerender(
      <QueryClientProvider client={queryClient}>{bridge(sheetContent)}</QueryClientProvider>,
    );
    expect(observations.get("sheet")?.session).toBe(pane.session);
    expect(observations.get("sheet")?.session.getFullscreen()).toBe(true);
    expect(observations.get("sheet")?.cache).toBe(pane.cache);
    expect(observations.get("sheet")?.files.workspaceRoot).toBe("/after");
    expect(observations.get("sheet")?.active).toBe(false);
    expect(mounts).toBe(1);
    sheet.unmount();
    source.unmount();
  });
});

for (const [runtime, Chat] of [
  ["native", NativeChat],
  ["web", WebChat],
] as const) {
  it(`${runtime} ignores hidden stream chunks and reads the latest transcript on reveal`, async () => {
    const serverId = `hidden-stream-${runtime}`;
    const agentId = "background-agent";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null);
    const profile = {
      commits: 0,
      onRender() {
        profile.commits++;
      },
    };
    const publish = (text: string) => {
      const item: StreamItem = {
        id: "message",
        kind: "assistant_message",
        text,
        timestamp: new Date(),
      };
      store.setAgentStreamTail(serverId, new Map([[agentId, [item]]]));
    };
    function Content() {
      const items = useAgentStreamTail(serverId, agentId);
      const [draft] = useState("unsent draft");
      return (
        <span>
          {draft}:{items?.[0]?.kind === "assistant_message" ? items[0].text : ""}
        </span>
      );
    }
    const show = (active: boolean) =>
      act(() =>
        root.render(
          <Profiler id="workspace" onRender={profile.onRender}>
            <RetainedPanelActivity active={active}>
              <Chat>
                <Content />
              </Chat>
            </RetainedPanelActivity>
          </Profiler>,
        ),
      );
    try {
      publish("first chunk");
      show(true);
      expect(container.textContent).toBe("unsent draft:first chunk");
      show(false);
      const hiddenCommits = profile.commits;
      for (let index = 0; index < 10; index++) {
        await act(async () => publish(`chunk ${index}`));
      }
      expect(profile.commits).toBe(hiddenCommits);
      show(true);
      expect(container.textContent).toBe("unsent draft:chunk 9");
      await act(async () => publish("live after reveal"));
      expect(container.textContent).toBe("unsent draft:live after reveal");
    } finally {
      act(() => root.render(null));
      store.clearSession(serverId);
    }
  });
}
