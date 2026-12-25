/**
 * @vitest-environment jsdom
 */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InMemoryFileSession } from "@/file-panels/file/testing";
import type { FileObservation, FileTarget } from "@/file-panels/file/handle";
import {
  createPaneFocusContextValue,
  PaneFocusProvider,
  PaneProvider,
  type PaneContextValue,
} from "@/panels/pane-context";
import { getPanelInstanceAttributes } from "@/panels/panel-instance-attributes";
import { ToastProvider } from "@/contexts/toast-context";
import { useSessionStore } from "@/stores/session-store";
import { NO_FILE_PREVIEWS, selectFilePreview, setFilePreviewModified } from "./open-files";
import { FilePreviews } from "./previews";

const TAB = { serverId: "previews-server", workspaceId: "workspace", tabId: "files" };
const noop = () => {};
const PANE: PaneContextValue = {
  ...TAB,
  host: "main",
  target: { kind: "files" },
  openTab: noop,
  openPreferredTarget: noop,
  closeCurrentTab: noop,
  retargetCurrentTab: noop,
  setCurrentTabState: noop,
  openFileInWorkspace: noop,
  openImportSheet: noop,
};
const FOCUS = createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true });

let disk: InMemoryFileSession;
let select: (path: string) => void;

/** The daemon's file calls over the in-memory disk. */
function fileClient(): DaemonClient {
  const daemon = {
    subscribeFile: (target: FileTarget, listener: (file: FileObservation) => void) =>
      disk.observe(target, listener),
    readFile: (cwd: string, path: string) => disk.read({ cwd, path }),
    writeFile: ({ cwd, path, ...write }: FileTarget & Parameters<typeof disk.write>[0]) =>
      disk.write({ ...write, target: { cwd, path } }),
  };
  return daemon as unknown as DaemonClient;
}

function FilesTab() {
  const [previews, setPreviews] = useState(NO_FILE_PREVIEWS);
  select = (path) => setPreviews((current) => selectFilePreview(current, path));
  const onModifiedChange = useCallback(
    (path: string, modified: boolean) =>
      setPreviews((current) => setFilePreviewModified(current, path, modified)),
    [],
  );
  return (
    <FilePreviews
      serverId={TAB.serverId}
      workspaceRoot="/repo"
      previews={previews}
      onModifiedChange={onModifiedChange}
    />
  );
}

function editorOf(path: string): EditorView {
  const host = screen.getByLabelText(`Source editor for ${path}`);
  const view = EditorView.findFromDOM(host.querySelector<HTMLElement>(".cm-editor")!);
  if (!view) throw new Error(`No editor for ${path}`);
  return view;
}

async function show(path: string): Promise<EditorView> {
  act(() => select(path));
  await screen.findByLabelText(`Source editor for ${path}`);
  return editorOf(path);
}

function type(editor: EditorView, text: string): void {
  act(() => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: text } }));
}

beforeEach(() => {
  // The tab watches its files only while the page is on screen with focus.
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  disk = new InMemoryFileSession();
  disk.put("one.ts", "one\n");
  disk.put("two.ts", "two\n");
  useSessionStore.getState().initializeSession(TAB.serverId, fileClient());
  useSessionStore.getState().updateSessionServerInfo(TAB.serverId, {
    serverId: TAB.serverId,
    hostname: "previews",
    version: "0.0.0",
    features: { workspaceFileEditing: true },
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider>
        <PaneProvider value={PANE}>
          <PaneFocusProvider value={FOCUS}>
            <FilesTab />
          </PaneFocusProvider>
        </PaneProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
});

afterEach(() => {
  cleanup();
  useSessionStore.getState().clearSession(TAB.serverId);
  vi.restoreAllMocks();
  window.dispatchEvent(new Event("blur"));
});

it("saves an edit left behind by showing another file at once", async () => {
  type(await show("one.ts"), "edited\n");
  await show("two.ts");

  await waitFor(() => expect(disk.text("one.ts")).toBe("edited\n"), { timeout: 3_000 });
  await waitFor(() => expect(getPanelInstanceAttributes(TAB).modified).toBe(false));
  expect((await show("one.ts")).state.doc.toString()).toBe("edited\n");
});

it("keeps a conflicted edit and its notice while other files are shown", async () => {
  type(await show("one.ts"), "mine\n");
  act(() => disk.put("one.ts", "external\n"));
  await screen.findByTestId("file-conflict-alert");

  // Saving the second file must not mark the tab as saved while the first still conflicts.
  type(await show("two.ts"), "two edited\n");
  await waitFor(() => expect(disk.text("two.ts")).toBe("two edited\n"), { timeout: 3_000 });
  expect(getPanelInstanceAttributes(TAB).modified).toBe(true);

  expect((await show("one.ts")).state.doc.toString()).toBe("mine\n");
  expect(screen.getByTestId("file-conflict-alert")).toBeDefined();
  expect(disk.text("one.ts")).toBe("external\n");
});
