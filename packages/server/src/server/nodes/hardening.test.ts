import { describeHostUpdate, pinnedUpdate, planHostUpdate } from "./host-release.js";
import { createHash, createPrivateKey, createSign, X509Certificate } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import {
  NodeRegisterInputSchema,
  NodesRenameRequestSchema,
} from "../../../../protocol/src/nodes.js";
import { afterEach, describe, expect, it } from "vitest";
import { createPaseoToolCatalog } from "../agent/tools/paseo-tools.js";
import {
  NodeMtlsClient,
  captureWorkspaceRootIdentity,
  openAuthorizedRootHandle,
  openRootPullSession,
  parseNodeTarget,
  preflightAuthorizedRootPath,
  verifyPinnedPeerCertificate,
} from "./client.js";
import { registerExecutionNodeTools, resolveConfinedLocalPath } from "./agent-tools.js";
import type { PaseoToolConfig, PaseoToolResult } from "../agent/tools/types.js";
import {
  generateSelfSignedEcdsaCert,
  loadOrCreateHostNodeIdentity,
  type HostNodeIdentity,
} from "./identity.js";
import { ExecutionNodeRegistry } from "./registry.js";
import { openRootPushSession } from "./root-transfer-fs.js";
import { requiredPermissionForInbound } from "../authorization/operation-permissions.js";
import {
  canonicalReceiptJson,
  computeAuditReceiptId,
  NodeAuditWitness,
  type WireAuditReceipt,
} from "./witness.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      await chmod(dir, 0o700);
    } catch {
      // ignore
    }
    await rm(dir, { recursive: true, force: true });
  }
});

function signAuditRecord(nodeIdentity: HostNodeIdentity, rawRecord: string): string {
  const privKey = createPrivateKey(nodeIdentity.keyPem);
  const signer = createSign("SHA256");
  signer.update(Buffer.from("vorteo-node-audit-v1\0", "utf8"));
  signer.update(Buffer.from(rawRecord, "utf8"));
  return signer.sign(privKey).toString("base64");
}

function makeSignedReceipt(
  nodeIdentity: HostNodeIdentity,
  seq: number,
  prev: string,
  tsLiteral: string,
  action = "exec.submit",
): WireAuditReceipt {
  const rawRecord = `{"seq":${seq},"prev":${JSON.stringify(prev)},"bootId":"boot_1","nodeId":"node_linux","nodeFp":${JSON.stringify(nodeIdentity.fingerprint)},"ts":${tsLiteral},"event":{"action":${JSON.stringify(action)},"decision":"allow","metadata":{"10":"ten","2":"two"}}}`;
  const sig = signAuditRecord(nodeIdentity, rawRecord);
  return {
    record: JSON.parse(rawRecord),
    sig,
    rawRecord,
  };
}

function startRogueMitmServer(rogueIdentity: HostNodeIdentity): Promise<{
  port: number;
  getReceived: () => { httpRequest: boolean; appBytes: number };
  close: () => Promise<void>;
}> {
  let httpRequest = false;
  let appBytes = 0;

  const srv = https.createServer(
    {
      cert: rogueIdentity.certPem,
      key: rogueIdentity.keyPem,
      minVersion: "TLSv1.3",
    },
    (_req, res) => {
      httpRequest = true;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    },
  );
  srv.on("secureConnection", (tlsSocket) => {
    tlsSocket.on("data", (chunk: Buffer) => {
      appBytes += chunk.length;
    });
  });

  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as AddressInfo;
      resolve({
        port,
        getReceived: () => ({ httpRequest, appBytes }),
        close: () => new Promise<void>((done) => srv.close(() => done())),
      });
    });
  });
}

function startPagedAuditServer(
  nodeIdentity: HostNodeIdentity,
  allReceipts: WireAuditReceipt[],
  headId: string,
  port = 0,
): Promise<{
  port: number;
  getPageRequests: () => number;
  close: () => Promise<void>;
}> {
  let pageRequests = 0;
  const totalEvents = allReceipts.length;

  const srv = https.createServer(
    {
      cert: nodeIdentity.certPem,
      key: nodeIdentity.keyPem,
      minVersion: "TLSv1.3",
    },
    (req, res) => {
      const url = new URL(req.url ?? "/", "https://vorteo-node");
      if (url.pathname === "/v1/status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            nodeId: "node_paged",
            name: "Paged Node",
            version: "1.0.0",
            channel: "beta",
            wireVersion: 1,
            fingerprint: nodeIdentity.fingerprint,
            profile: "scoped-user",
            auditMode: "buffered",
            os: "linux",
            arch: "arm64",
            hostname: "paged",
            capabilities: [],
            telemetry: {
              cpuCores: 8,
              load1: 0.1,
              load5: 0.1,
              totalMemoryMiB: 16384,
              freeMemoryMiB: 8192,
              reservedMemoryMiB: 0,
              availableMemoryMiB: 8192,
              diskFreeBytes: 1_000_000_000,
              pressure: "green",
              ladderRung: 0,
              activeJobs: 0,
              queuedJobs: 0,
            },
            power: {
              source: "ac",
              chargeState: "not_charging",
              batteryPercent: 85,
              batteryPaused: false,
            },
            shellStart: { shell: "zsh", startMs: 1900, warning: "slow", measuredAt: 1 },
            auditHeadSeq: totalEvents,
            draining: false,
            observedAt: Date.now(),
          }),
        );
        return;
      }
      if (url.pathname === "/v1/audit/events") {
        pageRequests++;
        const after = Number(url.searchParams.get("after") ?? "0");
        const limit = Number(url.searchParams.get("limit") ?? "500");
        const slice = allReceipts.filter((r) => r.record.seq > after).slice(0, limit);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            headSeq: totalEvents,
            headId,
            events: slice,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    },
  );

  return new Promise((resolve) => {
    srv.listen(port, "127.0.0.1", () => {
      const { port: listeningPort } = srv.address() as AddressInfo;
      resolve({
        port: listeningPort,
        getPageRequests: () => pageRequests,
        close: () => new Promise<void>((done) => srv.close(() => done())),
      });
    });
  });
}

