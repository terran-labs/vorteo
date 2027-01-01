import {
  isAbortError,
  triggerBrowserDownload,
  type BrowserDownloadProgress,
} from "./browser-download";
import { create } from "zustand";
import { File as FSFile, Paths } from "expo-file-system";
import * as LegacyFileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import type { HostProfile } from "@/types/host-connection";
import { buildDaemonWebSocketUrl } from "@/utils/daemon-endpoints";
import { isWeb } from "@/constants/platform";
import { i18n } from "@/i18n/i18next";

export type DownloadProgress = BrowserDownloadProgress;

export type DownloadStatus = "downloading" | "complete" | "error" | "cancelled";

export type DownloadPhase = "starting" | "downloading" | "saving";

export interface SessionStreamFileOptions {
  signal?: AbortSignal;
  onChunk: (chunk: Uint8Array, receivedBytes: number, totalBytes: number) => void;
}

const SESSION_PROGRESS_THROTTLE_MS = 100;

export interface DownloadedBytes {
  bytes: Uint8Array;
  fileName: string;
  mimeType: string | null;
}

export interface Download {
  id: string;
  serverId: string;
  scopeId: string;
  fileName: string;
  status: DownloadStatus;
  phase?: DownloadPhase;
  message?: string;
  progress?: DownloadProgress;
  totalBytes?: number;
  startedAt: number;
  finishedAt?: number;
}

interface DownloadControl {
  cancelled: boolean;
  abortController: AbortController;
  onCancel: (() => void) | null;
}

const activeControls = new Map<string, DownloadControl>();

interface DownloadState {
  downloads: Map<string, Download>;
  activeDownloadId: string | null;

  startDownload: (params: {
    serverId: string;
    scopeId: string;
    fileName: string;
    path: string;
    daemonProfile: HostProfile | undefined;
    /** Connection the host runtime is using right now; `null` while disconnected. */
    activeConnectionId: string | null;
    requestFileDownloadToken: (path: string) => Promise<{
      token: string | null;
      fileName: string | null;
      mimeType: string | null;
      size: number | null;
      error: string | null;
    }>;
    /** Reads the whole file over the session socket when streaming is unavailable. */
    readFile: (path: string, maxBytes?: number) => Promise<{ bytes: Uint8Array; size: number }>;
    /** Streams chunks directly over the session binary channel without buffering in DaemonClient. */
    streamFile?: (path: string, options: SessionStreamFileOptions) => Promise<{ size: number }>;
    saveFile?: typeof saveDownloadedBytes;
  }) => Promise<void>;

  /**
   * Saves bytes already authorized and loaded for an open panel without issuing a fresh
   * path-based token or file-read request to the daemon.
   */
  startBytesDownload: (params: {
    serverId: string;
    scopeId: string;
    fileName: string;
    mimeType: string | null;
    readBytes: () => Uint8Array | null | Promise<Uint8Array | null>;
    saveFile?: typeof saveDownloadedBytes;
  }) => Promise<void>;

  updateProgress: (id: string, progress: DownloadProgress) => void;
  completeDownload: (id: string) => void;
  failDownload: (id: string, message: string) => void;
  cancelDownload: (id: string) => void;
  cancelAllDownloads: () => void;
  dismissDownload: (id: string) => void;
  dismissAllCompleted: () => void;
}

function generateDownloadId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function abortDownloadControl(id: string): void {
  const control = activeControls.get(id);
  if (!control) return;
  control.cancelled = true;
  activeControls.delete(id);
  control.abortController.abort();
  try {
    control.onCancel?.();
  } catch {
    // Ignore native cancel errors if the transfer already finished.
  }
}

function normalizeTotalBytes(size: number | null): number | undefined {
  return typeof size === "number" && Number.isFinite(size) && size >= 0 ? size : undefined;
}

