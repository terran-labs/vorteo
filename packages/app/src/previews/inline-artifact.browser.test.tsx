import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { page } from "vitest/browser";
import { expect, it, vi } from "vitest";
import {
  AttachmentLightbox,
  type LightboxImage,
  type ImageLightboxSource,
} from "@/components/attachment-lightbox";
import { LinkedText } from "@/components/ui/linked-text";
import { PublishedImages } from "./published-images.web";
import { useArtifactLinkOpener } from "./artifact-link-context";
import { ArtifactLinkProvider } from "./inline-artifact";
import { PreviewWindow } from "./preview-window";
import { useOverlayRegistration } from "@/keyboard";
import { previewsQueryKey } from "./use-previews";

const mocks = vi.hoisted(() => ({
  ticket: vi.fn(),
  list: vi.fn(),
  open: vi.fn(),
  cancel: vi.fn(),
  go: vi.fn(),
  error: vi.fn(),
  markSeen: vi.fn(),
  split: vi.fn(),
  direct: true,
  baseUrl: "https://host.example",
}));

vi.mock("./model", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model")>();
  return {
    ...actual,
    thumbnailUrl: (base: string, id: string) =>
      base === "fixture"
        ? "data:image/svg+xml," +
          encodeURIComponent(
            `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><title>${id}</title><rect width="100%" height="100%" fill="green"/></svg>`,
          )
        : actual.thumbnailUrl(base, id),
  };
});

vi.mock("./open-browser", () => ({
  openBrowserLater: () => {
    mocks.open();
    return { go: mocks.go, cancel: mocks.cancel };
  },
}));
vi.mock("@/runtime/host-runtime", () => {
  const client = {
    previewsAction: mocks.ticket,
    listPreviews: mocks.list,
    observePreviewChanges: () => null,
    on: () => () => {},
  };
  return {
    useHosts: () => [],
    useHostRuntimeClient: () => client,
    useHostRuntimeIsConnected: () => true,
    useHostRuntimeSnapshot: () => ({ activeConnectionId: mocks.direct ? "tcp" : "relay" }),
  };
});
vi.mock("@/stores/download-store", () => ({
  resolveDaemonDownloadTarget: () => (mocks.direct ? { baseUrl: mocks.baseUrl } : null),
}));
vi.mock("@/stores/session-store", () => {
  const state = {
    sessions: {
      server: {
        serverInfo: { features: { previews: true } },
        agents: new Map(),
        workspaces: new Map(),
        agentDetails: new Map(),
      },
    },
  };
  return {
    useSessionStore: Object.assign((select: (value: typeof state) => unknown) => select(state), {
      getState: () => state,
    }),
  };
});
vi.mock("@/hooks/use-action-error", () => ({ useReportActionError: () => mocks.error }));
vi.mock("./use-artifact-review", () => ({
  useArtifactReview: () => ({ markSeen: mocks.markSeen }),
}));
// The real helper reaches the workspace layout and router, which this page does not load.
vi.mock("./open-in-split", () => ({ useOpenPreviewInSplit: () => mocks.split }));
vi.mock("./zoom", () => ({
  PreviewZoom: ({ initialVersionId }: { initialVersionId: string }) => initialVersionId,
}));

const versionId = "aBcd_efGh-1234567890";
function Link() {
  const open = useArtifactLinkOpener();
  const click = React.useCallback(() => open?.(versionId), [open]);
  return (
    <button type="button" onClick={click}>
      Open
    </button>
  );
}

