import type { Command } from "commander";
import { connectToDaemon, getDaemonHost } from "../../utils/client.js";
import type { CommandError, OutputSchema, SingleResult } from "../../output/index.js";

interface WorkspaceArchiveResult {
  workspaceId: string;
  status: "archived";
  archivedAt: string;
  keptDirectory?: string;
}

const workspaceArchiveSchema: OutputSchema<WorkspaceArchiveResult> = {
  idField: "workspaceId",
  columns: [
    { header: "WORKSPACE ID", field: "workspaceId", width: 20 },
    { header: "STATUS", field: "status", width: 10 },
    { header: "ARCHIVED AT", field: "archivedAt", width: 26 },
    { header: "KEPT DIRECTORY", field: (item) => item.keptDirectory ?? "-" },
  ],
};

/** Where an archive left the worktree directory on disk, and why. */
export function describeKeptDirectory(
  kept: { path: string; reason: string } | undefined,
): string | undefined {
  return kept && `${kept.path} (${kept.reason})`;
}

export async function runArchiveCommand(
  workspaceId: string,
  options: {
    host?: string;
    daemonTarget: import("../../utils/daemon-target.js").DaemonTarget;
    force?: boolean;
  },
  _command: Command,
): Promise<SingleResult<WorkspaceArchiveResult>> {
  const host = getDaemonHost({ target: options.daemonTarget });
  const client = await connectToDaemon({ target: options.daemonTarget }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    throw {
      code: "DAEMON_NOT_RUNNING",
      message: `Cannot connect to daemon at ${host}: ${message}`,
    } satisfies CommandError;
  });
  try {
    const payload = await client.archiveWorkspace(workspaceId, undefined, {
      worktreeFiles: options.force ? "discard" : "require_safe",
    });
    if (payload.error) {
      throw {
        code: "WORKSPACE_ARCHIVE_FAILED",
        message: payload.error,
        ...(options.force ? {} : { details: "If it would lose files, --force deletes them too" }),
      } satisfies CommandError;
    }
    if (!payload.archivedAt) {
      throw new Error("Workspace archive did not return an archive timestamp");
    }
    return {
      type: "single",
      data: {
        workspaceId,
        status: "archived",
        archivedAt: payload.archivedAt,
        keptDirectory: describeKeptDirectory(payload.directoryLeftBehind),
      },
      schema: workspaceArchiveSchema,
    };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw { code: "WORKSPACE_ARCHIVE_FAILED", message } satisfies CommandError;
  } finally {
    await client.close().catch(() => undefined);
  }
}
