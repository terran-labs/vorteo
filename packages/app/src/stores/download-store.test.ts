import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FileHandle, getOpenedFileDownload, type FileSession } from "@/file-panels/file/handle";
import { defaultHostAppearance } from "@/hosts/appearance";
import {
  useDownloadStore,
  type Download,
  type DownloadedBytes,
  type SessionStreamFileOptions,
} from "@/stores/download-store";
import type {
  DirectTcpHostConnection,
  HostProfile,
  RelayHostConnection,
} from "@/types/host-connection";

const browserDownloadMock = vi.hoisted(() => ({
  triggerBrowserDownload: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./browser-download", () => ({
  isAbortError: (error: unknown) => error instanceof Error && error.name === "AbortError",
  triggerBrowserDownload: browserDownloadMock.triggerBrowserDownload,
}));

const FILE_BYTES = new TextEncoder().encode("relay download payload");
const FILE_PATH = "reports/données été.bin";
const FILE_NAME = "données été.bin";
const MIME_TYPE = "application/octet-stream";

const relayConnection: RelayHostConnection = {
  id: "relay:relay.paseo.sh:443",
  type: "relay",
  relayEndpoint: "relay.paseo.sh:443",
  daemonPublicKeyB64: "cHVibGljLWtleQ==",
};

// The #3753 shape: the relay hostname stored as a directTcp entry that nothing can reach.
const staleTcpConnection: DirectTcpHostConnection = {
  id: "direct:relay.paseo.sh:443",
  type: "directTcp",
  endpoint: "relay.paseo.sh:443",
};

const localTcpConnection: DirectTcpHostConnection = {
  id: "direct:localhost:6767",
  type: "directTcp",
  endpoint: "localhost:6767",
};