it("resolves a newly published version on the first tap and rejects a removed version even when cached", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = new QueryClient();
  const key = previewsQueryKey("server", "thread");
  const empty = { revision: 1, versions: [], variantSets: [] };
  const live = {
    id: versionId,
    kind: "url",
    liveUrl: "https://preview.example/lab.html#trees",
    lineage: "study",
    number: 2,
  };
  const other = { ...live, id: "different-version-01", liveUrl: "https://preview.example/other" };
  const fresh = { ...empty, revision: 2, versions: [other, live] };
  client.setQueryData(key, empty);
  mocks.list.mockResolvedValue(empty);
  mocks.ticket.mockResolvedValueOnce({ gallery: fresh, ticket: "one" }).mockResolvedValueOnce({
    gallery: { ...empty, revision: 3, versions: [other] },
    ticket: "two",
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () =>
    act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ArtifactLinkProvider serverId="server" agentId="thread">
            <Link />
          </ArtifactLinkProvider>
        </QueryClientProvider>,
      ),
    );
  try {
    await render();
    const button = container.querySelector("button")!;
    await act(async () => {
      button.click();
      expect(mocks.open).toHaveBeenCalledOnce();
    });
    expect(mocks.ticket).toHaveBeenCalledWith({ kind: "ticket" }, "thread");
    expect(new URLSearchParams(new URL(mocks.go.mock.calls[0][0]).hash.slice(1)).get("next")).toBe(
      live.liveUrl,
    );
    expect(client.getQueryData(key)).toEqual(fresh);
    expect(mocks.error).not.toHaveBeenCalled();
    await act(async () => button.click());
    expect(mocks.cancel).toHaveBeenCalledOnce();
    expect(mocks.error).toHaveBeenCalledOnce();
    expect(mocks.go).toHaveBeenCalledOnce();
    expect(mocks.markSeen).not.toHaveBeenCalled();

    mocks.direct = false;
    const web = { ...live, kind: "web", liveUrl: undefined };
    await render();
    mocks.list.mockClear().mockResolvedValue({ ...empty, revision: 4, versions: [web] });
    await act(async () => button.click());
    expect(mocks.list).toHaveBeenCalledWith("thread");
    await vi.waitFor(() => expect(container.textContent).toContain(versionId));
    expect(mocks.markSeen).toHaveBeenCalledWith(versionId);
    mocks.direct = true;
    await render();
    mocks.list.mockClear().mockResolvedValue({ ...empty, revision: 5, versions: [web] });
    await act(async () => button.click());
    expect(mocks.list).toHaveBeenCalledWith("thread");
    expect(mocks.open).toHaveBeenCalledTimes(2);
    expect(mocks.error).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    client.clear();
    vi.unstubAllGlobals();
  }
});

const LIGHTBOX_METRICS = {
  frame: { x: 0, y: 0, width: 1280, height: 800 },
  insets: { top: 0, left: 0, bottom: 0, right: 0 },
};

it("opens image vorteo-artifact links in a variantSet without CancelledError under concurrent invalidations or rapid clicks", async () => {
  mocks.direct = true;
  mocks.baseUrl = "fixture";
  mocks.error.mockClear();
  mocks.markSeen.mockClear();
  mocks.open.mockClear();
  mocks.list.mockReset();

  const variantAId = "OJJ2jV9WqjXVQO2VIdrrVzsQ";
  const variantBId = "OZQZXCivvGrij8dhH24hxhuP";
  const createdAt = new Date().toISOString();
  const variantA = {
    id: variantAId,
    lineage: "hero-card-1080p",
    number: 1,
    title: "Hero Card (1080p)",
    kind: "image" as const,
    createdAt,
    agentId: "thread",
    workspaceId: "wks_hero",
    entry: "hero-1080p.png",
    sizeBytes: 2_500_000,
    hasThumbnail: true,
    variantSetId: "set_hero",
    variantLabel: "1080p",
    rating: null,
    approved: false,
    annotations: [],
  };
  const variantB = {
    ...variantA,
    id: variantBId,
    lineage: "hero-card-4k",
    title: "Hero Card (4K)",
    entry: "hero-4k.png",
    sizeBytes: 9_500_000,
    variantLabel: "4K",
  };
  const gallery = {
    revision: 10,
    versions: [variantA, variantB],
    variantSets: [
      {
        id: "set_hero",
        title: "Hero Card",
        versionIds: [variantAId, variantBId],
        winnerVersionId: null,
        reason: null,
        pickedAt: null,
      },
    ],
  };

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const key = previewsQueryKey("server", "thread");
  client.setQueryData(key, gallery);
  // Let the initial mount fetch finish cleanly with the cached gallery before clicking.
  mocks.list.mockResolvedValue(gallery);

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    root.render(
      <SafeAreaProvider initialMetrics={LIGHTBOX_METRICS}>
        <QueryClientProvider client={client}>
          <ArtifactLinkProvider serverId="server" agentId="thread">
            <LinkedText>{`[Hero Card 1080p](vorteo-artifact:${variantAId}) and [Hero Card 4K](vorteo-artifact:${variantBId})`}</LinkedText>
          </ArtifactLinkProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );
    await vi.waitFor(() => expect(mocks.list).toHaveBeenCalled());

    // Queue controlled listPreviews responses while triggering concurrent cache invalidations
    // that previously cancelled observer.refetch({ throwOnError: true }) with CancelledError.
    const pending: Array<(value: typeof gallery) => void> = [];
    mocks.list.mockImplementation(
      () =>
        new Promise((resolve) => {
          pending.push(resolve);
        }),
    );

    const linkA = page.getByText("Hero Card 1080p", { exact: true });
    await linkA.click();
    await Promise.resolve();
    void client.invalidateQueries({ queryKey: key });
    await Promise.resolve();
    void client.invalidateQueries({ queryKey: key });
    await Promise.resolve();
    for (const resolve of pending.splice(0)) {
      resolve({ ...gallery, revision: 11 });
    }

    const canvas = page.getByTestId("attachment-lightbox-canvas");
    await expect.element(canvas).toBeVisible();
    expect(canvas.element().querySelector("img")?.getAttribute("src")).toContain(variantAId);
    expect(mocks.error).not.toHaveBeenCalled();
    expect(mocks.markSeen).toHaveBeenCalledWith(variantAId);
    expect(mocks.open).not.toHaveBeenCalled();

    await page.getByTestId("attachment-lightbox-close").click();
    await expect.element(canvas).not.toBeInTheDocument();

    // Rapid clicks across two variants in the same set: out-of-order resolution should keep
    // the latest click and never surface CancelledError.
    const linkB = page.getByText("Hero Card 4K", { exact: true });
    await linkA.click();
    await Promise.resolve();
    await linkB.click();
    await vi.waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(2));
    const firstResolve = pending.shift()!;
    const secondResolve = pending.shift()!;
    secondResolve({ ...gallery, revision: 12 });
    await expect.element(canvas).toBeVisible();
    expect(canvas.element().querySelector("img")?.getAttribute("src")).toContain(variantBId);
    firstResolve({ ...gallery, revision: 12 });
    await Promise.resolve();
    expect(canvas.element().querySelector("img")?.getAttribute("src")).toContain(variantBId);
    expect(mocks.error).not.toHaveBeenCalled();
  } finally {
    mocks.baseUrl = "https://host.example";
    root.unmount();
    container.remove();
    client.clear();
  }
});

