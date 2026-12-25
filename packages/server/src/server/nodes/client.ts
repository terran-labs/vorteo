import { createHash, timingSafeEqual } from "node:crypto";
import { lstat } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import https from "node:https";
import path from "node:path";
import type { Duplex } from "node:stream";
import tls, { type PeerCertificate } from "node:tls";
import type { NodeDesktopInfo } from "@getpaseo/protocol/nodes";
import { extractMultipartBoundary, parseMultipartFormData } from "../computer-use/multipart.js";
import type { HostNodeIdentity } from "./identity.js";
import {
  openRootPullSession,
  openRootPushSession,
  validateSha256Hex,
  validateTotalBytes,
  type AuthorizedRootHandle,
} from "./root-transfer-fs.js";
import type { WireAuditReceipt } from "./witness.js";

export {
  captureWorkspaceRootIdentity,
  computeRelativeSegmentsInRoot,
  openAuthorizedRootHandle,
  openRootPullSession,
  openRootPushSession,
  preflightAuthorizedRootPath,
  type AuthorizedRootHandle,
  type DeniedDirectoryIdentity,
  type WorkspaceRootIdentity,
} from "./root-transfer-fs.js";

const CHUNK_BYTES = 4 * 1024 * 1024;

export interface NodeWireStatus {
  nodeId: string;
  name: string;
  version: string;
  channel: string;
  wireVersion: number;
  fingerprint: string;
  profile: "full-user" | "scoped-user" | "multi-tenant-system";
  auditMode: "strict" | "buffered";
  os: string;
  arch: string;
  hostname: string;
  capabilities: string[];
  allowedRoots?: string[];
  defaultRoot?: string;
  toolchains?: Record<string, string>;
  telemetry: {
    cpuCores: number;
    load1: number;
    load5: number;
    totalMemoryMiB: number;
    freeMemoryMiB: number;
    reservedMemoryMiB: number;
    availableMemoryMiB: number;
    diskFreeBytes: number;
    gpuDescription?: string;
    pressure: "green" | "degraded" | "critical";
    ladderRung: number;
    activeJobs: number;
    queuedJobs: number;
  };
  fairShare?: {
    tenant: string;
    shareFraction: number;
    decayedUsage: number;
    activeJobs: number;
    queuedJobs: number;
    borrowedJobs: number;
    pausedJobs: number;
  };
  auditHeadSeq: number;
  auditHeadId?: string;
  followHostRelease?: boolean;
  power?: unknown;
  draining: boolean;
  updateState?: string;
  updateError?: string;
  tailscaleKey?: {
    dnsName?: string;
    expiresAt?: number;
    expiringInSeconds?: number;
    warning?: string;
  };
  shellStart?: unknown;
  desktop?: NodeDesktopInfo;
  observedAt: number;
}

export interface NodeDesktopContentBlock {
  type: string;
  text?: string;
  mimeType?: string;
  part?: string;
  bytes?: number;
}

export interface NodeDesktopCallWireResponse {
  isError?: boolean;
  content: NodeDesktopContentBlock[];
  structuredContent?: Record<string, unknown>;
}

export interface NodeDesktopImagePart {
  part: string;
  mimeType: string;
  data: Buffer;
}

export interface NodeDesktopCallResult {
  response: NodeDesktopCallWireResponse;
  images: NodeDesktopImagePart[];
}

export class NodeDesktopHttpError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = "NodeDesktopHttpError";
  }
}

export interface NodeTargetConfig {
  endpoint: string;
  expectedFingerprint: string;
}

function toPayloadBuffer(body?: Buffer | string): Buffer | undefined {
  if (body === undefined) return undefined;
  return typeof body === "string" ? Buffer.from(body, "utf8") : body;
}

