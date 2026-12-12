import { createHash } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";

import {
  formatAgentMessage,
  formatOwnerCommandBody,
  OwnerCommandDelivery,
  type OwnerCommandRecords,
} from "../agent/agent-messages/index.js";

const LineSchema = z.discriminatedUnion("event", [
  z.object({
    event: z.literal("started"),
    id: z.string().min(1),
    agentId: z.string().min(1),
    command: z.string().min(1),
    cwd: z.string().min(1),
    at: z.string(),
    /** Who asked, as transport admission established it; never a label from a message. */
    clientId: z.string().optional(),
    credential: z.string().optional(),
  }),
  z.object({
    event: z.literal("finished"),
    id: z.string().min(1),
    agentId: z.string().min(1),
    outcome: z.enum(["exited", "timed-out", "failed", "canceled"]),
    exitCode: z.number().int().optional(),
    at: z.string(),
    /** Digest of the record handed to the agent; absent when none was, as for a stopped command. */
    record: z.string().optional(),
  }),
]);
type Line = z.infer<typeof LineSchema>;

export interface OwnerCommandLedgerResult {
  outcome: "exited" | "timed-out" | "failed" | "canceled";
  exitCode?: number;
  output: string;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * The daemon's own record of each owner command it ran, written before the command starts.
 *
 * It is the only source of the "the owner ran this" mark. Text that looks like a command's
 * record, whichever way it reaches a thread, counts as one only when its identifier names a
 * command recorded here for the same thread and the text is exactly what the daemon issued.
 * The record keeps a digest of that text, not the output itself. The state folder must stay
 * out of reach of untrusted workers, as the daemon's credentials must: file modes protect
 * against other users, not code running as the daemon's own user.
 */
export class OwnerCommandLedger implements OwnerCommandRecords {
  private readonly root: string;
  /** Thread, then command: the digest of its issued record, or null while none was issued. */
  private readonly issued = new Map<string, Map<string, string | null>>();
  /** Deleted threads. A command that was still on its way must not start their record again. */
  private readonly forgotten = new Set<string>();

  constructor(
    paseoHome: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.root = resolve(paseoHome, "owner-commands");
  }

  private file(agentId: string): string {
    return join(this.root, `${digest(agentId)}.jsonl`);
  }

  private remember(line: Line): void {
    const commands = this.issued.get(line.agentId) ?? new Map<string, string | null>();
    this.issued.set(line.agentId, commands);
    commands.set(line.id, line.event === "finished" ? (line.record ?? null) : null);
  }

  /** Reads what earlier runs of the daemon recorded. Call before any thread is shown. */
  async load(): Promise<void> {
    const names = await readdir(this.root).catch(() => [] as string[]);
    for (const name of names.filter((entry) => entry.endsWith(".jsonl"))) {
      const text = await readFile(join(this.root, name), "utf8").catch(() => "");
      for (const row of text.split("\n")) {
        if (!row) continue;
        try {
          const line = LineSchema.safeParse(JSON.parse(row));
          // A file answers only for the thread it is named after.
          if (line.success && this.file(line.data.agentId) === join(this.root, name)) {
            this.remember(line.data);
          }
        } catch {
          // A torn last line from a crash records nothing.
        }
      }
    }
  }

  private async append(line: Line): Promise<void> {
    if (this.forgotten.has(line.agentId)) throw new Error("The thread was deleted");
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await appendFile(this.file(line.agentId), `${JSON.stringify(line)}\n`, { mode: 0o600 });
    this.remember(line);
  }

  /** Called before the command starts; rejects when the record cannot be kept. */
  async begin(input: {
    id: string;
    agentId: string;
    command: string;
    cwd: string;
    clientId?: string;
    credential?: string;
  }): Promise<void> {
    await this.append({ event: "started", ...input, at: this.now().toISOString() });
  }

  /**
   * Closes the record and returns the text to hand the agent, or null for a stopped command.
   * Only a command this ledger saw start can be finished.
   */
  async finish(
    agentId: string,
    id: string,
    result: OwnerCommandLedgerResult & { command: string; cwd: string },
  ): Promise<void> {
    if (this.issued.get(agentId)?.get(id) !== null) {
      throw new Error("No open owner command record to finish");
    }
    const { outcome, exitCode } = result;
    const record =
      outcome === "canceled"
        ? undefined
        : formatAgentMessage({
            id,
            source: {
              kind: "owner-command",
              command: result.command,
              outcome,
              ...(exitCode !== undefined ? { exitCode } : {}),
              cwd: result.cwd,
            },
            text: formatOwnerCommandBody(result.output),
          });
    await this.append({
      event: "finished",
      id,
      agentId,
      outcome,
      ...(exitCode !== undefined ? { exitCode } : {}),
      at: this.now().toISOString(),
      ...(record ? { record: digest(record) } : {}),
    });
  }

  isIssuedRecord(agentId: string, messageId: string, record: string): boolean {
    const issued = this.issued.get(agentId)?.get(messageId);
    return typeof issued === "string" && issued === digest(record);
  }

  /** For the daemon's own delivery of these finished commands to their thread, and no one else. */
  permitDelivery(agentId: string, ids: readonly string[]): OwnerCommandDelivery {
    return new OwnerCommandDelivery(agentId, ids);
  }

  takeDelivery(permit: unknown, agentId: string, messageId: string, record: string): boolean {
    return (
      permit instanceof OwnerCommandDelivery &&
      this.isIssuedRecord(agentId, messageId, record) &&
      permit.take(agentId, messageId)
    );
  }

  /** A deleted thread keeps no record behind. */
  async forget(agentId: string): Promise<void> {
    this.forgotten.add(agentId);
    this.issued.delete(agentId);
    await rm(this.file(agentId), { force: true });
  }
}