function profileWith(connections: HostProfile["connections"]): HostProfile {
  return {
    serverId: "srv_remote",
    label: "Remote",
    appearance: defaultHostAppearance(),
    lifecycle: {},
    connections,
    preferredConnectionId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function createTokenRequest(size: number | null = FILE_BYTES.byteLength) {
  const requested: string[] = [];
  return {
    requested,
    request: async (path: string) => {
      requested.push(path);
      return { token: "tok", fileName: FILE_NAME, mimeType: MIME_TYPE, size, error: null };
    },
  };
}

function createFileReader(read: () => Promise<{ bytes: Uint8Array; size: number }>) {
  const requested: string[] = [];
  return {
    requested,
    read: async (path: string) => {
      requested.push(path);
      return read();
    },
  };
}

function createFileSaver() {
  const savedFiles: DownloadedBytes[] = [];
  return {
    savedFiles,
    save: async (file: DownloadedBytes) => {
      savedFiles.push(file);
      return null;
    },
  };
}

interface StartInput {
  profile: HostProfile;
  activeConnectionId: string | null;
  token?: ReturnType<typeof createTokenRequest>;
  reader?: ReturnType<typeof createFileReader>;
  saver?: ReturnType<typeof createFileSaver>;
}

async function startDownload(input: StartInput): Promise<Download | undefined> {
  const token = input.token ?? createTokenRequest();
  const reader =
    input.reader ??
    createFileReader(async () => ({ bytes: FILE_BYTES, size: FILE_BYTES.byteLength }));
  const saver = input.saver ?? createFileSaver();
  await useDownloadStore.getState().startDownload({
    serverId: "srv_remote",
    scopeId: "workspace-1",
    fileName: FILE_NAME,
    path: FILE_PATH,
    daemonProfile: input.profile,
    activeConnectionId: input.activeConnectionId,
    requestFileDownloadToken: token.request,
    readFile: reader.read,
    saveFile: saver.save,
  });
  const { activeDownloadId, downloads } = useDownloadStore.getState();
  return activeDownloadId ? downloads.get(activeDownloadId) : undefined;
}

function waitForSignalAbort(signal?: AbortSignal): Promise<void> {
  return new Promise<void>((_resolve, reject) => {
    signal?.addEventListener("abort", () => {
      const abortError = new Error("Download was cancelled.");
      abortError.name = "AbortError";
      reject(abortError);
    });
  });
}

describe("download store transport selection", () => {
  beforeEach(() => {
    browserDownloadMock.triggerBrowserDownload.mockReset().mockResolvedValue(undefined);
    useDownloadStore.setState({ downloads: new Map(), activeDownloadId: null });
  });

  it("downloads over the session when the active connection is the relay", async () => {
    const token = createTokenRequest();
    const reader = createFileReader(async () => ({
      bytes: FILE_BYTES,
      size: FILE_BYTES.byteLength,
    }));
    const saver = createFileSaver();

    const download = await startDownload({
      profile: profileWith([relayConnection]),
      activeConnectionId: relayConnection.id,
      token,
      reader,
      saver,
    });

    expect(download).toMatchObject({ fileName: FILE_NAME, status: "complete" });
    expect(token.requested).toEqual([FILE_PATH]);
    expect(reader.requested).toEqual([FILE_PATH]);
    expect(saver.savedFiles).toEqual([
      { bytes: FILE_BYTES, fileName: FILE_NAME, mimeType: MIME_TYPE },
    ]);
  });

  it("does not impose a 64 MB maxBytes cap on session reads", async () => {
    const readRequests: Array<{ path: string; maxBytes: number | undefined }> = [];
    const saver = createFileSaver();
    await useDownloadStore.getState().startDownload({
      serverId: "srv_remote",
      scopeId: "workspace-1",
      fileName: FILE_NAME,
      path: FILE_PATH,
      daemonProfile: profileWith([relayConnection]),
      activeConnectionId: relayConnection.id,
      requestFileDownloadToken: createTokenRequest(150 * 1024 * 1024).request,
      readFile: async (path: string, maxBytes?: number) => {
        readRequests.push({ path, maxBytes });
        return { bytes: FILE_BYTES, size: FILE_BYTES.byteLength };
      },
      saveFile: saver.save,
    });
    expect(readRequests).toEqual([{ path: FILE_PATH, maxBytes: undefined }]);
    expect(saver.savedFiles).toEqual([
      { bytes: FILE_BYTES, fileName: FILE_NAME, mimeType: MIME_TYPE },
    ]);
  });

  it("ignores a directTcp entry that is not the active connection", async () => {
    const reader = createFileReader(async () => ({
      bytes: FILE_BYTES,
      size: FILE_BYTES.byteLength,
    }));
    const saver = createFileSaver();

    const download = await startDownload({
      profile: profileWith([staleTcpConnection, relayConnection]),
      activeConnectionId: relayConnection.id,
      reader,
      saver,
    });

    expect(download).toMatchObject({ status: "complete" });
    expect(reader.requested).toEqual([FILE_PATH]);
    expect(saver.savedFiles).toHaveLength(1);
  });

  it("keeps the HTTP token download when the active connection is directTcp", async () => {
    const reader = createFileReader(async () => ({
      bytes: FILE_BYTES,
      size: FILE_BYTES.byteLength,
    }));
    const saver = createFileSaver();

    const download = await startDownload({
      profile: profileWith([localTcpConnection, relayConnection]),
      activeConnectionId: localTcpConnection.id,
      reader,
      saver,
    });

    expect(download).toMatchObject({ status: "complete" });
    expect(reader.requested).toEqual([]);
    expect(saver.savedFiles).toEqual([]);
  });

  it("fails the download and saves nothing when the session read fails", async () => {
    const reader = createFileReader(async () => {
      throw new Error("Connection lost");
    });
    const saver = createFileSaver();

    const download = await startDownload({
      profile: profileWith([relayConnection]),
      activeConnectionId: relayConnection.id,
      reader,
      saver,
    });

    expect(download).toMatchObject({ status: "error", message: "Connection lost" });
    expect(saver.savedFiles).toEqual([]);
  });

  it("streams files larger than 64 MB over a relay session with live progress and no size cap", async () => {
    const largeSize = 150 * 1024 * 1024;
    const token = createTokenRequest(largeSize);
    const reader = createFileReader(async () => ({
      bytes: FILE_BYTES,
      size: FILE_BYTES.byteLength,
    }));
    const chunkA = new TextEncoder().encode("video-part-1-");
    const chunkB = new TextEncoder().encode("video-part-2");
    const progressEvents: Array<{ bytesWritten: number; totalBytes: number }> = [];
    const unsubscribe = useDownloadStore.subscribe((state) => {
      const id = state.activeDownloadId;
      const progress = id ? state.downloads.get(id)?.progress : undefined;
      if (progress) {
        progressEvents.push({
          bytesWritten: progress.bytesWritten,
          totalBytes: progress.totalBytes,
        });
      }
    });

    try {
      await useDownloadStore.getState().startDownload({
        serverId: "srv_remote",
        scopeId: "workspace-1",
        fileName: "yeti-nye.mp4",
        path: "exports/yeti-nye.mp4",
        daemonProfile: profileWith([relayConnection]),
        activeConnectionId: relayConnection.id,
        requestFileDownloadToken: token.request,
        readFile: reader.read,
        streamFile: async (_path: string, options: SessionStreamFileOptions) => {
          options.onChunk(chunkA, chunkA.byteLength, largeSize);
          options.onChunk(chunkB, largeSize, largeSize);
          return { size: largeSize };
        },
      });
    } finally {
      unsubscribe();
    }

    const id = useDownloadStore.getState().activeDownloadId!;
    const download = useDownloadStore.getState().downloads.get(id);
    expect(download).toMatchObject({ status: "complete", totalBytes: largeSize });
    expect(reader.requested).toEqual([]);
    expect(progressEvents.length).toBeGreaterThan(0);
    expect(progressEvents.at(-1)).toEqual({ bytesWritten: largeSize, totalBytes: largeSize });
    expect(browserDownloadMock.triggerBrowserDownload).toHaveBeenCalledWith(
      expect.stringMatching(/^blob:/),
      FILE_NAME,
    );
  });

  it("cancels an in-flight streamed session download via AbortSignal", async () => {
    let capturedSignal: AbortSignal | undefined;
    const pending = useDownloadStore.getState().startDownload({
      serverId: "srv_remote",
      scopeId: "workspace-1",
      fileName: "yeti-nye.mp4",
      path: "exports/yeti-nye.mp4",
      daemonProfile: profileWith([relayConnection]),
      activeConnectionId: relayConnection.id,
      requestFileDownloadToken: createTokenRequest(120 * 1024 * 1024).request,
      readFile: async () => ({ bytes: FILE_BYTES, size: FILE_BYTES.byteLength }),
      streamFile: async (_path: string, options: SessionStreamFileOptions) => {
        capturedSignal = options.signal;
        await waitForSignalAbort(options.signal);
        return { size: 0 };
      },
    });

    await vi.waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    const id = useDownloadStore.getState().activeDownloadId!;
    useDownloadStore.getState().cancelDownload(id);
    await pending;

    expect(capturedSignal?.aborted).toBe(true);
    expect(useDownloadStore.getState().downloads.get(id)).toMatchObject({ status: "cancelled" });
    expect(browserDownloadMock.triggerBrowserDownload).not.toHaveBeenCalled();
  });

  it("fails instead of saving an empty file when the daemon returns no content", async () => {
    const reader = createFileReader(async () => ({ bytes: new Uint8Array(), size: 6 }));
    const saver = createFileSaver();

    const download = await startDownload({
      profile: profileWith([relayConnection]),
      activeConnectionId: relayConnection.id,
      reader,
      saver,
    });

    expect(download).toMatchObject({
      status: "error",
      message: "File transfer incomplete: expected 6 bytes, received 0.",
    });
    expect(saver.savedFiles).toEqual([]);
  });

  it("cancels an in-flight HTTP download via AbortSignal without marking it failed", async () => {
    let capturedSignal: AbortSignal | undefined;
    browserDownloadMock.triggerBrowserDownload.mockImplementationOnce(
      (_url, _fileName, _auth, options?: { signal?: AbortSignal }) => {
        capturedSignal = options?.signal;
        return waitForSignalAbort(options?.signal);
      },
    );

    const pending = startDownload({
      profile: profileWith([localTcpConnection]),
      activeConnectionId: localTcpConnection.id,
    });

    await vi.waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    const id = useDownloadStore.getState().activeDownloadId;
    expect(id).toBeTruthy();

    useDownloadStore.getState().cancelDownload(id!);
    await pending;

    expect(capturedSignal?.aborted).toBe(true);
    const download = useDownloadStore.getState().downloads.get(id!);
    expect(download).toMatchObject({ status: "cancelled" });
    expect(download?.finishedAt).toEqual(expect.any(Number));
  });

  it("cancels a session download in flight without saving once bytes arrive", async () => {
    let resolveRead!: (value: { bytes: Uint8Array; size: number }) => void;
    const reader = createFileReader(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );
    const saver = createFileSaver();

    const pending = startDownload({
      profile: profileWith([relayConnection]),
      activeConnectionId: relayConnection.id,
      reader,
      saver,
    });

    await vi.waitFor(() => {
      expect(reader.requested).toEqual([FILE_PATH]);
    });

    const id = useDownloadStore.getState().activeDownloadId!;
    useDownloadStore.getState().cancelDownload(id);
    resolveRead({ bytes: FILE_BYTES, size: FILE_BYTES.byteLength });
    await pending;

    expect(useDownloadStore.getState().downloads.get(id)).toMatchObject({ status: "cancelled" });
    expect(saver.savedFiles).toEqual([]);
  });

  it("logs structured diagnostics without secrets when direct HTTP download fails with TypeError and falls back", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      browserDownloadMock.triggerBrowserDownload
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        .mockResolvedValueOnce(undefined);

      const streamed = new Uint8Array([1, 2, 3, 4]);
      const streamFile = vi.fn(
        async (
          _path: string,
          options: {
            onChunk: (chunk: Uint8Array, receivedBytes: number, totalBytes: number) => void;
          },
        ) => {
          options.onChunk(streamed, streamed.byteLength, streamed.byteLength);
          return { size: streamed.byteLength };
        },
      );

      await useDownloadStore.getState().startDownload({
        serverId: "srv_host",
        scopeId: "workspace-1",
        fileName: "yeti-nye.mp4",
        path: FILE_PATH,
        daemonProfile: profileWith([localTcpConnection]),
        activeConnectionId: localTcpConnection.id,
        requestFileDownloadToken: async () => ({
          token: "secret-download-token-123",
          fileName: "yeti-nye.mp4",
          mimeType: "video/mp4",
          size: streamed.byteLength,
          error: null,
        }),
        readFile: async () => ({ bytes: streamed, size: streamed.byteLength }),
        streamFile,
      });

      const id = useDownloadStore.getState().activeDownloadId!;
      expect(useDownloadStore.getState().downloads.get(id)?.status).toBe("complete");
      expect(streamFile).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        "[DownloadStore] Direct HTTP download failed; falling back to session stream:",
        expect.objectContaining({
          reason: "direct-http-fetch-typeerror",
          serverId: "srv_host",
          fileName: "yeti-nye.mp4",
          activeConnectionId: localTcpConnection.id,
          targetOrigin: "http://localhost:6767",
          errorName: "TypeError",
          errorMessage: "Failed to fetch",
        }),
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain("secret-download-token-123");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("logs structured diagnostics when activeConnectionId does not match a known connection and falls back", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const saver = createFileSaver();
      const reader = createFileReader(async () => ({
        bytes: FILE_BYTES,
        size: FILE_BYTES.byteLength,
      }));

      await startDownload({
        profile: profileWith([localTcpConnection]),
        activeConnectionId: "direct:stale-id",
        reader,
        saver,
      });

      expect(saver.savedFiles).toHaveLength(1);
      expect(warnSpy).toHaveBeenCalledWith(
        "[DownloadStore] Direct HTTP target unavailable; falling back to session stream:",
        expect.objectContaining({
          reason: "unknown-active-connection-id",
          serverId: "srv_remote",
          activeConnectionId: "direct:stale-id",
          knownConnections: [`${localTcpConnection.id}:directTcp`],
        }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("tracks simultaneous downloads independently and forwards browser progress", async () => {
    let finishFirst!: () => void;
    let finishSecond!: () => void;

    browserDownloadMock.triggerBrowserDownload
      .mockImplementationOnce(
        (_url, _fileName, _auth, options?: { onProgress?: (progress: unknown) => void }) =>
          new Promise<void>((resolve) => {
            options?.onProgress?.({
              percent: 0.5,
              bytesWritten: 500,
              totalBytes: 1000,
              speed: 250,
              eta: 2,
            });
            finishFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishSecond = resolve;
          }),
      );

    const firstPromise = startDownload({
      profile: profileWith([localTcpConnection]),
      activeConnectionId: localTcpConnection.id,
    });
    await vi.waitFor(() => {
      expect(finishFirst).toBeDefined();
    });
    const firstId = useDownloadStore.getState().activeDownloadId!;

    const secondPromise = startDownload({
      profile: profileWith([localTcpConnection]),
      activeConnectionId: localTcpConnection.id,
    });
    await vi.waitFor(() => {
      expect(finishSecond).toBeDefined();
    });
    const secondId = useDownloadStore.getState().activeDownloadId!;

    expect(firstId).not.toBe(secondId);
    expect(useDownloadStore.getState().downloads.size).toBe(2);
    expect(useDownloadStore.getState().downloads.get(firstId)?.progress).toMatchObject({
      percent: 0.5,
      bytesWritten: 500,
      totalBytes: 1000,
    });

    useDownloadStore.getState().cancelDownload(secondId);
    expect(useDownloadStore.getState().downloads.get(firstId)?.status).toBe("downloading");
    expect(useDownloadStore.getState().downloads.get(secondId)?.status).toBe("cancelled");

    finishFirst();
    finishSecond();
    await Promise.all([firstPromise, secondPromise]);

    expect(useDownloadStore.getState().downloads.get(firstId)?.status).toBe("complete");
    expect(useDownloadStore.getState().downloads.get(secondId)?.status).toBe("cancelled");
  });

  it("downloads authorized opened-file bytes without network fetches and refuses ungranted siblings or changed targets", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "vorteo-bytes-download-"));
    try {
      const outsideDir = join(fixtureRoot, "outside");
      mkdirSync(outsideDir, { recursive: true });
      const openedPath = join(outsideDir, "blueprint.md");
      const siblingPath = join(outsideDir, "sibling.md");
      const openedBytes = new TextEncoder().encode("# Authorized blueprint\n");
      writeFileSync(openedPath, openedBytes);
      writeFileSync(siblingPath, "# Secret sibling\n");

      const session: FileSession = {
        async observe(target) {
          const bytes = readFileSync(target.path);
          return {
            initial: {
              status: "ready",
              size: bytes.byteLength,
              modifiedAt: "2026-12-12T00:00:00.000Z",
              revision: "1",
              kind: "text",
              mimeType: "text/markdown",
            },
            unsubscribe() {},
          };
        },
        async read(target) {
          const bytes = new Uint8Array(readFileSync(target.path));
          return {
            bytes,
            size: bytes.byteLength,
            modifiedAt: "2026-12-12T00:00:00.000Z",
            revision: "1",
          };
        },
        async write() {
          throw new Error("Unexpected write");
        },
        async createUrl() {
          return { url: "blob:test/1", release() {} };
        },
      };

      const openedHandle = new FileHandle(session, { cwd: "/", path: openedPath }, openedPath);
      const siblingHandle = new FileHandle(session, { cwd: "/", path: siblingPath }, siblingPath);
      openedHandle.setObserving(true);
      siblingHandle.setObserving(true);
      await openedHandle.file.readText();

      // Web save path (saveFile returns null): opened file downloads exact bytes.
      const webSaver = createFileSaver();
      await useDownloadStore.getState().startBytesDownload({
        serverId: "srv_host",
        scopeId: "workspace-1",
        fileName: openedHandle.file.name,
        mimeType: openedHandle.file.mimeType,
        readBytes: () => getOpenedFileDownload(openedHandle.file, openedPath)?.bytes ?? null,
        saveFile: webSaver.save,
      });
      const webId = useDownloadStore.getState().activeDownloadId!;
      expect(useDownloadStore.getState().downloads.get(webId)).toMatchObject({
        fileName: "blueprint.md",
        status: "complete",
        totalBytes: openedBytes.byteLength,
      });
      expect(webSaver.savedFiles).toEqual([
        { bytes: openedBytes, fileName: "blueprint.md", mimeType: "text/markdown" },
      ]);

      // Native save path (saveFile returns file URI): opened file also succeeds.
      const nativeSaved: DownloadedBytes[] = [];
      await useDownloadStore.getState().startBytesDownload({
        serverId: "srv_host",
        scopeId: "workspace-1",
        fileName: openedHandle.file.name,
        mimeType: openedHandle.file.mimeType,
        readBytes: () => getOpenedFileDownload(openedHandle.file, openedPath)?.bytes ?? null,
        saveFile: async (file) => {
          nativeSaved.push(file);
          return "file:///cache/blueprint.md";
        },
      });
      const nativeId = useDownloadStore.getState().activeDownloadId!;
      expect(useDownloadStore.getState().downloads.get(nativeId)).toMatchObject({
        fileName: "blueprint.md",
        status: "complete",
        totalBytes: openedBytes.byteLength,
      });
      expect(nativeSaved).toEqual([
        { bytes: openedBytes, fileName: "blueprint.md", mimeType: "text/markdown" },
      ]);

      // Changed target path and ungranted sibling are refused and save nothing.
      const refusedSaver = createFileSaver();
      await useDownloadStore.getState().startBytesDownload({
        serverId: "srv_host",
        scopeId: "workspace-1",
        fileName: "sibling.md",
        mimeType: "text/markdown",
        readBytes: () => getOpenedFileDownload(openedHandle.file, siblingPath)?.bytes ?? null,
        saveFile: refusedSaver.save,
      });
      const changedId = useDownloadStore.getState().activeDownloadId!;
      expect(useDownloadStore.getState().downloads.get(changedId)?.status).toBe("error");

      await useDownloadStore.getState().startBytesDownload({
        serverId: "srv_host",
        scopeId: "workspace-1",
        fileName: "sibling.md",
        mimeType: "text/markdown",
        readBytes: () => getOpenedFileDownload(siblingHandle.file, siblingPath)?.bytes ?? null,
        saveFile: refusedSaver.save,
      });
      const siblingId = useDownloadStore.getState().activeDownloadId!;
      expect(useDownloadStore.getState().downloads.get(siblingId)?.status).toBe("error");
      expect(refusedSaver.savedFiles).toEqual([]);

      openedHandle.dispose();
      siblingHandle.dispose();
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});