export function parseNodeTarget(endpoint: string): { host: string; port: number } {
  const cleaned = endpoint
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "");
  if (!cleaned) {
    throw new Error("Node endpoint cannot be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(`https://${cleaned}`);
  } catch {
    throw new Error(`Invalid node endpoint: ${endpoint}`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!host) {
    throw new Error(`Invalid node endpoint host: ${endpoint}`);
  }
  let port = 9443;
  if (parsed.port) {
    port = Number(parsed.port);
  } else if (cleaned.endsWith(":443")) {
    port = 443;
  }
  return { host, port };
}

export function verifyPinnedPeerCertificate(
  cert: PeerCertificate | undefined,
  expectedFingerprint: string,
  nowMs = Date.now(),
): Error | undefined {
  if (!cert?.raw || cert.raw.length === 0) {
    return new Error("Missing peer TLS certificate from node");
  }
  const actualHex = createHash("sha256").update(cert.raw).digest("hex");
  const expectedHex = expectedFingerprint.trim().toLowerCase();
  const actualBuf = Buffer.from(actualHex, "utf8");
  const expectedBuf = Buffer.from(expectedHex, "utf8");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return new Error(
      `Pinned node certificate mismatch (expected ${expectedHex.slice(0, 12)}, got ${actualHex.slice(0, 12)})`,
    );
  }
  const validFrom = Date.parse(cert.valid_from ?? "");
  const validTo = Date.parse(cert.valid_to ?? "");
  if (!Number.isFinite(validFrom) || !Number.isFinite(validTo)) {
    return new Error("Peer TLS certificate has invalid validity dates");
  }
  if (nowMs < validFrom || nowMs > validTo) {
    return new Error(
      `Pinned node certificate is expired or not yet valid (valid_from=${cert.valid_from}, valid_to=${cert.valid_to})`,
    );
  }
  return undefined;
}

class PinnedNodeAgent extends https.Agent {
  constructor(
    private readonly hostIdentity: HostNodeIdentity,
    private readonly targetHost: string,
    private readonly targetPort: number,
    private readonly expectedFingerprint: string,
    private readonly timeoutMs: number,
  ) {
    super({ keepAlive: false });
  }

  override createConnection(
    _options: https.RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const socket = tls.connect({
      host: this.targetHost,
      port: this.targetPort,
      cert: this.hostIdentity.certPem,
      key: this.hostIdentity.keyPem,
      minVersion: "TLSv1.3",
      servername: "vorteo-node",
      // Node certs are self-signed; pinned SHA-256 fingerprint + validity dates are enforced
      // synchronously before any HTTP request bytes are handed to the socket.
      rejectUnauthorized: false,
      checkServerIdentity: (_host, cert) =>
        verifyPinnedPeerCertificate(cert, this.expectedFingerprint),
    });

    if (!callback) {
      socket.destroy(new Error("PinnedNodeAgent requires async createConnection callback"));
      return socket;
    }

    let settled = false;
    const settle = (err: Error | null, stream?: Duplex) => {
      if (settled) return;
      settled = true;
      socket.setTimeout(0);
      callback(err, stream ?? socket);
    };

    socket.setTimeout(this.timeoutMs, () => {
      const err = new Error("Node TLS handshake timed out");
      socket.destroy(err);
      settle(err);
    });
    socket.once("error", (err) => settle(err));
    socket.once("close", () => {
      if (!settled) {
        settle(new Error("TLS connection closed before peer certificate verification"));
      }
    });
    socket.once("secureConnect", () => {
      const verifyErr = verifyPinnedPeerCertificate(
        socket.getPeerCertificate(false),
        this.expectedFingerprint,
      );
      if (verifyErr) {
        socket.destroy();
        settle(verifyErr);
        return;
      }
      settle(null, socket);
    });
    return undefined;
  }
}

async function findExistingAncestorRoot(localPath: string): Promise<string> {
  let cur = path.dirname(path.resolve(localPath));
  while (true) {
    try {
      const st = await lstat(cur);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        return cur;
      }
    } catch {
      // walk upward to existing directory
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return cur;
    }
    cur = parent;
  }
}

export class NodeMtlsClient {
  constructor(
    private readonly hostIdentity: HostNodeIdentity,
    private readonly privateStagingRoot?: string,
  ) {}

  async requestRaw(
    target: NodeTargetConfig,
    method: string,
    urlPath: string,
    body?: Buffer | string,
    contentType = "application/json",
    timeoutMs = 60_000,
  ): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
    const { host, port } = parseNodeTarget(target.endpoint);
    const payload = toPayloadBuffer(body);
    const agent = new PinnedNodeAgent(
      this.hostIdentity,
      host,
      port,
      target.expectedFingerprint,
      timeoutMs,
    );

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (
        err: Error | null,
        value?: { status: number; headers: IncomingHttpHeaders; body: Buffer },
      ) => {
        if (settled) return;
        settled = true;
        agent.destroy();
        if (err) {
          reject(err);
        } else {
          resolve(value!);
        }
      };