function webFixture() {
  const newest = {
    id: versionId,
    kind: "web" as const,
    number: 2,
    title: "Design review",
    lineage: "demo",
    createdAt: new Date().toISOString(),
    agentId: "thread",
    sizeBytes: 1,
    hasThumbnail: false,
    approved: false,
    rating: null,
    annotations: [],
  };
  const prior = { ...newest, id: "previous-version-000", number: 1 };
  const lineage = { lineage: "demo", newest, versions: [newest, prior] };
  const actions = {
    canAct: true,
    pending: false,
    pendingKind: undefined,
    act: vi.fn(),
    openInBrowser: vi.fn(),
    fetchGallery: vi.fn(),
  };
  const close = vi.fn();
  const root = createRoot(document.createElement("div"));
  const metrics = {
    frame: { x: 0, y: 0, width: 1280, height: 800 },
    insets: { top: 0, left: 0, bottom: 0, right: 0 },
  };
  return { root, metrics, actions, newest, prior, lineage, close };
}

it("keeps a sandboxed page mounted as review controls move and compare versions", async () => {
  const { PreviewZoom } = await vi.importActual<typeof import("./zoom")>("./zoom");
  const { root, metrics, actions, newest, prior, lineage, close } = webFixture();
  const click = async (name: string) => page.getByRole("button", { name, exact: true }).click();
  try {
    await page.viewport(1280, 800);
    root.render(
      <SafeAreaProvider initialMetrics={metrics}>
        <PreviewZoom
          serverId="server"
          lineage={lineage}
          httpBase={location.origin}
          actions={actions}
          onClose={close}
        />
      </SafeAreaProvider>,
    );
    const primary = page.getByTestId(`preview-frame-${newest.id}`);
    await expect.element(primary).toBeVisible();
    const frame = primary.element() as HTMLIFrameElement;
    expect(frame.sandbox.contains("allow-same-origin")).toBe(false);
    expect(frame.sandbox.contains("allow-scripts")).toBe(true);
    const browsingContext = frame.contentWindow;
    await click("More");
    await page.getByTestId("preview-dismiss-review").click({ position: { x: 24, y: 300 } });
    await expect.element(page.getByTestId("preview-review")).not.toBeInTheDocument();
    await click("More");
    await click("Compare");
    await expect.element(page.getByTestId(`preview-frame-${prior.id}`)).toBeVisible();
    await click("Move toolbar to bottom left");
    await page.viewport(390, 844);
    await click("More");
    await click("Stop comparing");
    await click("More");
    expect(primary.element()).toBe(frame);
    expect(frame.contentWindow).toBe(browsingContext);
    await click("Open in browser");
    expect(actions.openInBrowser).toHaveBeenCalledWith(newest.id);
    await click("Open in split tab");
    expect(mocks.split).toHaveBeenCalledWith(newest);
    expect(close).toHaveBeenCalledOnce();
    await click("Close preview");
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    root.unmount();
  }
});