async function startControllableTransferServer(
  nodeIdentity: HostNodeIdentity,
  goodPayload: Buffer,
  badPayload: Buffer,
) {
  const goodSha = createHash("sha256").update(goodPayload).digest("hex");
  let holdChunkGate: (() => void) | null = null;
  let onChunkRequested: (() => void) | null = null;
  let holdInitGate: (() => void) | null = null;
  let onInitRequested: (() => void) | null = null;
  let serveCorrupt = false;
  const pushedChunks: Buffer[] = [];

  const readRequestBody = (req: import("node:http").IncomingMessage): Promise<Buffer> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks)));
    });

  const srv = https.createServer(
    { cert: nodeIdentity.certPem, key: nodeIdentity.keyPem, minVersion: "TLSv1.3" },
    async (req, res) => {
      if (req.url === "/v1/transfer/init") {
        const body = JSON.parse((await readRequestBody(req)).toString("utf8")) as {
          direction: string;
        };
        const respondInit = () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          if (body.direction === "push") {
            pushedChunks.length = 0;
            res.end(JSON.stringify({ transferId: "xfer_push", receivedBytes: 0, state: "open" }));
            return;
          }
          res.end(
            JSON.stringify({
              transferId: "xfer_pull",
              totalBytes: goodPayload.length,
              sha256: goodSha,
            }),
          );
        };
        if (onInitRequested) {
          const notify = onInitRequested;
          onInitRequested = null;
          holdInitGate = respondInit;
          notify();
        } else {
          respondInit();
        }
        return;
      }
      if (req.method === "PUT" && req.url?.includes("/chunk")) {
        pushedChunks.push(await readRequestBody(req));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "POST" && req.url?.includes("/complete")) {
        const combined = Buffer.concat(pushedChunks);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            transferId: "xfer_push",
            totalBytes: combined.length,
            sha256: createHash("sha256").update(combined).digest("hex"),
            path: "/work/uploaded.bin",
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url?.includes("/chunk")) {
        const sendChunk = () => {
          res.writeHead(200, { "Content-Type": "application/octet-stream" });
          res.end(serveCorrupt ? badPayload : goodPayload);
        };
        if (onChunkRequested) {
          const notify = onChunkRequested;
          onChunkRequested = null;
          holdChunkGate = sendChunk;
          notify();
        } else {
          sendChunk();
        }
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ headSeq: 0, headId: "", events: [] }));
    },
  );
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;
  return {
    port,
    goodSha,
    setCorrupt: (corrupt: boolean) => {
      serveCorrupt = corrupt;
    },
    armInitHold: () =>
      new Promise<void>((resolve) => {
        onInitRequested = resolve;
      }),
    releaseInit: () => {
      const fn = holdInitGate;
      holdInitGate = null;
      fn?.();
    },
    armChunkHold: () =>
      new Promise<void>((resolve) => {
        onChunkRequested = resolve;
      }),
    releaseChunk: () => {
      const fn = holdChunkGate;
      holdChunkGate = null;
      fn?.();
    },
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

/** Gives a fake registry a certificate for every Node, as a registered Node has. */
function withFingerprints<T extends object>(registry: T): T {
  const known = registry as T & { getNode?: unknown };
  if (typeof known.getNode === "function") return registry;
  return Object.assign(registry, {
    getNode: async (nodeId: string) => ({ nodeId, fingerprint: `fp-${nodeId}` }),
  });
}

/** A thread that pins an unpinned attachment to the registry's certificate on first use. */
const pinFromRegistry = async (
  nodeId: string,
  readFingerprint: () => Promise<string | null>,
): Promise<string> => {
  const fingerprint = await readFingerprint();
  if (!fingerprint) throw new Error(`Node "${nodeId}" is not registered on this Host`);
  return fingerprint;
};

describe("Execution Node security hardening", () => {
  it("C1: aborts TLS handshake on pinned fingerprint mismatch BEFORE any HTTP bytes reach a rogue MITM server", async () => {
    const rogueIdentity = generateSelfSignedEcdsaCert("rogue-mitm");
    const expectedIdentity = generateSelfSignedEcdsaCert("expected-node");
    const hostIdentity = generateSelfSignedEcdsaCert("vorteo-host");
    const rogue = await startRogueMitmServer(rogueIdentity);

    try {
      const client = new NodeMtlsClient(hostIdentity);
      await expect(
        client.requestRaw(
          {
            endpoint: `127.0.0.1:${rogue.port}`,
            expectedFingerprint: expectedIdentity.fingerprint,
          },
          "POST",
          "/v1/exec/start",
          JSON.stringify({ command: "SUPER_SECRET_TOKEN=topsecret" }),
        ),
      ).rejects.toThrow(/Pinned node certificate mismatch/i);

      // Give the rogue server a tick to observe any leaked bytes if the handshake had not aborted.
      await new Promise((r) => setTimeout(r, 50));
      expect(rogue.getReceived()).toEqual({ httpRequest: false, appBytes: 0 });
    } finally {
      await rogue.close();
    }
  });

  it("C1: enforces certificate validity dates and non-empty raw DER in verifyPinnedPeerCertificate", () => {
    const nodeIdentity = generateSelfSignedEcdsaCert("valid-node");
    const x509 = new X509Certificate(nodeIdentity.certPem);
    const peerCert = {
      raw: x509.raw,
      valid_from: x509.validFrom,
      valid_to: x509.validTo,
    } as never;

    expect(verifyPinnedPeerCertificate(peerCert, nodeIdentity.fingerprint)).toBeUndefined();

    // Expired cert (nowMs past valid_to)
    const afterExpiry = Date.parse(x509.validTo) + 60_000;
    expect(
      verifyPinnedPeerCertificate(peerCert, nodeIdentity.fingerprint, afterExpiry)?.message,
    ).toMatch(/expired or not yet valid/i);

    // Not-yet-valid cert (nowMs before valid_from)
    const beforeStart = Date.parse(x509.validFrom) - 60_000;
    expect(
      verifyPinnedPeerCertificate(peerCert, nodeIdentity.fingerprint, beforeStart)?.message,
    ).toMatch(/expired or not yet valid/i);

    // Missing / empty raw bytes
    expect(
      verifyPinnedPeerCertificate({ raw: Buffer.alloc(0) } as never, nodeIdentity.fingerprint)
        ?.message,
    ).toMatch(/Missing peer TLS certificate/i);
  });

  it("C4: verifies Go-style 64-bit nanosecond timestamp receipts via rawRecord without float64 precision loss", async () => {
    const home = await makeTempDir("vorteo-witness-c4-");
    const nodeIdentity = generateSelfSignedEcdsaCert("linux-node");
    const witness = new NodeAuditWitness(home);

    // 1797200000123456789 exceeds Number.MAX_SAFE_INTEGER (9007199254740991) and rounds in JS float64!
    expect(String(Number("1797200000123456789"))).not.toBe("1797200000123456789");

    const rc1 = makeSignedReceipt(nodeIdentity, 1, "", "1797200000123456789", "exec.submit");
    const id1 = computeAuditReceiptId(canonicalReceiptJson(rc1));
    const rc2 = makeSignedReceipt(nodeIdentity, 2, id1, "1797200000987654321", "transfer.complete");

    const ingest = await witness.ingestReceipts(
      "node_linux",
      nodeIdentity.certPem,
      nodeIdentity.fingerprint,
      [rc1, rc2],
    );
    expect(ingest.appended).toBe(2);
    expect(ingest.head.seq).toBe(2);

    // Persisted JSONL preserves rawRecord so verifyAndList succeeds across fresh witness instance
    const freshWitness = new NodeAuditWitness(home);
    const verified = await freshWitness.verifyAndList("node_linux", nodeIdentity.certPem, 10);
    expect(verified.verified).toBe(true);
    expect(verified.error).toBeNull();
    expect(verified.headSeq).toBe(2);
    expect(verified.entries.map((e) => e.action)).toEqual(["transfer.complete", "exec.submit"]);

    // Tampering rc.record while keeping rawRecord/sig intact is rejected
    const tampered: WireAuditReceipt = {
      ...rc1,
      record: { ...rc1.record, event: { ...rc1.record.event, action: "forged.action" } },
    };
    const witness2 = new NodeAuditWitness(await makeTempDir("vorteo-witness-tamper-"));
    await expect(
      witness2.ingestReceipts("node_linux", nodeIdentity.certPem, nodeIdentity.fingerprint, [
        tampered,
      ]),
    ).rejects.toThrow(/Invalid ECDSA signature/i);
  });

  it("H3: serializes concurrent ingestReceipts calls per nodeId without duplicating sequences or corrupting the chain", async () => {
    const home = await makeTempDir("vorteo-witness-h3-");
    const nodeIdentity = generateSelfSignedEcdsaCert("concurrent-node");
    const witness = new NodeAuditWitness(home);

    const receipts: WireAuditReceipt[] = [];
    let prev = "";
    for (let seq = 1; seq <= 12; seq++) {
      const rc = makeSignedReceipt(
        nodeIdentity,
        seq,
        prev,
        `17972000001234567${String(seq).padStart(2, "0")}`,
      );
      prev = computeAuditReceiptId(canonicalReceiptJson(rc));
      receipts.push(rc);
    }

    // Fire 6 overlapping concurrent ingests for the same node
    const results = await Promise.all([
      witness.ingestReceipts(
        "node_race",
        nodeIdentity.certPem,
        nodeIdentity.fingerprint,
        receipts.slice(0, 6),
      ),
      witness.ingestReceipts(
        "node_race",
        nodeIdentity.certPem,
        nodeIdentity.fingerprint,
        receipts.slice(0, 6),
      ),
      witness.ingestReceipts(
        "node_race",
        nodeIdentity.certPem,
        nodeIdentity.fingerprint,
        receipts.slice(0, 10),
      ),
      witness.ingestReceipts("node_race", nodeIdentity.certPem, nodeIdentity.fingerprint, receipts),
      witness.ingestReceipts("node_race", nodeIdentity.certPem, nodeIdentity.fingerprint, receipts),
      witness.ingestReceipts(
        "node_race",
        nodeIdentity.certPem,
        nodeIdentity.fingerprint,
        receipts.slice(4),
      ),
    ]);

    const totalAppended = results.reduce((sum, r) => sum + r.appended, 0);
    expect(totalAppended).toBe(12);

    const verified = await witness.verifyAndList("node_race", nodeIdentity.certPem, 50);
    expect(verified.verified).toBe(true);
    expect(verified.error).toBeNull();
    expect(verified.headSeq).toBe(12);
    expect(verified.entries).toHaveLength(12);
  });

  it("C6: pullFile honors overwrite: false and creates parent directories", async () => {
    const nodeIdentity = generateSelfSignedEcdsaCert("transfer-node");
    const hostIdentity = generateSelfSignedEcdsaCert("transfer-host");
    const payload = Buffer.from("rendered-frame-bytes", "utf8");
    const payloadSha = createHash("sha256").update(payload).digest("hex");

    const srv = https.createServer(
      {
        cert: nodeIdentity.certPem,
        key: nodeIdentity.keyPem,
        minVersion: "TLSv1.3",
      },
      (req, res) => {
        if (req.url === "/v1/transfer/init") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              transferId: "xfer_1",
              totalBytes: payload.length,
              sha256: payloadSha,
            }),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(payload);
      },
    );
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const { port } = srv.address() as AddressInfo;

    const tmp = await makeTempDir("vorteo-pull-c6-");
    const nestedTarget = path.join(tmp, "nested", "dir", "clip.bin");
    const client = new NodeMtlsClient(hostIdentity);
    const target = { endpoint: `127.0.0.1:${port}`, expectedFingerprint: nodeIdentity.fingerprint };

    try {
      // Creates missing parent directory and writes file when absent
      const first = await client.pullFile(
        target,
        "/work/clip.bin",
        nestedTarget,
        {},
        { overwrite: false },
      );
      expect(first.sha256).toBe(payloadSha);
      expect(await readFile(nestedTarget, "utf8")).toBe("rendered-frame-bytes");

      // Refuses overwrite when overwrite: false and preserves original contents
      await writeFile(nestedTarget, "keep-me");
      await expect(
        client.pullFile(target, "/work/clip.bin", nestedTarget, {}, { overwrite: false }),
      ).rejects.toThrow(/already exists and overwrite is false/i);
      expect(await readFile(nestedTarget, "utf8")).toBe("keep-me");

      // Allows overwrite when overwrite: true
      await client.pullFile(target, "/work/clip.bin", nestedTarget, {}, { overwrite: true });
      expect(await readFile(nestedTarget, "utf8")).toBe("rendered-frame-bytes");

      // Refuses symlink destination even when overwrite: true
      const outsideTarget = path.join(tmp, "outside-secret.txt");
      const symTarget = path.join(tmp, "nested", "dir", "symlink-dest.bin");
      await writeFile(outsideTarget, "do-not-overwrite");
      await symlink(outsideTarget, symTarget);
      await expect(
        client.pullFile(
          target,
          "/work/clip.bin",
          symTarget,
          {},
          { overwrite: true, authorizedRoot: path.join(tmp, "nested") },
        ),
      ).rejects.toThrow(/symbolic link/i);
      expect(await readFile(outsideTarget, "utf8")).toBe("do-not-overwrite");

      // Refuses symlink source on pushFile via O_NOFOLLOW
      await expect(
        client.pushFile(
          target,
          symTarget,
          "/work/upload.bin",
          {},
          { authorizedRoot: path.join(tmp, "nested") },
        ),
      ).rejects.toThrow(/symbolic link/i);

      // Refuses creating nested directories through an escaping intermediate symlink
      const escapeDir = path.join(tmp, "nested", "escape-dir");
      const outsideParent = path.join(tmp, "outside-parent");
      await mkdir(outsideParent, { recursive: true });
      await symlink(outsideParent, escapeDir);
      await expect(
        client.pullFile(
          target,
          "/work/clip.bin",
          path.join(escapeDir, "should-not-create", "clip.bin"),
          {},
          { overwrite: true, authorizedRoot: path.join(tmp, "nested") },
        ),
      ).rejects.toThrow(/symbolic link/i);
      await expect(
        readFile(path.join(outsideParent, "should-not-create", "clip.bin")),
      ).rejects.toThrow();

      // Root-bound pull fails closed when atomic no-replace link is unsupported (ENOSYS) and cleans up private stage
      const noReplaceDir = path.join(tmp, "nested", "noreplace");
      const customStageRoot = path.join(tmp, "private-stage-enosys");
      await mkdir(noReplaceDir, { recursive: true });
      const targetNoReplace = path.join(noReplaceDir, "fresh.bin");
      const stageBytes = Buffer.from("new-content", "utf8");
      const stageSha = createHash("sha256").update(stageBytes).digest("hex");
      const enosysSession = await openRootPullSession(path.join(tmp, "nested"), targetNoReplace, {
        allowOverwrite: false,
        privateStagingRoot: customStageRoot,
        simulateLinkErrorCode: "ENOSYS",
      });
      await enosysSession.stage();
      await enosysSession.writeChunk(stageBytes);
      await expect(enosysSession.commit(stageBytes.length, stageSha)).rejects.toThrow(
        /atomic no-replace commit is unavailable/i,
      );
      await expect(readFile(targetNoReplace)).rejects.toThrow();
      expect(await readdir(noReplaceDir)).toEqual([]);
      expect(await readdir(customStageRoot)).toEqual([]);

      // Fails closed when root-bound POSIX dir_fd helper is unavailable
      await expect(
        openRootPullSession(path.join(tmp, "nested"), targetNoReplace, {
          allowOverwrite: true,
          pythonExecutable: "/nonexistent/vorteo-missing-python3",
        }),
      ).rejects.toThrow(/root-bound POSIX dir_fd helper|ENOENT/i);

      // Refuses unsafe pre-existing private staging directory (0o755) without chmod-ing it, and refuses symlink staging path
      const unsafeStageDir = path.join(tmp, "unsafe-stage-755");
      await mkdir(unsafeStageDir, { recursive: true, mode: 0o755 });
      await chmod(unsafeStageDir, 0o755);
      await expect(
        openRootPullSession(path.join(tmp, "nested"), targetNoReplace, {
          allowOverwrite: true,
          privateStagingRoot: unsafeStageDir,
        }),
      ).rejects.toThrow(/permissions are not 0700/i);
      const { stat } = await import("node:fs/promises");
      expect((await stat(unsafeStageDir)).mode & 0o777).toBe(0o755);

      const symlinkStageDir = path.join(tmp, "symlink-stage");
      await symlink(customStageRoot, symlinkStageDir);
      await expect(
        openRootPullSession(path.join(tmp, "nested"), targetNoReplace, {
          allowOverwrite: true,
          privateStagingRoot: symlinkStageDir,
        }),
      ).rejects.toThrow(/root-bound POSIX dir_fd helper|ELOOP|ENOTDIR/i);

      // Fails closed on cross-filesystem private staging mismatch without creating destination
      const xdevSession = await openRootPullSession(path.join(tmp, "nested"), targetNoReplace, {
        allowOverwrite: true,
        privateStagingRoot: customStageRoot,
        simulateCrossDevice: true,
      });
      await expect(xdevSession.stage()).rejects.toThrow(/different filesystem/i);
      await xdevSession.abort();
      expect(await readdir(noReplaceDir)).toEqual([]);
      expect(await readdir(customStageRoot)).toEqual([]);

      // Public node_transfer entry point preserves in-workspace final symlink and rejects push & pull
      const workspaceDir = path.join(tmp, "ws-e2e");
      await mkdir(workspaceDir, { recursive: true });
      const realInWs = path.join(workspaceDir, "real.bin");
      const linkInWs = path.join(workspaceDir, "alias.bin");
      await writeFile(realInWs, "original-in-ws");
      await symlink(realInWs, linkInWs);

      const home = await makeTempDir("vorteo-transfer-tool-");
      const reg = new ExecutionNodeRegistry(home, { serverId: "srv_m5", label: "M5" });
      await reg.registerNode({
        nodeId: "node_xfer",
        label: "Transfer Node",
        endpoint: `127.0.0.1:${port}`,
        nodeCertPem: nodeIdentity.certPem,
      });
      const toolHandlers = new Map<
        string,
        { config: PaseoToolConfig; handler: (input: unknown) => Promise<PaseoToolResult> }
      >();
      const workspaceDirIdentity = await captureWorkspaceRootIdentity(workspaceDir);
      registerExecutionNodeTools(
        (name, config, handler) => {
          toolHandlers.set(name, { config, handler });
        },
        withFingerprints(reg),
        {
          pinNodeOnFirstUse: pinFromRegistry,
          hostId: "srv_m5",
          paseoHome: home,
          callerAgentId: "agent_xfer",
          resolveScope: () => ({
            workspaceId: "ws_xfer",
            workspaceCwd: workspaceDir,
            workspaceRootIdentity: workspaceDirIdentity,
            attachedNodeIds: ["node_xfer"],
          }),
        },
      );
      const xfer = toolHandlers.get("node_transfer")!.handler;

      await expect(
        xfer({
          nodeId: "node_xfer",
          direction: "push",
          localPath: linkInWs,
          remotePath: "/work/alias.bin",
        }),
      ).rejects.toThrow(/symbolic link/i);
      await expect(
        xfer({
          nodeId: "node_xfer",
          direction: "pull",
          localPath: linkInWs,
          remotePath: "/work/alias.bin",
          overwrite: true,
        }),
      ).rejects.toThrow(/symbolic link/i);
      expect(await readFile(realInWs, "utf8")).toBe("original-in-ws");

      // Existing destination preserved when pull overwrite: false through public node_transfer
      await expect(
        xfer({
          nodeId: "node_xfer",
          direction: "pull",
          localPath: realInWs,
          remotePath: "/work/clip.bin",
          overwrite: false,
        }),
      ).rejects.toThrow(/already exists and overwrite is false/i);
      expect(await readFile(realInWs, "utf8")).toBe("original-in-ws");
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("root-bound node_transfer preserves repeated directory names, pins parent directory identity across mid-transfer renames, and cleans up inside original dir_fd", async () => {
    const nodeIdentity = generateSelfSignedEcdsaCert("dirfd-node");
    const goodPayload = Buffer.from("root-bound-4k-master-bytes", "utf8");
    const badPayload = Buffer.from("corrupted-chunk-bytes-!!!!", "utf8");
    const srv = await startControllableTransferServer(nodeIdentity, goodPayload, badPayload);

    const tmp = await makeTempDir("vorteo-dirfd-e2e-");
    const workspaceDir = path.join(tmp, "ws");
    const outsideDir = path.join(tmp, "outside");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const home = await makeTempDir("vorteo-dirfd-home-");
    const reg = new ExecutionNodeRegistry(home, { serverId: "srv_m5", label: "M5" });
    await reg.registerNode({
      nodeId: "node_dirfd",
      label: "DirFD Node",
      endpoint: `127.0.0.1:${srv.port}`,
      nodeCertPem: nodeIdentity.certPem,
    });
    const toolHandlers = new Map<
      string,
      { config: PaseoToolConfig; handler: (input: unknown) => Promise<PaseoToolResult> }
    >();
    const wsDirIdentity = await captureWorkspaceRootIdentity(workspaceDir);
    registerExecutionNodeTools(
      (name, config, handler) => {
        toolHandlers.set(name, { config, handler });
      },
      withFingerprints(reg),
      {
        pinNodeOnFirstUse: pinFromRegistry,
        hostId: "srv_m5",
        paseoHome: home,
        callerAgentId: "agent_dirfd",
        resolveScope: () => ({
          workspaceId: "ws_dirfd",
          workspaceCwd: workspaceDir,
          workspaceRootIdentity: wsDirIdentity,
          attachedNodeIds: ["node_dirfd"],
        }),
      },
    );
    const xfer = toolHandlers.get("node_transfer")!.handler;

    try {
      // 1. Repeated directory names: a/b exists, a/b/a/c does not yet exist!
      await mkdir(path.join(workspaceDir, "a", "b"), { recursive: true });
      const repeatedDest = path.join(workspaceDir, "a", "b", "a", "c", "clip.bin");
      await xfer({
        nodeId: "node_dirfd",
        direction: "pull",
        localPath: repeatedDest,
        remotePath: "/work/clip.bin",
        overwrite: false,
      });
      expect(await readFile(repeatedDest, "utf8")).toBe("root-bound-4k-master-bytes");

      // Push back from the repeated-directory path through public node_transfer
      const pushRes = await xfer({
        nodeId: "node_dirfd",
        direction: "push",
        localPath: repeatedDest,
        remotePath: "/work/uploaded.bin",
      });
      expect((pushRes.structuredContent as { sha256: string }).sha256).toBe(srv.goodSha);

      // 2. Concurrent directory swap mid-pull: commit stays pinned to original parent dir_fd!
      const liveSub = path.join(workspaceDir, "sub");
      const movedSub = path.join(workspaceDir, "sub-moved");
      await mkdir(liveSub, { recursive: true });
      const chunkReached = srv.armChunkHold();
      const pullPromise = xfer({
        nodeId: "node_dirfd",
        direction: "pull",
        localPath: path.join(liveSub, "pinned.bin"),
        remotePath: "/work/pinned.bin",
        overwrite: false,
      });
      await chunkReached;
      // While staged mid-pull, ZERO temp files appear inside the workspace directory (staging is private outside workspace!)
      const privateStageDir = path.join(home, "node-transfer-stage");
      expect(await readdir(liveSub)).toEqual([]);
      expect((await readdir(privateStageDir)).length).toBe(1);
      // Swap workspace/sub -> outsideDir symlink AFTER stage() pinned parent_fd!
      await rename(liveSub, movedSub);
      await symlink(outsideDir, liveSub);
      srv.releaseChunk();
      await pullPromise;

      // File committed strictly into original movedSub inode; outsideDir untouched; private staging clean!
      expect(await readFile(path.join(movedSub, "pinned.bin"), "utf8")).toBe(
        "root-bound-4k-master-bytes",
      );
      expect(await readdir(movedSub)).toEqual(["pinned.bin"]);
      expect(await readdir(outsideDir)).toEqual([]);
      expect(await readdir(privateStageDir)).toEqual([]);

      // 3. Concurrent directory swap mid-pull + checksum failure: private stage cleaned up, workspace & outside untouched!
      srv.setCorrupt(true);
      const liveSub2 = path.join(workspaceDir, "sub2");
      const movedSub2 = path.join(workspaceDir, "sub2-moved");
      await mkdir(liveSub2, { recursive: true });
      await writeFile(path.join(outsideDir, "decoy.txt"), "keep-outside");
      const chunkReached2 = srv.armChunkHold();
      const corruptPullPromise = xfer({
        nodeId: "node_dirfd",
        direction: "pull",
        localPath: path.join(liveSub2, "corrupt.bin"),
        remotePath: "/work/corrupt.bin",
        overwrite: false,
      });
      await chunkReached2;
      await rename(liveSub2, movedSub2);
      await symlink(outsideDir, liveSub2);
      srv.releaseChunk();
      await expect(corruptPullPromise).rejects.toThrow(/SHA-256 mismatch/i);

      // Private staging cleaned up; movedSub2 empty; outsideDir untouched!
      expect(await readdir(movedSub2)).toEqual([]);
      expect(await readdir(privateStageDir)).toEqual([]);
      expect(await readdir(outsideDir)).toEqual(["decoy.txt"]);
      expect(await readFile(path.join(outsideDir, "decoy.txt"), "utf8")).toBe("keep-outside");

      // 4. Root-swap AFTER grant/check boundary: both pull and push remain confined to originally authorized workspace root!
      srv.setCorrupt(false);
      const swapRoot = path.join(tmp, "ws-swap");
      const swapMoved = path.join(tmp, "ws-swap-moved");
      const swapOutside = path.join(tmp, "ws-swap-outside");
      await mkdir(swapRoot, { recursive: true });
      await mkdir(swapOutside, { recursive: true });
      await writeFile(path.join(swapOutside, "shot.bin"), "DECOY-OUTSIDE-BYTES");

      // Authorize at grant boundary BEFORE root swap
      const swapRootIdentity = await captureWorkspaceRootIdentity(swapRoot);
      const confined = await resolveConfinedLocalPath(path.join(swapRoot, "shot.bin"), {
        workspaceCwd: swapRoot,
        workspaceRootIdentity: swapRootIdentity,
        paseoHome: home,
      });
      try {
        // Replace the workspace root itself with a symlink pointing outside after authorization!
        await rename(swapRoot, swapMoved);
        await symlink(swapOutside, swapRoot);

        // Pull stays confined to originally authorized ws-swap-moved inode; ws-swap-outside untouched!
        await reg.transferPull(
          "node_dirfd",
          "/work/shot.bin",
          confined.localPath,
          { hostId: "srv_m5" },
          { overwrite: false, authorizedRoot: confined.authorizedRoot },
        );
        expect(await readFile(path.join(swapMoved, "shot.bin"), "utf8")).toBe(
          "root-bound-4k-master-bytes",
        );
        expect(await readFile(path.join(swapOutside, "shot.bin"), "utf8")).toBe(
          "DECOY-OUTSIDE-BYTES",
        );

        // Push using the same pinned handle reads strictly from ws-swap-moved (NOT decoy in ws-swap-outside)!
        const pushed = await reg.transferPush(
          "node_dirfd",
          confined.localPath,
          "/work/shot.bin",
          { hostId: "srv_m5" },
          { authorizedRoot: confined.authorizedRoot },
        );
        expect(pushed.sha256).toBe(srv.goodSha);
      } finally {
        await confined.authorizedRoot.handle.close().catch(() => {});
      }

      // 5. Public node_transfer entry point with workspace root swapped mid-flight (between authorize/init and stage/commit)
      const liveWs = path.join(tmp, "ws-live-root");
      const liveWsMoved = path.join(tmp, "ws-live-root-moved");
      const liveOutside = path.join(tmp, "ws-live-outside");
      await mkdir(liveWs, { recursive: true });
      await mkdir(liveOutside, { recursive: true });

      const liveHandlers = new Map<
        string,
        { config: PaseoToolConfig; handler: (input: unknown) => Promise<PaseoToolResult> }
      >();
      const liveWsIdentity = await captureWorkspaceRootIdentity(liveWs);
      registerExecutionNodeTools(
        (name, config, handler) => {
          liveHandlers.set(name, { config, handler });
        },
        withFingerprints(reg),
        {
          pinNodeOnFirstUse: pinFromRegistry,
          hostId: "srv_m5",
          paseoHome: home,
          callerAgentId: "agent_live_swap",
          resolveScope: () => ({
            workspaceId: "ws_live",
            workspaceCwd: liveWs,
            workspaceRootIdentity: liveWsIdentity,
            attachedNodeIds: ["node_dirfd"],
          }),
        },
      );
      const initReached = srv.armInitHold();
      const livePull = liveHandlers.get("node_transfer")!.handler({
        nodeId: "node_dirfd",
        direction: "pull",
        localPath: path.join(liveWs, "nested", "live.bin"),
        remotePath: "/work/live.bin",
        overwrite: false,
      });
      await initReached;
      // Swap the ENTIRE workspace root directory while node_transfer is in flight!
      await rename(liveWs, liveWsMoved);
      await symlink(liveOutside, liveWs);
      srv.releaseInit();
      await livePull;

      expect(await readFile(path.join(liveWsMoved, "nested", "live.bin"), "utf8")).toBe(
        "root-bound-4k-master-bytes",
      );
      expect(await readdir(liveOutside)).toEqual([]);
      expect(await readdir(privateStageDir)).toEqual([]);

      // 6. Acquisition-window divergence: if the workspace root directory is replaced BEFORE preflight
      // verifies it from `/`, preflightAuthorizedRootPath refuses (cannot diverge from acquired FD 3)!
      const acqWs = path.join(tmp, "ws-acq");
      const acqReplaced = path.join(tmp, "ws-acq-replaced");
      const acqOther = path.join(tmp, "ws-acq-other");
      await mkdir(acqWs, { recursive: true });
      await mkdir(acqOther, { recursive: true });
      const acqRoot = await openAuthorizedRootHandle(acqWs);
      try {
        // Swap acqWs on disk to a different directory AFTER openAuthorizedRootHandle opened FD 3
        await rename(acqWs, acqReplaced);
        await rename(acqOther, acqWs);
        await expect(preflightAuthorizedRootPath(acqRoot, ["file.bin"])).rejects.toThrow(
          /authorized root changed during acquisition/i,
        );

        // Replace acqWs with a symlink: O_NOFOLLOW walk from `/` rejects symlink traversal
        await rename(acqWs, acqOther);
        await symlink(acqReplaced, acqWs);
        await expect(preflightAuthorizedRootPath(acqRoot, ["file.bin"])).rejects.toThrow(
          /traverses a symbolic link/i,
        );
      } finally {
        await acqRoot.handle.close().catch(() => {});
      }

      // 7. Public paseo-tools catalog node_transfer entry point bound to trusted workspace grant
      // BEFORE transfer starts: ordinary granted workspace works; missing grant identity fails
      // closed; replacing the workspace path with a symlink OR a different real directory BEFORE
      // transfer starts is immediately refused at the public entry point!
      const grantedWs = path.join(tmp, "ws-granted");
      const grantedWsMoved = path.join(tmp, "ws-granted-moved");
      const attackerOutside = path.join(tmp, "ws-granted-outside");
      await mkdir(grantedWs, { recursive: true });
      await mkdir(attackerOutside, { recursive: true });
      await writeFile(path.join(attackerOutside, "stolen.bin"), "ATTACKER-SECRET");

      const grantedIdentity = await captureWorkspaceRootIdentity(grantedWs);
      let currentManaged = {
        id: "agent_granted",
        workspaceId: "ws_granted",
        cwd: grantedWs,
        workspaceRootIdentity: grantedIdentity as
          | Awaited<ReturnType<typeof captureWorkspaceRootIdentity>>
          | undefined,
        config: { attachedNodeIds: ["node_dirfd"] },
      };
      const grantCatalog = createPaseoToolCatalog({
        serverId: "srv_m5",
        paseoHome: home,
        callerAgentId: "agent_granted",
        executionNodes: () => reg,
        agentManager: {
          getAgent: () => currentManaged,
          getPluginTools: () => [],
          pinAttachedNodeOnFirstUse: (
            _agentId: string,
            nodeId: string,
            readFingerprint: () => Promise<string | null>,
          ) => pinFromRegistry(nodeId, readFingerprint),
        } as never,
        agentStorage: {} as never,
        providerSnapshotManager: {} as never,
        logger: pino({ level: "silent" }),
      });
      const grantedXfer = (input: Record<string, unknown>) =>
        grantCatalog.getTool("node_transfer")!.handler(input, {});

      // Missing grant-time workspace identity fails closed
      currentManaged = { ...currentManaged, workspaceRootIdentity: undefined };
      await expect(
        grantedXfer({
          nodeId: "node_dirfd",
          direction: "pull",
          localPath: path.join(grantedWs, "missing-grant.bin"),
          remotePath: "/work/missing-grant.bin",
          overwrite: false,
        }),
      ).rejects.toThrow(/trusted workspace directory identity is unavailable/i);
      currentManaged = { ...currentManaged, workspaceRootIdentity: grantedIdentity };

      // Ordinary granted workspace succeeds for pull and push
      await grantedXfer({
        nodeId: "node_dirfd",
        direction: "pull",
        localPath: path.join(grantedWs, "ok.bin"),
        remotePath: "/work/ok.bin",
        overwrite: false,
      });
      expect(await readFile(path.join(grantedWs, "ok.bin"), "utf8")).toBe(
        "root-bound-4k-master-bytes",
      );
      await grantedXfer({
        nodeId: "node_dirfd",
        direction: "push",
        localPath: path.join(grantedWs, "ok.bin"),
        remotePath: "/work/ok-push.bin",
      });

      // Replace workspace path with a symlink to attackerOutside BEFORE transfer starts -> refused!
      await rename(grantedWs, grantedWsMoved);
      await symlink(attackerOutside, grantedWs);
      await expect(
        grantedXfer({
          nodeId: "node_dirfd",
          direction: "pull",
          localPath: path.join(grantedWs, "evil.bin"),
          remotePath: "/work/evil.bin",
          overwrite: false,
        }),
      ).rejects.toThrow(/no longer denotes the granted directory/i);
      await expect(
        grantedXfer({
          nodeId: "node_dirfd",
          direction: "push",
          localPath: path.join(grantedWs, "stolen.bin"),
          remotePath: "/work/stolen.bin",
        }),
      ).rejects.toThrow(/no longer denotes the granted directory/i);
      expect(await readdir(attackerOutside)).toEqual(["stolen.bin"]);

      // Replace workspace path with a DIFFERENT real directory BEFORE transfer starts -> refused!
      await rm(grantedWs);
      await mkdir(grantedWs, { recursive: true });
      await writeFile(path.join(grantedWs, "other.bin"), "UNGRANTED-DIR-BYTES");
      await expect(
        grantedXfer({
          nodeId: "node_dirfd",
          direction: "pull",
          localPath: path.join(grantedWs, "new.bin"),
          remotePath: "/work/new.bin",
          overwrite: false,
        }),
      ).rejects.toThrow(/no longer denotes the granted directory/i);
      await expect(
        grantedXfer({
          nodeId: "node_dirfd",
          direction: "push",
          localPath: path.join(grantedWs, "other.bin"),
          remotePath: "/work/other.bin",
        }),
      ).rejects.toThrow(/no longer denotes the granted directory/i);
      expect(await readdir(grantedWs)).toEqual(["other.bin"]);
    } finally {
      await srv.close();
    }
  });

  it("rejects malformed transfer metadata, omitted sha256, early EOF, and oversized streams before publishing", async () => {
    const nodeIdentity = generateSelfSignedEcdsaCert("malformed-node");
    const hostIdentity = generateSelfSignedEcdsaCert("malformed-host");
    const validSha = createHash("sha256").update("abcdef").digest("hex");
    let initResponse: Record<string, unknown> = {};
    let chunkBody = Buffer.alloc(0);

    const srv = https.createServer(
      { cert: nodeIdentity.certPem, key: nodeIdentity.keyPem, minVersion: "TLSv1.3" },
      (req, res) => {
        if (req.url === "/v1/transfer/init") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(initResponse));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(chunkBody);
      },
    );
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const { port } = srv.address() as AddressInfo;

    const tmp = await makeTempDir("vorteo-malformed-xfer-");
    const ws = path.join(tmp, "ws");
    const stageRoot = path.join(tmp, "stage");
    await mkdir(ws, { recursive: true });
    const client = new NodeMtlsClient(hostIdentity, stageRoot);
    const target = { endpoint: `127.0.0.1:${port}`, expectedFingerprint: nodeIdentity.fingerprint };
    const dest = path.join(ws, "out.bin");

    try {
      // 1. Omitted sha256
      initResponse = { transferId: "t1", totalBytes: 6 };
      await expect(
        client.pullFile(target, "/work/a", dest, {}, { overwrite: false, authorizedRoot: ws }),
      ).rejects.toThrow(/SHA-256/i);
      expect(await readdir(ws)).toEqual([]);

      // 2. Malformed sha256
      initResponse = { transferId: "t2", totalBytes: 6, sha256: "not-a-valid-sha" };
      await expect(
        client.pullFile(target, "/work/a", dest, {}, { overwrite: false, authorizedRoot: ws }),
      ).rejects.toThrow(/SHA-256/i);
      expect(await readdir(ws)).toEqual([]);

      // 3. Invalid negative totalBytes
      initResponse = { transferId: "t3", totalBytes: -5, sha256: validSha };
      await expect(
        client.pullFile(target, "/work/a", dest, {}, { overwrite: false, authorizedRoot: ws }),
      ).rejects.toThrow(/totalBytes/i);
      expect(await readdir(ws)).toEqual([]);

      // 4. Early EOF (0-byte chunk before declared totalBytes)
      initResponse = { transferId: "t4", totalBytes: 6, sha256: validSha };
      chunkBody = Buffer.alloc(0);
      await expect(
        client.pullFile(target, "/work/a", dest, {}, { overwrite: false, authorizedRoot: ws }),
      ).rejects.toThrow(/terminated early/i);
      expect(await readdir(ws)).toEqual([]);
      expect(await readdir(stageRoot)).toEqual([]);

      // 5. Oversized stream (chunk exceeds declared totalBytes)
      initResponse = { transferId: "t5", totalBytes: 6, sha256: validSha };
      chunkBody = Buffer.from("0123456789", "utf8");
      await expect(
        client.pullFile(target, "/work/a", dest, {}, { overwrite: false, authorizedRoot: ws }),
      ).rejects.toThrow(/exceeded declared totalBytes/i);
      expect(await readdir(ws)).toEqual([]);
      expect(await readdir(stageRoot)).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("a transfer whose helper closed its input rejects without an uncaught exception", async () => {
    const root = await makeTempDir("vorteo-closed-input-");
    await writeFile(path.join(root, "ok.txt"), "abc");
    const helper = path.join(root, "helper.sh");
    await writeFile(
      helper,
      `#!/bin/sh\nexec 0<&-\necho '{"ok":true,"size":3,"sha256":"x"}'\nexec sleep 5\n`,
      { mode: 0o755 },
    );
    const uncaught: Error[] = [];
    const record = (error: Error) => uncaught.push(error);
    process.on("uncaughtException", record);
    try {
      const session = await openRootPushSession(root, path.join(root, "ok.txt"), {
        pythonExecutable: helper,
      });
      await expect(session.readChunk(0, 3)).rejects.toThrow("EPIPE");
      await session.close();
      await new Promise((resolve) => setImmediate(resolve));
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", record);
    }
  });

  it("M8: parseNodeTarget handles IPv4, hostname, default port, and bracketed IPv6 endpoints", () => {
    expect(parseNodeTarget("[fd7a:115c:a1e0::1]:9443")).toEqual({
      host: "fd7a:115c:a1e0::1",
      port: 9443,
    });
    expect(parseNodeTarget("[fd7a:115c:a1e0::1]")).toEqual({
      host: "fd7a:115c:a1e0::1",
      port: 9443,
    });
    expect(parseNodeTarget("https://[fd7a:115c:a1e0::1]:8443/v1/status")).toEqual({
      host: "fd7a:115c:a1e0::1",
      port: 8443,
    });
    expect(parseNodeTarget("100.64.0.10:9444")).toEqual({
      host: "100.64.0.10",
      port: 9444,
    });
    expect(parseNodeTarget("studio.tailnet.ts.net")).toEqual({
      host: "studio.tailnet.ts.net",
      port: 9443,
    });
    expect(parseNodeTarget("https://studio.tailnet.ts.net:443/")).toEqual({
      host: "studio.tailnet.ts.net",
      port: 443,
    });
  });

  it("M8: loadOrCreateHostNodeIdentity rethrows non-ENOENT errors without overwriting existing host.crt/host.key", async () => {
    const home = await makeTempDir("vorteo-identity-m8-");
    const initial = await loadOrCreateHostNodeIdentity(home, "srv_test");
    const certPath = path.join(home, "node-identity", "host.crt");
    const keyPath = path.join(home, "node-identity", "host.key");

    // Simulate EACCES by removing read permission on host.key
    await chmod(keyPath, 0o000);
    try {
      // Only assert EACCES if not running as root (root bypasses chmod 000)
      if (process.getuid?.() !== 0) {
        await expect(loadOrCreateHostNodeIdentity(home, "srv_test")).rejects.toMatchObject({
          code: "EACCES",
        });
      }
    } finally {
      await chmod(keyPath, 0o600);
    }

    // Existing identity must remain completely untouched
    expect(await readFile(certPath, "utf8")).toBe(initial.certPem);
    expect(await readFile(keyPath, "utf8")).toBe(initial.keyPem);

    // Also verify corrupt PEM (non-ENOENT error) is rethrown instead of overwriting
    await writeFile(certPath, "NOT A VALID PEM");
    await expect(loadOrCreateHostNodeIdentity(home, "srv_test")).rejects.toThrow();
    expect(await readFile(certPath, "utf8")).toBe("NOT A VALID PEM");
  });

  it("M2 & H1: validates nodeId format in protocol schema and rejects outbound nodes without inbound endpoint", async () => {
    const certPem = generateSelfSignedEcdsaCert("valid-node").certPem;

    expect(
      NodeRegisterInputSchema.safeParse({
        nodeId: "mac-studio_01.prod",
        label: "Mac Studio",
        endpoint: "100.64.0.2:9443",
        nodeCertPem: certPem,
      }).success,
    ).toBe(true);

    for (const badId of ["../escape", "node/a", "node:1", ".leadingdot", "-leadingdash", "a b"]) {
      expect(
        NodeRegisterInputSchema.safeParse({
          nodeId: badId,
          label: "Bad",
          endpoint: "100.64.0.2:9443",
          nodeCertPem: certPem,
        }).success,
      ).toBe(false);
    }

    const home = await makeTempDir("vorteo-registry-h1-");
    const registry = new ExecutionNodeRegistry(home, {
      serverId: "srv_m5",
      label: "M5 Host",
    });

    await expect(
      registry.registerNode({
        nodeId: "../escape",
        label: "Bad ID",
        endpoint: "100.64.0.2:9443",
        nodeCertPem: certPem,
      }),
    ).rejects.toThrow(/Invalid nodeId/i);

    await expect(
      registry.registerNode({
        nodeId: "node_outbound_only",
        label: "Outbound Only",
        endpoint: "",
        direction: "outbound",
        nodeCertPem: certPem,
      }),
    ).rejects.toThrow(/Cycle 1.*Tailscale inbound mTLS|inbound Tailscale mTLS/i);
  });

  it("renaming a node is owner work that changes its name only, never its id or pinned fingerprint", async () => {
    expect(requiredPermissionForInbound("nodes.rename.request")).toBe("tunnel.manage");
    // The request has no field that could carry a new id or certificate.
    expect(Object.keys(NodesRenameRequestSchema.shape).sort()).toEqual([
      "label",
      "nodeId",
      "requestId",
      "type",
    ]);

    const home = await makeTempDir("vorteo-registry-rename-");
    const registry = new ExecutionNodeRegistry(home, { serverId: "srv_home", label: "Home" });
    // Nothing listens on this port: the node is offline, and renaming still works.
    const linked = await registry.registerNode({
      nodeId: "nexus",
      label: "Nexus",
      endpoint: "127.0.0.1:1",
      nodeCertPem: generateSelfSignedEcdsaCert("rename-node").certPem,
    });

    const renamed = await registry.renameNode("nexus", "  Studio  ");
    expect(renamed).toMatchObject({
      nodeId: "nexus",
      label: "Studio",
      fingerprint: linked.fingerprint,
      endpoint: linked.endpoint,
    });
    await expect(registry.renameNode("nexus", "   ")).rejects.toThrow(/node name/i);
    await expect(registry.renameNode("missing", "Other")).rejects.toThrow(/Unknown execution node/);

    // The new name is saved, with the same identity, for the next start of the Host.
    const reopened = new ExecutionNodeRegistry(home, { serverId: "srv_home", label: "Home" });
    expect(await reopened.getNode("nexus")).toMatchObject({
      label: "Studio",
      fingerprint: linked.fingerprint,
    });
  });

  it("H3: syncs audit backlogs exceeding 500 events across multiple pages", async () => {
    const nodeIdentity = generateSelfSignedEcdsaCert("paged-node");
    const totalEvents = 510;
    const allReceipts: WireAuditReceipt[] = [];
    let prev = "";
    for (let seq = 1; seq <= totalEvents; seq++) {
      const rc = makeSignedReceipt(
        nodeIdentity,
        seq,
        prev,
        `179720000012345${String(seq).padStart(4, "0")}`,
      );
      prev = computeAuditReceiptId(canonicalReceiptJson(rc));
      allReceipts.push(rc);
    }

    const paged = await startPagedAuditServer(nodeIdentity, allReceipts, prev);

    try {
      const home = await makeTempDir("vorteo-registry-pages-");
      const registry = new ExecutionNodeRegistry(home, {
        serverId: "srv_m5",
        label: "M5 Host",
      });
      await registry.registerNode({
        nodeId: "node_paged",
        label: "Paged Node",
        endpoint: `127.0.0.1:${paged.port}`,
        nodeCertPem: nodeIdentity.certPem,
      });

      const audit = await registry.syncAndListAudit("node_paged", 20);
      expect(audit.verified).toBe(true);
      expect(audit.error).toBeNull();
      expect(audit.headSeq).toBe(totalEvents);
      expect(paged.getPageRequests()).toBeGreaterThanOrEqual(2);
    } finally {
      await paged.close();
    }
  });

  it("scopes witness audit logs by certificate fingerprint so re-linking a fresh worker under a reused ID preserves history and verifies cleanly", async () => {
    const firstKey = generateSelfSignedEcdsaCert("reused-worker-v1");
    const secondKey = generateSelfSignedEcdsaCert("reused-worker-v2");
    const rc1 = makeSignedReceipt(firstKey, 1, "", "1797226600000000001");
    const rc2 = makeSignedReceipt(secondKey, 1, "", "1797226600000000002");
    const srv1 = await startPagedAuditServer(
      firstKey,
      [rc1],
      computeAuditReceiptId(canonicalReceiptJson(rc1)),
    );
    const srv2 = await startPagedAuditServer(
      secondKey,
      [rc2],
      computeAuditReceiptId(canonicalReceiptJson(rc2)),
    );

    try {
      const home = await makeTempDir("vorteo-witness-relink-");
      const registry = new ExecutionNodeRegistry(home, {
        serverId: "srv_home",
        label: "Home",
      });

      await registry.registerNode({
        nodeId: "mac-studio",
        label: "Mac Studio",
        endpoint: `127.0.0.1:${srv1.port}`,
        nodeCertPem: firstKey.certPem,
      });
      const firstAudit = await registry.syncAndListAudit("mac-studio", 20);
      expect(firstAudit.verified).toBe(true);
      expect(firstAudit.headSeq).toBe(1);

      // Remove and re-register a freshly initialized worker under the same ID
      await registry.removeNode("mac-studio");
      await registry.registerNode({
        nodeId: "mac-studio",
        label: "Mac Studio",
        endpoint: `127.0.0.1:${srv2.port}`,
        nodeCertPem: secondKey.certPem,
      });
      const secondAudit = await registry.syncAndListAudit("mac-studio", 20);
      expect(secondAudit.verified).toBe(true);
      expect(secondAudit.error).toBeNull();
      expect(secondAudit.headSeq).toBe(1);

      // Both historical and current witness logs remain intact on disk
      const auditFiles = (await readdir(path.join(home, "node-audit"))).filter((f) =>
        f.endsWith(".jsonl"),
      );
      expect(auditFiles.length).toBe(2);

      // F5: Re-linking the SAME machine (same cert fingerprint) succeeds in place
      const warn = vi.fn();
      const guardedRegistry = new ExecutionNodeRegistry(
        home,
        { serverId: "srv_home", label: "Home" },
        { warn },
      );
      await guardedRegistry.registerNode({
        nodeId: "mac-studio",
        label: "Mac Studio Renamed",
        endpoint: `127.0.0.1:${srv2.port}`,
        nodeCertPem: secondKey.certPem,
      });
      expect(warn).not.toHaveBeenCalled();

      // F5: Replacing an existing nodeId with a DIFFERENT certificate is refused unless replaceExisting=true
      await expect(
        guardedRegistry.registerNode({
          nodeId: "mac-studio",
          label: "Impostor",
          endpoint: `127.0.0.1:${srv1.port}`,
          nodeCertPem: firstKey.certPem,
        }),
      ).rejects.toThrow(/already registered with a different certificate fingerprint/i);

      // Explicit replaceExisting succeeds and logs old/new fingerprint prefixes
      await guardedRegistry.registerNode({
        nodeId: "mac-studio",
        label: "Mac Studio Replaced",
        endpoint: `127.0.0.1:${srv1.port}`,
        nodeCertPem: firstKey.certPem,
        replaceExisting: true,
      });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          nodeId: "mac-studio",
          previousFingerprintPrefix: expect.any(String),
          newFingerprintPrefix: expect.any(String),
        }),
        expect.stringMatching(/replacing existing node certificate/i),
      );
    } finally {
      await srv1.close();
      await srv2.close();
    }
  });

  it("refuses node_transfer access to ~/.gemini and managed antigravity-accounts directories", async () => {
    const sandbox = await makeTempDir("vorteo-node-gemini-deny-");
    const paseoHome = path.join(sandbox, "paseo-home");
    const managedFile = path.join(
      paseoHome,
      "antigravity-accounts",
      "antigravity-account-00000000-0000-4000-8000-000000000001",
      "state.json",
    );
    await mkdir(path.dirname(managedFile), { recursive: true });
    await writeFile(managedFile, "{}", { mode: 0o600 });

    const rootIdentity = await captureWorkspaceRootIdentity(sandbox);
    await expect(
      resolveConfinedLocalPath(managedFile, {
        workspaceCwd: sandbox,
        workspaceRootIdentity: rootIdentity,
        paseoHome,
      }),
    ).rejects.toThrow(/protected Host directory/i);

    const managedToken = path.join(
      paseoHome,
      "antigravity-accounts",
      "antigravity-account-00000000-0000-4000-8000-000000000001",
      ".gemini",
      "antigravity-cli",
      "antigravity-oauth-token",
    );
    await mkdir(path.dirname(managedToken), { recursive: true });
    await writeFile(managedToken, '{"token":{"access_token":"synthetic-access-fake"}}', {
      mode: 0o600,
    });
    await expect(
      resolveConfinedLocalPath(managedToken, {
        workspaceCwd: sandbox,
        workspaceRootIdentity: rootIdentity,
        paseoHome,
      }),
    ).rejects.toThrow(/protected/i);

    const geminiTarget = path.join(
      sandbox,
      ".gemini",
      "antigravity-cli",
      "antigravity-oauth-token",
    );
    await mkdir(path.dirname(geminiTarget), { recursive: true });
    await writeFile(geminiTarget, '{"token":{"access_token":"synthetic-access-fake"}}', {
      mode: 0o600,
    });
    await expect(
      resolveConfinedLocalPath(geminiTarget, {
        workspaceCwd: sandbox,
        workspaceRootIdentity: rootIdentity,
        paseoHome,
      }),
    ).rejects.toThrow(/protected \.gemini path/i);
  });

  it("only follows an exact newer same-channel pin on an idle, opted-in Node", () => {
    const status = {
      version: "26.12.15-beta.9",
      channel: "beta",
      os: "darwin",
      followHostRelease: true,
      draining: false,
      telemetry: { activeJobs: 0, queuedJobs: 0 },
    };
    const pin = "26.12.15-beta.17";
    expect(pinnedUpdate(status, pin)).toEqual({
      tag: "node-" + pin,
      channel: "beta",
      followHostRelease: true,
      dryRun: false,
    });
    expect(pinnedUpdate({ ...status, os: "linux" }, pin)?.dryRun).toBe(true);
    expect(pinnedUpdate({ ...status, followHostRelease: undefined }, pin)).toBeNull();
    expect(
      pinnedUpdate({ ...status, telemetry: { activeJobs: 0, queuedJobs: 1 } }, pin),
    ).toBeNull();
    for (const other of [null, "latest", status.version, "26.12.14-beta.22", "26.12.16.42"]) {
      expect(pinnedUpdate(status, other)).toBeNull();
    }
  });

  it("a busy Node waits, is then asked to drain once, and an idle one is asked with growing gaps", () => {
    const pin = "26.12.24-beta.27";
    const minute = 60_000;
    const idle = {
      version: "26.12.24-beta.26",
      channel: "beta",
      os: "darwin",
      followHostRelease: true,
      draining: false,
      telemetry: { activeJobs: 0, queuedJobs: 0 },
    };
    const busy = { ...idle, telemetry: { activeJobs: 1, queuedJobs: 2 } };

    const first = planHostUpdate(busy, pin, undefined, 0);
    expect(first.request).toBeNull();
    expect(describeHostUpdate(busy, first.record)).toMatchObject({
      version: pin,
      state: "waiting_for_jobs",
    });
    // What was saved before a Host restart still counts towards the wait.
    const saved = JSON.parse(JSON.stringify(first.record));
    const drain = planHostUpdate(busy, pin, saved, 31 * minute);
    expect(drain.request).toMatchObject({ followHostRelease: true, drainSeconds: 900 });
    expect(planHostUpdate(busy, pin, drain.record, 60 * minute).request).toBeNull();

    const attempt = planHostUpdate(idle, pin, drain.record, 61 * minute);
    expect(attempt.request).not.toHaveProperty("drainSeconds");
    expect(planHostUpdate(idle, pin, attempt.record, 62 * minute).request).toBeNull();
    const second = planHostUpdate(idle, pin, attempt.record, 77 * minute);
    expect(second.request).not.toBeNull();
    expect(planHostUpdate(idle, pin, second.record, 93 * minute).request).toBeNull();

    // Another Host may already have moved it further: never back.
    const ahead = { ...idle, version: "26.12.24-beta.28" };
    expect(planHostUpdate(ahead, pin, second.record, 999 * minute)).toEqual({
      record: undefined,
      request: null,
    });
    expect(describeHostUpdate(ahead, second.record)).toBeUndefined();
  });

  it("heartbeat tick skips empty home without creating identity and pings registered nodes cleanly", async () => {
    const emptyHome = await makeTempDir("vorteo-heartbeat-empty-");
    const emptyReg = new ExecutionNodeRegistry(emptyHome, {
      serverId: "srv_empty",
      label: "Empty",
    });
    await emptyReg.runHeartbeatTick();
    emptyReg.close();
    expect(await readdir(emptyHome)).toEqual([]);

    const nodeKey = generateSelfSignedEcdsaCert("heartbeat-node");
    const srv = await startPagedAuditServer(nodeKey, [], "");
    try {
      const home = await makeTempDir("vorteo-heartbeat-active-");
      const registry = new ExecutionNodeRegistry(home, {
        serverId: "srv_home",
        label: "Home",
      });
      await registry.registerNode({
        nodeId: "heartbeat-node",
        label: "Heartbeat Node",
        endpoint: `127.0.0.1:${srv.port}`,
        nodeCertPem: nodeKey.certPem,
      });
      const before = (await registry.getNode("heartbeat-node"))?.lastSeenAt;
      await new Promise((r) => setTimeout(r, 25));
      await registry.runHeartbeatTick();
      const after = (await registry.getNode("heartbeat-node"))?.lastSeenAt;
      expect(after).toBeTruthy();
      expect(after).not.toBe(before);
      expect((await registry.getNode("heartbeat-node"))?.power).toEqual({
        source: "ac",
        chargeState: "not_charging",
        batteryPercent: 85,
        batteryPaused: false,
      });
      expect((await registry.getNode("heartbeat-node"))?.shellStart?.warning).toBe("slow");
      // One missed heartbeat is not an outage; the second marks the node unreachable.
      await srv.close();
      await registry.runHeartbeatTick();
      expect((await registry.getNode("heartbeat-node"))?.error ?? null).toBeNull();
      await registry.runHeartbeatTick();
      expect((await registry.getNode("heartbeat-node"))?.error).toBeTruthy();
      expect((await registry.getNode("heartbeat-node"))?.power).toBeUndefined();
      // The node comes back and a manual Refresh reaches it: the heartbeat's backoff is reset,
      // so a death straight afterwards is seen on the next two ticks, not minutes later.
      const back = await startPagedAuditServer(nodeKey, [], "", srv.port);
      await registry.refreshNodes("heartbeat-node");
      expect((await registry.getNode("heartbeat-node"))?.error ?? null).toBeNull();
      await back.close();
      await registry.runHeartbeatTick();
      await registry.runHeartbeatTick();
      expect((await registry.getNode("heartbeat-node"))?.error).toBeTruthy();
      registry.close();
    } finally {
      await srv.close();
    }
  });
});