      const req = https.request(
        {
          host,
          port,
          method,
          path: urlPath,
          agent,
          timeout: timeoutMs,
          headers: payload
            ? {
                "Content-Type": contentType,
                "Content-Length": String(payload.length),
              }
            : undefined,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("error", (err) => finish(err));
          res.on("end", () => {
            finish(null, {
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
            });
          });
        },
      );
      req.on("timeout", () => {
        req.destroy(new Error(`Node request timed out (${method} ${urlPath})`));
      });
      req.on("error", (err) => finish(err));
      if (payload) req.write(payload);
      req.end();
    });
  }

  async requestJson<T>(
    target: NodeTargetConfig,
    method: string,
    urlPath: string,
    body?: unknown,
    timeoutMs = 60_000,
  ): Promise<T> {
    const res = await this.requestRaw(
      target,
      method,
      urlPath,
      body !== undefined ? JSON.stringify(body) : undefined,
      "application/json",
      timeoutMs,
    );
    const text = res.body.toString("utf8");
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { error: text };
    }
    if (res.status < 200 || res.status >= 300) {
      // A refused update explains itself in `message`; every other refusal uses `error`.
      const refusal = (parsed ?? {}) as { error?: unknown; message?: unknown };
      throw new Error(
        String(refusal.error ?? refusal.message ?? `Node returned HTTP ${res.status}`),
      );
    }
    return parsed as T;
  }

  getStatus(target: NodeTargetConfig): Promise<NodeWireStatus> {
    return this.requestJson<NodeWireStatus>(target, "GET", "/v1/status", undefined, 10_000);
  }

  fetchAuditEvents(
    target: NodeTargetConfig,
    afterSeq: number,
    limit = 200,
  ): Promise<{ headSeq: number; headId: string; events: WireAuditReceipt[] }> {
    return this.requestJson(
      target,
      "GET",
      `/v1/audit/events?after=${afterSeq}&limit=${limit}`,
      undefined,
      15_000,
    );
  }

  setDrain(target: NodeTargetConfig, draining: boolean): Promise<unknown> {
    return this.requestJson(target, "POST", "/v1/drain", { draining }, 10_000);
  }

  requestUpdate(
    target: NodeTargetConfig,
    options?: {
      tag?: string;
      channel?: "beta" | "stable";
      dryRun?: boolean;
      followHostRelease?: boolean;
      drainSeconds?: number;
    },
  ): Promise<{
    accepted: boolean;
    status: string;
    currentVersion: string;
    targetVersion?: string;
    channel?: string;
    message?: string;
  }> {
    return this.requestJson(target, "POST", "/v1/update", options ?? {}, 45_000);
  }

  async pushFile(
    target: NodeTargetConfig,
    localPath: string,
    remotePath: string,
    attribution: Record<string, string | undefined>,
    options?: {
      overwrite?: boolean;
      transferId?: string;
      authorizedRoot?: string | AuthorizedRootHandle;
    },
  ): Promise<{ transferId: string; bytes: number; sha256: string; path: string }> {
    const root = options?.authorizedRoot ?? (await findExistingAncestorRoot(localPath));
    const session = await openRootPushSession(root, localPath);
    try {
      const init = await this.requestJson<{
        transferId: string;
        receivedBytes: number;
        state: string;
      }>(target, "POST", "/v1/transfer/init", {
        attribution,
        transferId: options?.transferId,
        direction: "push",
        path: remotePath,
        totalBytes: session.size,
        expectedSha256: session.sha256,
        overwrite: options?.overwrite ?? true,
      });

      let offset = init.receivedBytes ?? 0;
      while (offset < session.size) {
        const end = Math.min(session.size, offset + CHUNK_BYTES);
        const chunk = await session.readChunk(offset, end - offset);
        const r = await this.requestRaw(
          target,
          "PUT",
          `/v1/transfer/${encodeURIComponent(init.transferId)}/chunk?offset=${offset}`,
          chunk,
          "application/octet-stream",
          120_000,
        );
        if (r.status < 200 || r.status >= 300) {
          throw new Error(`Transfer push chunk failed (${r.status}): ${r.body.toString("utf8")}`);
        }
        offset = end;
      }

      const done = await this.requestJson<{
        transferId: string;
        totalBytes: number;
        sha256: string;
        path: string;
      }>(
        target,
        "POST",
        `/v1/transfer/${encodeURIComponent(init.transferId)}/complete`,
        undefined,
        120_000,
      );
      return {
        transferId: done.transferId,
        bytes: done.totalBytes,
        sha256: done.sha256,
        path: done.path,
      };
    } finally {
      await session.close();
    }
  }

  async pullFile(
    target: NodeTargetConfig,
    remotePath: string,
    localPath: string,
    attribution: Record<string, string | undefined>,
    options?: { overwrite?: boolean; authorizedRoot?: string | AuthorizedRootHandle },
  ): Promise<{ transferId: string; bytes: number; sha256: string; localPath: string }> {
    const allowOverwrite = options?.overwrite ?? true;
    const root = options?.authorizedRoot ?? (await findExistingAncestorRoot(localPath));
    const session = await openRootPullSession(root, localPath, {
      allowOverwrite,
      privateStagingRoot: this.privateStagingRoot,
    });

    try {
      const init = await this.requestJson<{
        transferId?: unknown;
        totalBytes?: unknown;
        sha256?: unknown;
      }>(target, "POST", "/v1/transfer/init", {
        attribution,
        direction: "pull",
        path: remotePath,
      });

      if (typeof init.transferId !== "string" || !init.transferId.trim()) {
        throw new Error("Host transfer refused: peer omitted transferId metadata");
      }
      const totalBytes = validateTotalBytes(init.totalBytes);
      const expectedSha256 = validateSha256Hex(init.sha256);

      await session.stage();

      let offset = 0;
      while (offset < totalBytes) {
        const len = Math.min(CHUNK_BYTES, totalBytes - offset);
        const res = await this.requestRaw(
          target,
          "GET",
          `/v1/transfer/${encodeURIComponent(init.transferId)}/chunk?offset=${offset}&length=${len}`,
          undefined,
          "application/octet-stream",
          120_000,
        );
        if (res.status < 200 || res.status >= 300) {
          throw new Error(
            `Transfer pull chunk failed (${res.status}): ${res.body.toString("utf8")}`,
          );
        }
        if (res.body.length === 0) {
          throw new Error(
            `Transfer pull terminated early (EOF at ${offset} of ${totalBytes} bytes)`,
          );
        }
        if (offset + res.body.length > totalBytes) {
          throw new Error(
            `Transfer pull exceeded declared totalBytes (${offset + res.body.length} > ${totalBytes})`,
          );
        }
        await session.writeChunk(res.body);
        offset += res.body.length;
      }

      const { sha256: actualSha, bytes: committedBytes } = await session.commit(
        totalBytes,
        expectedSha256,
      );
      return {
        transferId: init.transferId,
        bytes: committedBytes,
        sha256: actualSha,
        localPath: path.resolve(session.finalPath),
      };
    } catch (err) {
      await session.abort();
      throw err;
    }
  }

  async callDesktop(
    target: NodeTargetConfig,
    payload: {
      tool: string;
      arguments?: Record<string, unknown>;
      attribution?: Record<string, string | undefined>;
    },
    timeoutMs = 65_000,
  ): Promise<NodeDesktopCallResult> {
    const res = await this.requestRaw(
      target,
      "POST",
      "/v1/desktop/call",
      JSON.stringify(payload),
      "application/json",
      timeoutMs,
    );

    if (res.status < 200 || res.status >= 300) {
      const text = res.body.toString("utf8");
      let message = `Node returned HTTP ${res.status}`;
      try {
        const parsed = text ? (JSON.parse(text) as { error?: unknown }) : null;
        if (parsed && typeof parsed.error === "string" && parsed.error.trim()) {
          message = parsed.error.trim();
        }
      } catch {
        if (text.trim()) message = text.trim();
      }
      throw new NodeDesktopHttpError(message, res.status);
    }

    const contentType = String(res.headers["content-type"] ?? "");
    const boundary = contentType.toLowerCase().includes("multipart/form-data")
      ? extractMultipartBoundary(contentType)
      : null;

    if (!boundary) {
      const parsed = JSON.parse(res.body.toString("utf8")) as NodeDesktopCallWireResponse;
      return { response: parsed, images: [] };
    }

    const parts = parseMultipartFormData(res.body, boundary);
    const resultPart = parts.find((part) => part.name === "result");
    if (!resultPart) {
      throw new Error("Node desktop multipart response is missing the result part");
    }
    const response = JSON.parse(resultPart.data.toString("utf8")) as NodeDesktopCallWireResponse;
    const images: NodeDesktopImagePart[] = [];
    for (const part of parts) {
      if (part.name === "result") continue;
      images.push({
        part: part.name,
        mimeType: part.contentType || "image/png",
        data: part.data,
      });
    }
    return { response, images };
  }
}