it("expands the clicked publication and swipes in gallery order before measurement", async () => {
  const { newest, metrics, close } = webFixture();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const buildImage = (name: string) => ({
    ...newest,
    kind: "image" as const,
    entry: name + ".svg",
    title: name,
    id: name,
    hasThumbnail: true,
  });
  const versions = [buildImage("one"), buildImage("two"), buildImage("three")];
  const expand = vi.fn();
  try {
    root.render(
      <PublishedImages base="fixture" versions={versions} expand={expand} openOriginal={vi.fn()} />,
    );
    await page.getByRole("button", { name: "Next image" }).click();
    const button = page.getByRole("button", { name: "Expand two.svg" });
    await expect.element(button).toBeEnabled();
    await button.click();
    const [uri, images] = expand.mock.calls[0];
    expect(images.map((image: { fileName: string }) => image.fileName)).toEqual([
      "one.svg",
      "two.svg",
      "three.svg",
    ]);
    expect(uri).toBe(images[1].uri);
    expect(uri).not.toBe(images[0].uri);
    // Reproduce a first swipe before the browser reports the canvas size.
    const observe = ResizeObserver.prototype.observe;
    const measurements = vi
      .spyOn(ResizeObserver.prototype, "observe")
      .mockImplementation(function (this: ResizeObserver, target, options) {
        if (target.getAttribute("data-testid") !== "attachment-lightbox-canvas") {
          observe.call(this, target, options);
        }
      });
    const canvas = page.getByTestId("attachment-lightbox-canvas");
    try {
      const source = gallerySource(uri, images);
      root.render(
        <SafeAreaProvider initialMetrics={metrics}>
          <AttachmentLightbox source={source} onClose={close} />
        </SafeAreaProvider>,
      );
      await expect.element(canvas).toBeVisible();
    } finally {
      measurements.mockRestore();
    }
    const first = canvas.element();
    const currentImage = () => canvas.element().querySelector("img")?.getAttribute("src");
    const swipe = (element: Element, id: number, type: string, clientX: number) =>
      element.dispatchEvent(
        new PointerEvent(type, {
          pointerId: id,
          pointerType: "touch",
          clientX,
          clientY: 100,
          bubbles: true,
        }),
      );
    // Synthetic pointer events have no hardware capture slot.
    vi.spyOn(first, "setPointerCapture").mockImplementation(() => {});
    await act(async () => {
      swipe(first, 1, "pointerdown", 260);
      swipe(first, 2, "pointerdown", 160);
      swipe(first, 2, "pointerup", 160);
      swipe(first, 1, "pointerup", 100);
    });
    expect(canvas.element()).toBe(first);
    swipe(first, 3, "pointerdown", 260);
    swipe(first, 3, "pointermove", 120);
    swipe(first, 3, "pointerup", 100);
    await vi.waitFor(() => expect(currentImage()).toBe(images[2].uri));
    await page.getByTestId("attachment-lightbox-next").click();
    await vi.waitFor(() => expect(currentImage()).toBe(images[0].uri));
    await page.getByTestId("attachment-lightbox-close").click();
    expect(close).toHaveBeenCalledOnce();
  } finally {
    root.unmount();
    container.remove();
  }
});

function DialogWithPreview({ preview }: { preview: boolean }) {
  const setScope = useOverlayRegistration({
    keys: [],
    active: true,
    layer: 20,
    onKeyDown: () => false,
  });
  return (
    <div ref={setScope} tabIndex={-1}>
      <button type="button">In dialog</button>
      {preview ? (
        <PreviewWindow title="Mock-up" canOpen onOpen={noop} onClose={noop} review={null}>
          {null}
        </PreviewWindow>
      ) : null}
    </div>
  );
}
const noop = () => {};

it("opens a preview window over a dialog without the two fighting for focus", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let moves = 0;
  const count = () => {
    moves += 1;
  };
  document.addEventListener("focusin", count, true);
  try {
    const render = (preview: boolean) =>
      act(async () =>
        root.render(
          <SafeAreaProvider>
            <DialogWithPreview preview={preview} />
          </SafeAreaProvider>,
        ),
      );
    // The dialog is open first, as the full Questions view is when a link in it is clicked.
    await render(false);
    await render(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const preview = page.getByTestId("preview-zoom").element();
    expect(preview.contains(document.activeElement)).toBe(true);
    expect(moves).toBeLessThan(10);
  } finally {
    document.removeEventListener("focusin", count, true);
    root.unmount();
    container.remove();
  }
});

function gallerySource(uri: string, gallery: LightboxImage[]): ImageLightboxSource {
  return { type: "uri", uri, gallery };
}
