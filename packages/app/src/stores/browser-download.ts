export interface BrowserDownloadProgress {
  percent: number;
  bytesWritten: number;
  totalBytes: number;
  speed: number;
  eta: number;
}

export interface BrowserDownloadOptions {
  signal?: AbortSignal;
  totalBytesHint?: number | null;
  onProgress?: (progress: BrowserDownloadProgress) => void;
}

const PROGRESS_THROTTLE_MS = 100;

function createAbortError(): Error {
  const error = new Error("Download was cancelled.");
  error.name = "AbortError";
  return error;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

function parseContentLength(response: Response, fallback?: number | null): number {
  const header = response.headers?.get("content-length");
  if (header) {
    const parsed = Number(header);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return typeof fallback === "number" && Number.isFinite(fallback) && fallback > 0 ? fallback : 0;
}

function createProgressReporter(
  totalBytes: number,
  onProgress?: (progress: BrowserDownloadProgress) => void,
) {
  const startedAt = Date.now();
  let lastReportedAt = 0;

  return (bytesWritten: number, force = false) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && lastReportedAt > 0 && now - lastReportedAt < PROGRESS_THROTTLE_MS) {
      return;
    }
    lastReportedAt = now;
    const elapsedSeconds = Math.max((now - startedAt) / 1000, 0.001);
    const speed = bytesWritten / elapsedSeconds;
    const resolvedTotal = totalBytes > 0 ? Math.max(totalBytes, bytesWritten) : 0;
    const percent = resolvedTotal > 0 ? Math.min(1, bytesWritten / resolvedTotal) : 0;
    const remaining = resolvedTotal > 0 ? Math.max(0, resolvedTotal - bytesWritten) : 0;
    const eta = resolvedTotal > 0 && speed > 0 ? remaining / speed : 0;

    onProgress({
      percent,
      bytesWritten,
      totalBytes: resolvedTotal,
      speed,
      eta,
    });
  };
}

async function readResponseBlobWithProgress(
  response: Response,
  options?: BrowserDownloadOptions,
): Promise<Blob> {
  const signal = options?.signal;
  throwIfAborted(signal);

  const reader = response.body?.getReader?.();
  if (!reader) {
    const blob = await response.blob();
    throwIfAborted(signal);
    return blob;
  }

  const totalBytes = parseContentLength(response, options?.totalBytesHint);
  const reportProgress = createProgressReporter(totalBytes, options?.onProgress);
  const chunks: BlobPart[] = [];
  let bytesWritten = 0;

  const abortReader = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", abortReader, { once: true });

  try {
    while (true) {
      throwIfAborted(signal);
      const { done, value } = await reader.read();
      throwIfAborted(signal);
      if (done) break;
      if (value && value.byteLength > 0) {
        const isFirstChunk = bytesWritten === 0;
        chunks.push(value as unknown as BlobPart);
        bytesWritten += value.byteLength;
        reportProgress(bytesWritten, isFirstChunk);
      }
    }
    if (bytesWritten > 0) {
      reportProgress(bytesWritten, true);
    }
  } finally {
    signal?.removeEventListener("abort", abortReader);
  }

  throwIfAborted(signal);
  const contentType = response.headers?.get("content-type") ?? "application/octet-stream";
  return new Blob(chunks, { type: contentType });
}

/** Save through the current document. Cross-origin anchor downloads can be routed
 * to the system browser by installed PWAs and desktop wrappers. */
export async function triggerBrowserDownload(
  url: string,
  fileName: string,
  authorization?: string | null,
  options?: BrowserDownloadOptions,
) {
  throwIfAborted(options?.signal);

  const source = new URL(url, document.baseURI);
  let objectUrl: string | undefined;
  if (source.protocol !== "blob:" && (source.origin !== location.origin || authorization)) {
    const response = await fetch(source, {
      headers: authorization ? { Authorization: authorization } : undefined,
      referrerPolicy: "no-referrer",
      signal: options?.signal,
    });
    if (!response.ok) throw new Error("Download failed (HTTP " + response.status + ").");
    const blob = await readResponseBlobWithProgress(response, options);
    objectUrl = URL.createObjectURL(blob);
  }

  if (options?.signal?.aborted) {
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
    }
    throw createAbortError();
  }

  try {
    const link = document.createElement("a");
    link.href = objectUrl ?? source.href;
    link.download = fileName;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    if (objectUrl) {
      const temporaryUrl = objectUrl;
      setTimeout(() => URL.revokeObjectURL(temporaryUrl), 60_000);
    }
  }
}
