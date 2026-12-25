import { realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { NodeSummary } from "@getpaseo/protocol/nodes";
import { z } from "zod";
import { ensureValidJson } from "../json-utils.js";
import type { PaseoToolConfig, PaseoToolResult } from "../agent/tools/types.js";
import {
  computeRelativeSegmentsInRoot,
  openAuthorizedRootHandle,
  preflightAuthorizedRootPath,
  type AuthorizedRootHandle,
  type DeniedDirectoryIdentity,
  type WorkspaceRootIdentity,
} from "./client.js";
import type { ExecutionNodeRegistry } from "./registry.js";

function expandTildePath(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export type RegisterNodeToolFn = (
  name: string,
  config: PaseoToolConfig,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (input: any) => Promise<PaseoToolResult>,
) => void;

export interface ExecutionNodeToolScope {
  hostId: string;
  paseoHome?: string;
  callerAgentId?: string;
  resolveScope?: () => {
    workspaceId?: string;
    workspaceCwd?: string;
    workspaceRootIdentity?: WorkspaceRootIdentity;
    attachedNodeIds?: string[];
    attachedNodeFingerprints?: Record<string, string>;
    primaryNodeId?: string;
  };
  /**
   * Pins an attached Node that has no certificate pin yet, on its first use, and returns the
   * pin. It must store the pin durably before it resolves, give concurrent first calls the same
   * pin, and reject when the Node cannot be pinned (not attached, not registered, or a parent
   * thread does not have it). Without it, an unpinned attachment is refused.
   */
  pinNodeOnFirstUse?: (
    nodeId: string,
    readFingerprint: () => Promise<string | null>,
  ) => Promise<string>;
}

function isSameOrDescendant(targetPath: string, rootPath: string): boolean {
  const normalizedRoot = path.resolve(rootPath);
  const normalizedTarget = path.resolve(targetPath);
  if (normalizedTarget === normalizedRoot) return true;
  const prefix = normalizedRoot.endsWith(path.sep)
    ? normalizedRoot
    : `${normalizedRoot}${path.sep}`;
  return normalizedTarget.startsWith(prefix);
}

async function resolveExistingRoot(dirPath: string): Promise<string> {
  try {
    return await realpath(dirPath);
  } catch {
    return path.resolve(dirPath);
  }
}

async function assertNotDeniedSensitivePath(
  candidatePath: string,
  originalPath: string,
  paseoHome?: string,
): Promise<void> {
  const segments = candidatePath.split(path.sep);
  if (segments.includes(".ssh")) {
    throw new Error(
      `node_transfer refused: localPath "${originalPath}" targets a protected .ssh path`,
    );
  }
  if (segments.includes(".gemini")) {
    throw new Error(
      `node_transfer refused: localPath "${originalPath}" targets a protected .gemini path`,
    );
  }
  const home = os.homedir();
  const deniedRoots = [
    path.join(home, ".ssh"),
    path.join(home, ".paseo"),
    path.join(home, ".gemini"),
  ];
  if (paseoHome?.trim()) {
    deniedRoots.push(path.resolve(paseoHome));
  }
  for (const denied of deniedRoots) {
    const realDenied = await resolveExistingRoot(denied);
    if (isSameOrDescendant(candidatePath, realDenied)) {
      throw new Error(
        `node_transfer refused: localPath "${originalPath}" targets a protected Host directory`,
      );
    }
  }
}

async function collectDeniedDirectoryIdentities(
  paseoHome?: string,
): Promise<DeniedDirectoryIdentity[]> {
  const home = os.homedir();
  const candidates = [
    path.join(home, ".ssh"),
    path.join(home, ".paseo"),
    path.join(home, ".gemini"),
  ];
  if (paseoHome?.trim()) {
    candidates.push(path.resolve(paseoHome));
  }
  const out: DeniedDirectoryIdentity[] = [];
  for (const dir of candidates) {
    try {
      const st = await stat(dir);
      out.push({ dev: Number(st.dev), ino: Number(st.ino) });
    } catch {
      // directory does not exist on this host
    }
  }
  return out;
}

export async function resolveConfinedLocalPath(
  localPath: string,
  options: {
    workspaceCwd?: string;
    workspaceRootIdentity?: WorkspaceRootIdentity;
    callerAgentId?: string;
    paseoHome?: string;
  },
): Promise<{ localPath: string; authorizedRoot: AuthorizedRootHandle }> {
  const expanded = expandTildePath(localPath);
  if (!expanded) {
    throw new Error("node_transfer refused: localPath cannot be empty");
  }
  const workspaceCwd = options.workspaceCwd?.trim();
  if (!workspaceCwd) {
    throw new Error("node_transfer refused: caller workspace directory is unavailable");
  }
  if (!options.workspaceRootIdentity) {
    throw new Error("node_transfer refused: trusted workspace directory identity is unavailable");
  }
  const deniedIdentities = await collectDeniedDirectoryIdentities(options.paseoHome);
  // Acquire the workspace directory handle with O_NOFOLLOW (without calling realpath on a
  // mutable path) and verify its (dev, ino) matches the trusted identity captured at grant time.
  const authorizedRoot = await openAuthorizedRootHandle(
    path.resolve(workspaceCwd),
    deniedIdentities,
    options.workspaceRootIdentity,
  );
  try {
    const candidate = !path.isAbsolute(expanded)
      ? path.resolve(authorizedRoot.realRoot, expanded)
      : path.resolve(expanded);

    // Reject explicit sensitive Host directories before segment computation for clear errors.
    await assertNotDeniedSensitivePath(candidate, localPath, options.paseoHome);

    const segments = computeRelativeSegmentsInRoot(
      candidate,
      workspaceCwd,
      authorizedRoot.realRoot,
    );
    const finalPath = path.join(authorizedRoot.realRoot, ...segments);
    await assertNotDeniedSensitivePath(finalPath, localPath, options.paseoHome);

    // Verify acquisition from `/` with O_NOFOLLOW against canonicalPath and evaluate path policy on FD 3.
    await preflightAuthorizedRootPath(authorizedRoot, segments);

    return { localPath: finalPath, authorizedRoot };
  } catch (err) {
    await authorizedRoot.handle.close().catch(() => {});
    throw err;
  }
}

async function resolveStatusNodes(
  registry: ExecutionNodeRegistry,
  input: { nodeId?: string; refresh?: boolean },
  attached: readonly string[],
): Promise<NodeSummary[]> {
  if (attached.length === 0) {
    return [];
  }
  if (input.refresh) {
    if (input.nodeId) return registry.refreshNodes(input.nodeId);
    return registry.refreshNodesByIds(attached);
  }
  if (input.nodeId) {
    const one = await registry.getNode(input.nodeId);
    return one ? [one] : [];
  }
  const all = await registry.listNodes();
  return all.filter((n) => attached.includes(n.nodeId));
}

/**
 * An attached Node is used only against a certificate pin. Most attachments are pinned when they
 * are made. One with no pin (a thread from before pinning) is pinned here on its first use, to
 * the certificate the registry holds now, and that pin is enforced on this and every later call.
 * Having no pin is never permission: where a pin cannot be taken the call is refused.
 */
async function verifyPinnedFingerprint(
  registry: ExecutionNodeRegistry,
  nodeId: string,
  expectedFingerprints: Record<string, string> | undefined,
  pinOnFirstUse: ExecutionNodeToolScope["pinNodeOnFirstUse"],
): Promise<void> {
  const readFingerprint = async () => (await registry.getNode(nodeId))?.fingerprint || null;
  let expected = expectedFingerprints?.[nodeId];
  if (!expected) {
    if (!pinOnFirstUse) {
      throw new Error(
        `Node "${nodeId}" has no certificate pin on this thread and none can be taken here; re-attach it from the profile menu.`,
      );
    }
    expected = await pinOnFirstUse(nodeId, readFingerprint);
  }
  const live = await readFingerprint();
  if (!live) {
    throw new Error(
      `Node "${nodeId}" is not registered on this Host, so its certificate cannot be checked.`,
    );
  }
  if (live !== expected) {
    throw new Error(
      `Node "${nodeId}" certificate fingerprint changed since attachment (expected ${expected.slice(0, 12)}, got ${live.slice(0, 12)}); re-attach this node to authorize the replacement machine.`,
    );
  }
}

export function registerExecutionNodeTools(
  registerTool: RegisterNodeToolFn,
  registry: ExecutionNodeRegistry,
  scope: ExecutionNodeToolScope,
): void {
  const startedJobsByNode = new Map<string, Set<string>>();

  const getAttachedNodeIds = (): string[] => {
    const current = scope.resolveScope?.();
    if (!Array.isArray(current?.attachedNodeIds)) {
      return [];
    }
    return current.attachedNodeIds.filter((id) => id.trim().length > 0);
  };

  const assertAllowedNode = async (nodeId: string): Promise<void> => {
    const attached = getAttachedNodeIds();
    if (!attached.includes(nodeId)) {
      const detail =
        attached.length > 0 ? `attached: ${attached.join(", ")}` : "no execution nodes attached";
      throw new Error(`Node "${nodeId}" is not attached to this workspace/thread (${detail})`);
    }
    const current = scope.resolveScope?.();
    await verifyPinnedFingerprint(
      registry,
      nodeId,
      current?.attachedNodeFingerprints,
      scope.pinNodeOnFirstUse,
    );
  };

  const buildAttribution = (requestId?: string) => {
    const current = scope.resolveScope?.();
    return {
      hostId: scope.hostId,
      workspaceId: current?.workspaceId,
      agentId: scope.callerAgentId,
      threadId: scope.callerAgentId,
      requestId,
    };
  };

  registerTool(
    "node_status",
    {
      title: "Execution node status",
      description:
        "Inspect linked Execution Nodes (vorteo-node daemons): online status, OS/arch, live CPU load, free/reserved RAM, GPU, disk space, installed toolchains, queue depth, power and DRF fair-share standing. Refresh before reporting power. Read power.source separately from power.chargeState. AC with not_charging can mean a charge limit. Only power.batteryPaused confirms a battery pause. Missing power means unknown. shellStart.warning names start-up files that slow every command.",
      inputSchema: {
        nodeId: z
          .string()
          .optional()
          .describe("Optional single nodeId to query; omit to list all allowed nodes."),
        refresh: z
          .boolean()
          .optional()
          .describe("When true, polls live telemetry from the node(s) before returning."),
      },
    },
    async (input: { nodeId?: string; refresh?: boolean }) => {
      if (input.nodeId) await assertAllowedNode(input.nodeId);
      const attached = getAttachedNodeIds();
      const usable: string[] = [];
      const refusedNodes: { nodeId: string; reason: string }[] = [];
      for (const nodeId of input.nodeId ? [input.nodeId] : attached) {
        try {
          if (!input.nodeId) await assertAllowedNode(nodeId);
          usable.push(nodeId);
        } catch (error) {
          refusedNodes.push({
            nodeId,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const current = scope.resolveScope?.();
      const rawNodes = await resolveStatusNodes(registry, input, usable);
      const nodes = rawNodes.filter((n) => usable.includes(n.nodeId));
      const primaryNodeId =
        current?.primaryNodeId && attached.includes(current.primaryNodeId)
          ? current.primaryNodeId
          : null;
      return {
        content: [],
        structuredContent: ensureValidJson({
          primaryNodeId,
          attachedNodeIds: attached,
          ...(refusedNodes.length ? { refusedNodes } : {}),
          nodes,
        }),
      };
    },
  );

  registerTool(
    "node_exec",
    {
      title: "Run command on execution node",
      description:
        "Start, wait on (bounded <=50s with incremental logs), list, or cancel managed shell/program jobs on a linked Execution Node with DRF fair-share priority and memory admission.",
      inputSchema: {
        nodeId: z.string().describe("Target Execution Node ID from node_status."),
        action: z.enum(["start", "wait", "list", "cancel"]).describe("Job operation to perform."),
        title: z
          .string()
          .optional()
          .describe(
            'Short name for the job, shown to the node\'s owner (for action=start). Always set it. Under five words, like "Build iOS app" or "Run server tests".',
          ),
        command: z.string().optional().describe("Shell command to run (for action=start)."),
        argv: z
          .array(z.string())
          .optional()
          .describe("Direct executable argv without shell (for action=start)."),
        cwd: z
          .string()
          .optional()
          .describe("Working directory on the node (defaults to granted root)."),
        env: z.record(z.string(), z.string()).optional().describe("Extra environment variables."),
        memoryMiB: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Declared memory budget in MiB."),
        priority: z
          .enum(["urgent", "normal", "background"])
          .optional()
          .describe("Fair-share priority class (2x / 1x / 0.5x)."),
        localRank: z
          .number()
          .int()
          .optional()
          .describe("Reorders only your own tenant queue (lower runs first)."),
        restartable: z
          .boolean()
          .optional()
          .describe("Whether this job can safely be requeued if memory is reclaimed."),
        idempotencyKey: z
          .string()
          .optional()
          .describe("Stable key to deduplicate retries on action=start."),
        timeoutSec: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Job timeout (start) or poll wait <=50s (wait)."),
        jobId: z.string().optional().describe("Job ID (required for wait and cancel)."),
        logOffset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Byte offset for incremental log reads (wait)."),
      },
    },
    async (input: {
      nodeId: string;
      action: "start" | "wait" | "list" | "cancel";
      title?: string;
      command?: string;
      argv?: string[];
      cwd?: string;
      env?: Record<string, string>;
      memoryMiB?: number;
      priority?: "urgent" | "normal" | "background";
      localRank?: number;
      restartable?: boolean;
      idempotencyKey?: string;
      timeoutSec?: number;
      jobId?: string;
      logOffset?: number;
    }) => {
      if (input.action === "cancel") {
        if (!input.jobId) throw new Error("jobId is required for action=cancel");
        const attached = getAttachedNodeIds();
        if (attached.includes(input.nodeId)) {
          await assertAllowedNode(input.nodeId);
        } else if (!startedJobsByNode.get(input.nodeId)?.has(input.jobId)) {
          // Only jobs started in this process registration may be cancelled after detach;
          // after a daemon restart, a detached node's job must be cancelled by the owner.
          await assertAllowedNode(input.nodeId);
        }
        const data = await registry.execCancel(input.nodeId, input.jobId);
        return { content: [], structuredContent: ensureValidJson(data) };
      }

      await assertAllowedNode(input.nodeId);
      let data: unknown;
      if (input.action === "start") {
        data = await registry.execStart(input.nodeId, {
          attribution: buildAttribution(input.idempotencyKey),
          idempotencyKey: input.idempotencyKey,
          title: input.title?.trim() || undefined,
          command: input.command,
          argv: input.argv,
          cwd: input.cwd,
          env: input.env,
          memoryMiB: input.memoryMiB,
          priority: input.priority ?? "normal",
          localRank: input.localRank,
          restartable: input.restartable,
          timeoutSec: input.timeoutSec,
        });
        const jobId =
          data && typeof data === "object" && "jobId" in data && typeof data.jobId === "string"
            ? data.jobId
            : null;
        if (jobId) {
          let set = startedJobsByNode.get(input.nodeId);
          if (!set) {
            set = new Set<string>();
            startedJobsByNode.set(input.nodeId, set);
          }
          set.add(jobId);
        }
      } else if (input.action === "wait") {
        if (!input.jobId) throw new Error("jobId is required for action=wait");
        data = await registry.execWait(input.nodeId, {
          jobId: input.jobId,
          logOffset: input.logOffset ?? 0,
          timeoutSec: Math.min(50, input.timeoutSec ?? 30),
        });
      } else {
        data = await registry.execList(input.nodeId);
      }
      return { content: [], structuredContent: ensureValidJson(data) };
    },
  );

  registerTool(
    "node_fs",
    {
      title: "Scoped remote filesystem on execution node",
      description:
        "List, stat, read, write, edit, glob, search, mkdir, or delete files on a linked Execution Node within its locally granted profile boundary.",
      inputSchema: {
        nodeId: z.string().describe("Target Execution Node ID from node_status."),
        action: z.enum([
          "list",
          "stat",
          "read",
          "write",
          "edit",
          "glob",
          "search",
          "mkdir",
          "delete",
        ]),
        path: z.string().describe("Absolute or node-default-root-relative path on the node."),
        content: z.string().optional().describe("File content (action=write)."),
        oldText: z.string().optional().describe("Exact text to replace (action=edit)."),
        newText: z.string().optional().describe("Replacement text (action=edit)."),
        replaceAll: z.boolean().optional().describe("Replace all matches (action=edit)."),
        pattern: z.string().optional().describe("Glob filename pattern (action=glob)."),
        query: z.string().optional().describe("Case-insensitive substring query (action=search)."),
        startLine: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("1-based start line (action=read)."),
        endLine: z.number().int().positive().optional().describe("1-based end line (action=read)."),
        maxEntries: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Result cap for list/glob/search."),
      },
    },
    async (input: Record<string, unknown> & { nodeId: string }) => {
      await assertAllowedNode(input.nodeId);
      const { nodeId, ...rest } = input;
      const data = await registry.fsOp(nodeId, {
        attribution: buildAttribution(),
        ...rest,
      });
      return { content: [], structuredContent: ensureValidJson(data) };
    },
  );

  registerTool(
    "node_transfer",
    {
      title: "Resumable SHA-256 file transfer with execution node",
      description:
        "Stream large files (including multi-GB 4K renders and build artifacts) between this Host and a linked Execution Node with 4 MiB chunked resume and SHA-256 verification.",
      inputSchema: {
        nodeId: z.string().describe("Target Execution Node ID from node_status."),
        direction: z.enum(["push", "pull"]).describe("push: Host -> Node; pull: Node -> Host."),
        localPath: z.string().describe("Absolute path on this Host."),
        remotePath: z.string().describe("Path on the target Execution Node."),
        overwrite: z
          .boolean()
          .optional()
          .describe("Allow overwriting destination file (default true for push)."),
        transferId: z
          .string()
          .optional()
          .describe("Optional stable transfer ID for resuming an interrupted push."),
      },
    },
    async (input: {
      nodeId: string;
      direction: "push" | "pull";
      localPath: string;
      remotePath: string;
      overwrite?: boolean;
      transferId?: string;
    }) => {
      await assertAllowedNode(input.nodeId);
      const current = scope.resolveScope?.();
      const confined = await resolveConfinedLocalPath(input.localPath, {
        workspaceCwd: current?.workspaceCwd,
        workspaceRootIdentity: current?.workspaceRootIdentity,
        callerAgentId: scope.callerAgentId,
        paseoHome: scope.paseoHome,
      });
      try {
        const attribution = buildAttribution(input.transferId);
        const data =
          input.direction === "push"
            ? await registry.transferPush(
                input.nodeId,
                confined.localPath,
                input.remotePath,
                attribution,
                {
                  overwrite: input.overwrite,
                  transferId: input.transferId,
                  authorizedRoot: confined.authorizedRoot,
                },
              )
            : await registry.transferPull(
                input.nodeId,
                input.remotePath,
                confined.localPath,
                attribution,
                {
                  overwrite: input.overwrite,
                  authorizedRoot: confined.authorizedRoot,
                },
              );
        return { content: [], structuredContent: ensureValidJson(data) };
      } finally {
        await confined.authorizedRoot.handle.close().catch(() => {});
      }
    },
  );
}