function createSessionProgressReporter(
  id: string,
  totalBytesHint: number | undefined,
  control: DownloadControl,
  updateProgress: (id: string, progress: DownloadProgress) => void,
) {
  const startedAt = Date.now();
  let lastReportedAt = 0;

  return (bytesWritten: number, totalBytes: number, force = false) => {
    if (control.cancelled) return;
    const now = Date.now();
    if (!force && lastReportedAt > 0 && now - lastReportedAt < SESSION_PROGRESS_THROTTLE_MS) {
      return;
    }
    lastReportedAt = now;
    const elapsedSeconds = Math.max((now - startedAt) / 1000, 0.001);
    const speed = bytesWritten / elapsedSeconds;
    const candidateTotal = totalBytes > 0 ? totalBytes : (totalBytesHint ?? 0);
    const resolvedTotal = candidateTotal > 0 ? Math.max(candidateTotal, bytesWritten) : 0;
    const percent = resolvedTotal > 0 ? Math.min(1, bytesWritten / resolvedTotal) : 0;
    const remaining = resolvedTotal > 0 ? Math.max(0, resolvedTotal - bytesWritten) : 0;
    const eta = resolvedTotal > 0 && speed > 0 ? remaining / speed : 0;

    updateProgress(id, {
      percent,
      bytesWritten,
      totalBytes: resolvedTotal,
      speed,
      eta,
    });
  };
}

async function saveStreamedChunksOnWeb(
  chunks: BlobPart[],
  fileName: string,
  mimeType: string | null,
): Promise<void> {
  const blob = new Blob(chunks, { type: mimeType ?? "application/octet-stream" });
  // Release JS chunk references as soon as the browser owns the Blob.
  chunks.length = 0;
  const url = URL.createObjectURL(blob);
  try {
    await triggerBrowserDownload(url, fileName);
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

async function runNativeStreamedSessionDownload(params: {
  path: string;
  resolvedFileName: string;
  mimeType: string | null;
  control: DownloadControl;
  streamFile: NonNullable<Parameters<DownloadState["startDownload"]>[0]["streamFile"]>;
  reportProgress: (bytesWritten: number, totalBytes: number, force?: boolean) => void;
}): Promise<string | null> {
  const { path, resolvedFileName, control, streamFile, reportProgress } = params;
  const targetFile = resolveDownloadTargetFile(resolvedFileName);
  targetFile.create();
  const handle = targetFile.open();
  let completed = false;
  try {
    let lastWritten = 0;
    let lastTotal = 0;
    await streamFile(path, {
      signal: control.abortController.signal,
      onChunk: (chunk, receivedBytes, totalBytes) => {
        if (control.cancelled) return;
        handle.writeBytes(chunk);
        const isFirst = lastWritten === 0 && receivedBytes > 0;
        lastWritten = receivedBytes;
        lastTotal = totalBytes;
        reportProgress(receivedBytes, totalBytes, isFirst);
      },
    });
    if (control.cancelled) return null;
    if (lastWritten > 0) reportProgress(lastWritten, lastTotal, true);
    completed = true;
    return targetFile.uri;
  } finally {
    try {
      handle.close();
    } catch {
      // Ignore close errors after abort or write failure.
    }
    if (!completed) {
      try {
        if (targetFile.exists) targetFile.delete();
      } catch {
        // Ignore cleanup errors for partial downloads.
      }
    }
  }
}

async function runWebStreamedSessionDownload(params: {
  path: string;
  resolvedFileName: string;
  mimeType: string | null;
  control: DownloadControl;
  streamFile: NonNullable<Parameters<DownloadState["startDownload"]>[0]["streamFile"]>;
  reportProgress: (bytesWritten: number, totalBytes: number, force?: boolean) => void;
  patchDownload: (patch: Partial<Pick<Download, "fileName" | "phase" | "totalBytes">>) => void;
}): Promise<boolean> {
  const { path, resolvedFileName, mimeType, control, streamFile, reportProgress, patchDownload } =
    params;
  const chunks: BlobPart[] = [];
  let lastWritten = 0;
  let lastTotal = 0;
  try {
    await streamFile(path, {
      signal: control.abortController.signal,
      onChunk: (chunk, receivedBytes, totalBytes) => {
        if (control.cancelled) return;
        chunks.push(chunk as unknown as BlobPart);
        const isFirst = lastWritten === 0 && receivedBytes > 0;
        lastWritten = receivedBytes;
        lastTotal = totalBytes;
        reportProgress(receivedBytes, totalBytes, isFirst);
      },
    });
    if (control.cancelled) return false;
    if (lastWritten > 0) reportProgress(lastWritten, lastTotal, true);
    patchDownload({ phase: "saving" });
    await saveStreamedChunksOnWeb(chunks, resolvedFileName, mimeType);
    return !control.cancelled;
  } finally {
    chunks.length = 0;
  }
}

async function runNativeHttpDownload(params: {
  id: string;
  downloadUrl: string;
  resolvedFileName: string;
  mimeType: string | null;
  authHeader: string | null;
  control: DownloadControl;
  updateProgress: (id: string, progress: DownloadProgress) => void;
  completeDownload: (id: string) => void;
  markCancelled: () => void;
}): Promise<void> {
  const {
    id,
    downloadUrl,
    resolvedFileName,
    mimeType,
    authHeader,
    control,
    updateProgress,
    completeDownload,
    markCancelled,
  } = params;
  const downloadStartTime = Date.now();
  const targetFile = resolveDownloadTargetFile(resolvedFileName);
  const downloadResumable = LegacyFileSystem.createDownloadResumable(
    downloadUrl,
    targetFile.uri,
    authHeader ? { headers: { Authorization: authHeader } } : undefined,
    (data) => {
      if (control.cancelled) return;
      const { totalBytesWritten, totalBytesExpectedToWrite } = data;
      if (totalBytesExpectedToWrite <= 0) return;

      const percent = totalBytesWritten / totalBytesExpectedToWrite;
      const elapsed = (Date.now() - downloadStartTime) / 1000;
      const speed = elapsed > 0 ? totalBytesWritten / elapsed : 0;
      const remaining = totalBytesExpectedToWrite - totalBytesWritten;
      const eta = speed > 0 ? remaining / speed : 0;

      updateProgress(id, {
        percent,
        bytesWritten: totalBytesWritten,
        totalBytes: totalBytesExpectedToWrite,
        speed,
        eta,
      });
    },
  );

  control.onCancel = () => {
    void downloadResumable.cancelAsync().catch(() => {});
  };

  if (control.cancelled) {
    void downloadResumable.cancelAsync().catch(() => {});
    markCancelled();
    return;
  }

  const result = await downloadResumable.downloadAsync();
  if (control.cancelled || !result) {
    markCancelled();
    return;
  }

  completeDownload(id);
  await shareSavedFile(result.uri, mimeType, resolvedFileName);
}

export const useDownloadStore = create<DownloadState>()((set, get) => ({
  downloads: new Map(),
  activeDownloadId: null,

  startDownload: async ({
    serverId,
    scopeId,
    fileName,
    path,
    daemonProfile,
    activeConnectionId,
    requestFileDownloadToken,
    readFile,
    streamFile,
    saveFile = saveDownloadedBytes,
  }) => {
    const id = generateDownloadId();
    const control: DownloadControl = {
      cancelled: false,
      abortController: new AbortController(),
      onCancel: null,
    };
    activeControls.set(id, control);

    const download: Download = {
      id,
      serverId,
      scopeId,
      fileName,
      status: "downloading",
      phase: "starting",
      startedAt: Date.now(),
    };

    set((state) => ({
      downloads: new Map(state.downloads).set(id, download),
      activeDownloadId: id,
    }));

    const markCancelled = () => {
      set((state) => {
        const current = state.downloads.get(id);
        if (!current || current.status !== "downloading") {
          return state;
        }
        const updated = new Map(state.downloads);
        updated.set(id, {
          ...current,
          status: "cancelled",
          finishedAt: Date.now(),
        });
        return { downloads: updated };
      });
    };

    const patchDownload = (patch: Partial<Pick<Download, "fileName" | "phase" | "totalBytes">>) => {
      set((state) => {
        const current = state.downloads.get(id);
        if (!current || current.status !== "downloading") {
          return state;
        }
        const updated = new Map(state.downloads);
        updated.set(id, { ...current, ...patch });
        return { downloads: updated };
      });
    };

    try {
      const tokenResponse = await requestFileDownloadToken(path);
      if (control.cancelled) {
        markCancelled();
        return;
      }
      if (tokenResponse.error || !tokenResponse.token) {
        throw new Error(tokenResponse.error ?? i18n.t("downloads.requestTokenFailed"));
      }

      const resolvedFileName = tokenResponse.fileName ?? fileName;
      const totalBytes = normalizeTotalBytes(tokenResponse.size);
      patchDownload({
        fileName: resolvedFileName,
        totalBytes,
        phase: "downloading",
      });

      const downloadTarget = resolveDaemonDownloadTarget(daemonProfile, activeConnectionId);
      async function saveOverSession() {
        // Relay, routed, SSH, socket and pipe hosts have no direct HTTP endpoint: stream the file
        // over the session socket without an arbitrary 64 MB cap (#543).
        if (streamFile && saveFile === saveDownloadedBytes) {
          const reportProgress = createSessionProgressReporter(
            id,
            totalBytes,
            control,
            get().updateProgress,
          );
          if (isWeb) {
            const finished = await runWebStreamedSessionDownload({
              path,
              resolvedFileName,
              mimeType: tokenResponse.mimeType,
              control,
              streamFile,
              reportProgress,
              patchDownload,
            });
            if (!finished) {
              markCancelled();
              return;
            }
            get().completeDownload(id);
            return;
          }
          const savedUri = await runNativeStreamedSessionDownload({
            path,
            resolvedFileName,
            mimeType: tokenResponse.mimeType,
            control,
            streamFile,
            reportProgress,
          });
          if (!savedUri || control.cancelled) {
            markCancelled();
            return;
          }
          get().completeDownload(id);
          await shareSavedFile(savedUri, tokenResponse.mimeType, resolvedFileName);
          return;
        }
        const { bytes, size } = await readFile(path);
        if (control.cancelled) {
          markCancelled();
          return;
        }
        // A daemon without a binary channel answers `encoding: "none"` for a binary file: no
        // content, real size. Never save that as a complete download.
        if (bytes.byteLength !== size) {
          throw new Error(
            `File transfer incomplete: expected ${size} bytes, received ${bytes.byteLength}.`,
          );
        }
        patchDownload({ phase: "saving" });
        const savedUri = await saveFile({
          bytes,
          fileName: resolvedFileName,
          mimeType: tokenResponse.mimeType,
        });
        if (control.cancelled) {
          markCancelled();
          return;
        }
        get().completeDownload(id);
        if (savedUri !== null) {
          await shareSavedFile(savedUri, tokenResponse.mimeType, resolvedFileName);
        }
      }
      if (!downloadTarget) {
        logMissingDirectHttpTarget({
          serverId,
          fileName: resolvedFileName,
          totalBytes,
          daemonProfile,
          activeConnectionId,
        });
        await saveOverSession();
        return;
      }
      if (!downloadTarget.baseUrl) {
        throw new Error(i18n.t("downloads.hostUnavailable"));
      }

      const downloadUrl = buildDownloadUrl(downloadTarget.baseUrl, tokenResponse.token);

      if (isWeb) {
        try {
          await triggerBrowserDownload(downloadUrl, resolvedFileName, downloadTarget.authHeader, {
            signal: control.abortController.signal,
            totalBytesHint: totalBytes,
            onProgress: (progress) => {
              if (!control.cancelled) {
                get().updateProgress(id, progress);
              }
            },
          });
        } catch (error) {
          if (control.cancelled || isAbortError(error)) {
            markCancelled();
            return;
          }
          // A direct host may permit its paired socket but disallow cross-origin fetch.
          if (!(error instanceof TypeError)) throw error;
          logDirectHttpFetchFallback({
            serverId,
            fileName: resolvedFileName,
            totalBytes,
            activeConnectionId,
            targetOrigin: downloadTarget.baseUrl,
            hasAuthHeader: Boolean(downloadTarget.authHeader),
            error,
          });
          await saveOverSession();
          return;
        }
        if (control.cancelled) {
          markCancelled();
          return;
        }
        get().completeDownload(id);
        return;
      }

      await runNativeHttpDownload({
        id,
        downloadUrl,
        resolvedFileName,
        mimeType: tokenResponse.mimeType,
        authHeader: downloadTarget.authHeader,
        control,
        updateProgress: get().updateProgress,
        completeDownload: get().completeDownload,
        markCancelled,
      });
    } catch (error) {
      if (control.cancelled || isAbortError(error)) {
        markCancelled();
        return;
      }
      const message = error instanceof Error ? error.message : i18n.t("downloads.failed");
      if (isWeb) {
        console.warn("[DownloadStore] Download failed:", message);
        get().failDownload(id, message);
        return;
      }
      get().failDownload(id, message);
    } finally {
      activeControls.delete(id);
    }
  },

  startBytesDownload: async ({
    serverId,
    scopeId,
    fileName,
    mimeType,
    readBytes,
    saveFile = saveDownloadedBytes,
  }) => {
    const id = generateDownloadId();
    const control: DownloadControl = {
      cancelled: false,
      abortController: new AbortController(),
      onCancel: null,
    };
    activeControls.set(id, control);

    const download: Download = {
      id,
      serverId,
      scopeId,
      fileName,
      status: "downloading",
      phase: "saving",
      startedAt: Date.now(),
    };

    set((state) => ({
      downloads: new Map(state.downloads).set(id, download),
      activeDownloadId: id,
    }));

    const markCancelled = () => {
      set((state) => {
        const current = state.downloads.get(id);
        if (!current || current.status !== "downloading") {
          return state;
        }
        const updated = new Map(state.downloads);
        updated.set(id, {
          ...current,
          status: "cancelled",
          finishedAt: Date.now(),
        });
        return { downloads: updated };
      });
    };

    try {
      const bytes = await readBytes();
      if (control.cancelled) {
        markCancelled();
        return;
      }
      if (!bytes) {
        throw new Error(i18n.t("downloads.failed"));
      }
      set((state) => {
        const current = state.downloads.get(id);
        if (!current || current.status !== "downloading") {
          return state;
        }
        const updated = new Map(state.downloads);
        updated.set(id, { ...current, totalBytes: bytes.byteLength });
        return { downloads: updated };
      });
      const savedUri = await saveFile({
        bytes,
        fileName,
        mimeType,
      });
      if (control.cancelled) {
        markCancelled();
        return;
      }
      get().completeDownload(id);
      if (savedUri !== null) {
        await shareSavedFile(savedUri, mimeType, fileName);
      }
    } catch (error) {
      if (control.cancelled || isAbortError(error)) {
        markCancelled();
        return;
      }
      const message = error instanceof Error ? error.message : i18n.t("downloads.failed");
      if (isWeb) {
        console.warn("[DownloadStore] Download failed:", message);
        get().failDownload(id, message);
        return;
      }
      get().failDownload(id, message);
    } finally {
      activeControls.delete(id);
    }
  },

  updateProgress: (id, progress) => {
    set((state) => {
      const download = state.downloads.get(id);
      if (!download || download.status !== "downloading") {
        return state;
      }
      const updated = new Map(state.downloads);
      updated.set(id, {
        ...download,
        phase: "downloading",
        totalBytes: progress.totalBytes > 0 ? progress.totalBytes : download.totalBytes,
        progress,
      });
      return { downloads: updated };
    });
  },

  completeDownload: (id) => {
    set((state) => {
      const download = state.downloads.get(id);
      if (!download || download.status !== "downloading") {
        return state;
      }
      const updated = new Map(state.downloads);
      const finalProgress =
        download.progress && download.progress.totalBytes > 0
          ? {
              ...download.progress,
              percent: 1,
              bytesWritten: download.progress.totalBytes,
              eta: 0,
            }
          : download.progress;
      updated.set(id, {
        ...download,
        status: "complete",
        progress: finalProgress,
        finishedAt: Date.now(),
      });
      return { downloads: updated };
    });
  },

  failDownload: (id, message) => {
    set((state) => {
      const download = state.downloads.get(id);
      if (!download || download.status !== "downloading") {
        return state;
      }
      const updated = new Map(state.downloads);
      updated.set(id, {
        ...download,
        status: "error",
        message,
        finishedAt: Date.now(),
      });
      return { downloads: updated };
    });
  },

  cancelDownload: (id) => {
    abortDownloadControl(id);
    set((state) => {
      const download = state.downloads.get(id);
      if (!download || download.status !== "downloading") {
        return state;
      }
      const updated = new Map(state.downloads);
      updated.set(id, {
        ...download,
        status: "cancelled",
        finishedAt: Date.now(),
      });
      return { downloads: updated };
    });
  },

  cancelAllDownloads: () => {
    const current = get().downloads;
    const activeIds: string[] = [];
    for (const [id, download] of current) {
      if (download.status === "downloading") {
        activeIds.push(id);
        abortDownloadControl(id);
      }
    }
    if (activeIds.length === 0) return;
    const finishedAt = Date.now();
    set((state) => {
      const updated = new Map(state.downloads);
      for (const id of activeIds) {
        const download = updated.get(id);
        if (download && download.status === "downloading") {
          updated.set(id, { ...download, status: "cancelled", finishedAt });
        }
      }
      return { downloads: updated };
    });
  },

  dismissDownload: (id) => {
    abortDownloadControl(id);
    set((state) => {
      const updated = new Map(state.downloads);
      updated.delete(id);
      const newActiveId =
        state.activeDownloadId === id ? findMostRecentDownloadId(updated) : state.activeDownloadId;
      return { downloads: updated, activeDownloadId: newActiveId };
    });
  },

  dismissAllCompleted: () => {
    set((state) => {
      const updated = new Map(state.downloads);
      for (const [id, download] of updated) {
        if (download.status !== "downloading") {
          updated.delete(id);
        }
      }
      let newActiveId: string | null;
      if (!state.activeDownloadId) newActiveId = null;
      else if (updated.has(state.activeDownloadId)) newActiveId = state.activeDownloadId;
      else newActiveId = findMostRecentDownloadId(updated);
      return { downloads: updated, activeDownloadId: newActiveId };
    });
  },
}));

function findMostRecentDownloadId(downloads: Map<string, Download>): string | null {
  let mostRecent: Download | null = null;
  for (const download of downloads.values()) {
    if (!mostRecent || download.startedAt > mostRecent.startedAt) {
      mostRecent = download;
    }
  }
  return mostRecent?.id ?? null;
}

interface DownloadTarget {
  baseUrl: string | null;
  authHeader: string | null;
}

function resolveMissingDirectTargetReason(
  daemonProfile: HostProfile | undefined,
  activeConnectionId: string | null,
): "missing-daemon-profile" | "missing-active-connection-id" | "unknown-active-connection-id" {
  if (!daemonProfile) return "missing-daemon-profile";
  if (activeConnectionId === null) return "missing-active-connection-id";
  return "unknown-active-connection-id";
}

function logDirectHttpFetchFallback(params: {
  serverId: string;
  fileName: string;
  totalBytes: number | undefined;
  activeConnectionId: string | null;
  targetOrigin: string;
  hasAuthHeader: boolean;
  error: TypeError;
}): void {
  console.warn("[DownloadStore] Direct HTTP download failed; falling back to session stream:", {
    reason: "direct-http-fetch-typeerror",
    serverId: params.serverId,
    fileName: params.fileName,
    totalBytes: params.totalBytes ?? null,
    activeConnectionId: params.activeConnectionId,
    targetOrigin: params.targetOrigin,
    pageOrigin: typeof location !== "undefined" ? location.origin : null,
    hasAuthHeader: params.hasAuthHeader,
    errorName: params.error.name,
    errorMessage: params.error.message,
  });
}

function logMissingDirectHttpTarget(params: {
  serverId: string;
  fileName: string;
  totalBytes: number | undefined;
  daemonProfile: HostProfile | undefined;
  activeConnectionId: string | null;
}): void {
  const { serverId, fileName, totalBytes, daemonProfile, activeConnectionId } = params;
  const matchedConnection = daemonProfile?.connections.find(
    (conn) => conn.id === activeConnectionId,
  );
  if (matchedConnection) {
    console.info("[DownloadStore] Using session download for non-direct connection:", {
      reason: "non-direct-connection",
      serverId,
      fileName,
      totalBytes: totalBytes ?? null,
      activeConnectionId,
      connectionType: matchedConnection.type,
    });
    return;
  }
  const reason = resolveMissingDirectTargetReason(daemonProfile, activeConnectionId);
  console.warn("[DownloadStore] Direct HTTP target unavailable; falling back to session stream:", {
    reason,
    serverId,
    fileName,
    totalBytes: totalBytes ?? null,
    activeConnectionId,
    knownConnections: daemonProfile?.connections.map((conn) => `${conn.id}:${conn.type}`) ?? null,
  });
}

/**
 * The HTTP download route is only reachable over a direct TCP connection. Returns `null` when
 * the connection in use is anything else (relay, SSH, socket, pipe, or none yet), so the caller
 * reads the file over the session socket instead.
 */
export function resolveDaemonDownloadTarget(
  daemon: HostProfile | undefined,
  activeConnectionId: string | null,
): DownloadTarget | null {
  const connection = daemon?.connections.find((conn) => conn.id === activeConnectionId);
  if (connection?.type !== "directTcp") {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(
      buildDaemonWebSocketUrl(connection.endpoint, { useTls: connection.useTls ?? false }),
    );
  } catch {
    return { baseUrl: null, authHeader: null };
  }

  if (parsed.protocol === "ws:") {
    parsed.protocol = "http:";
  } else if (parsed.protocol === "wss:") {
    parsed.protocol = "https:";
  }

  let authCredentials: { username: string; password: string } | null = null;
  if (parsed.username || parsed.password) {
    authCredentials = {
      username: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
    };
    parsed.username = "";
    parsed.password = "";
  }

  parsed.pathname = parsed.pathname.replace(/\/ws\/?$/, "/");

  const baseUrl = parsed.origin;
  const authHeader = authCredentials
    ? `Basic ${btoa(`${authCredentials.username}:${authCredentials.password}`)}`
    : null;

  return { baseUrl, authHeader };
}

function buildDownloadUrl(baseUrl: string, token: string): string {
  const url = new URL("/api/files/download", baseUrl);
  url.searchParams.set("token", token);
  return url.toString();
}

/**
 * Saves bytes read over the session. Web and Electron hand them to the browser's download
 * manager and return `null`; native writes the file and returns its URI for the share sheet.
 */
async function saveDownloadedBytes({
  bytes,
  fileName,
  mimeType,
}: DownloadedBytes): Promise<string | null> {
  if (isWeb) {
    const part: BlobPart =
      bytes.buffer instanceof ArrayBuffer &&
      bytes.byteOffset === 0 &&
      bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer
        : (bytes as unknown as BlobPart);
    const url = URL.createObjectURL(
      new Blob([part], { type: mimeType ?? "application/octet-stream" }),
    );
    await triggerBrowserDownload(url, fileName);
    // The browser may still be reading the blob while its save prompt is open.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return null;
  }
  // Resolve and write in one tick so two downloads of the same name cannot pick the same path.
  const targetFile = resolveDownloadTargetFile(fileName);
  targetFile.write(bytes);
  return targetFile.uri;
}

async function shareSavedFile(
  uri: string,
  mimeType: string | null,
  fileName: string,
): Promise<void> {
  if (await Sharing.isAvailableAsync()) {
    await Sharing.shareAsync(uri, {
      mimeType: mimeType ?? undefined,
      dialogTitle: fileName
        ? i18n.t("downloads.shareFileNamed", { fileName })
        : i18n.t("downloads.shareFile"),
    });
  }
}

function resolveDownloadTargetFile(fileName: string): FSFile {
  const directory = Paths.cache ?? Paths.document;
  if (!directory) {
    throw new Error("No download directory available.");
  }

  const safeName = sanitizeDownloadFileName(fileName);
  const split = splitFileName(safeName);
  let targetFile = new FSFile(directory, safeName);
  let suffix = 1;

  while (targetFile.exists) {
    targetFile = new FSFile(directory, `${split.base} (${suffix})${split.ext}`);
    suffix += 1;
  }

  return targetFile;
}

function sanitizeDownloadFileName(fileName: string): string {
  const trimmed = fileName.trim();
  if (!trimmed) {
    return "download";
  }
  return trimmed.replace(/[\\/:*?"<>|]+/g, "_");
}

function splitFileName(fileName: string): { base: string; ext: string } {
  const lastDot = fileName.lastIndexOf(".");
  if (lastDot <= 0) {
    return { base: fileName, ext: "" };
  }
  return {
    base: fileName.slice(0, lastDot),
    ext: fileName.slice(lastDot),
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "0 B";
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatSpeed(bytesPerSecond: number): string {
  if (bytesPerSecond < 1024) {
    return `${Math.round(bytesPerSecond)} B/s`;
  }
  if (bytesPerSecond < 1024 * 1024) {
    return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`;
  }
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
}

export function formatEta(seconds: number): string {
  if (seconds < 1) {
    return "< 1s";
  }
  if (seconds < 60) {
    return `${Math.round(seconds)}s`;
  }
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return `${mins}m ${secs}s`;
}
