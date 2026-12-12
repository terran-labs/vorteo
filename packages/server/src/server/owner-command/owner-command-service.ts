import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import type { Logger } from "pino";

import {
  formatOwnerCommandBody,
  ownerCommandTimelineItem,
  type OwnerCommandSource,
} from "../agent/agent-messages/index.js";
import type { AgentPromptInput, AgentTimelineItem } from "../agent/agent-sdk-types.js";
import type { SessionCredentialKind } from "../authorization/index.js";
import { createExternalProcessEnv } from "../paseo-env.js";
import type { OwnerCommandLedger } from "./owner-command-ledger.js";
import {
  runOwnerCommand,
  type OwnerCommandResult,
  type OwnerCommandRunner,
} from "./run-owner-command.js";

const OWNER_COMMAND_MAX_LENGTH = 10_000;
/** Output arrives in bursts; clients get at most one live update per interval. */
const LIVE_UPDATE_INTERVAL_MS = 150;

export type OwnerCommandRefusalCode =
  | "owner_app_only"
  | "direct_connection_only"
  | "invalid_command"
  | "busy"
  | "stopped";

export class OwnerCommandRefusal extends Error {
  constructor(
    public readonly code: OwnerCommandRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "OwnerCommandRefusal";
  }
}

/**
 * An owner command runs as the daemon's OS user and its record tells the agent "the owner ran
 * this". Only a socket that proved it knows the daemon password may ask: the local credential
 * file is readable by every agent process, and service, plugin and hub sessions are not the
 * owner's app.
 *
 * A session routed through a host link is refused too. It carries the credential another
 * daemon saved for this one, and any session on that daemon, an agent's shell included, can
 * open such a route. The owner's app must be connected to this daemon directly.
 */
export function admitOwnerCommand(caller: {
  principalId: string | null | undefined;
  credential: SessionCredentialKind | null;
  routed: boolean;
}): OwnerCommandRefusal | null {
  if (caller.principalId !== "owner" || caller.credential !== "password") {
    return new OwnerCommandRefusal(
      "owner_app_only",
      "Only the owner's app, signed in with the daemon password, can run a command here",
    );
  }
  if (caller.routed) {
    return new OwnerCommandRefusal(
      "direct_connection_only",
      "A command can only be run from a direct connection to this server, not through another server",
    );
  }
  return null;
}

/**
 * A daemon started with a redirected HOME, as an installation that isolates its agents' home
 * may be, can give owner commands the owner's real home with VORTEO_OWNER_COMMAND_HOME.
 */
export function ownerCommandEnvOverrides(env: NodeJS.ProcessEnv): Record<string, string> {
  const home = env.VORTEO_OWNER_COMMAND_HOME?.trim();
  return home ? { HOME: home } : {};
}

/** The OS account owner commands run as, for the composer to show before one is sent. */
export function ownerCommandAccount(): string {
  try {
    return userInfo().username;
  } catch {
    return process.env.USER ?? process.env.USERNAME ?? "unknown";
  }
}

/** The command to run, or null when it is empty or too long. */
export function readOwnerCommand(command: string): string | null {
  const trimmed = command.trim();
  if (trimmed.length === 0 || trimmed.length > OWNER_COMMAND_MAX_LENGTH) return null;
  return trimmed;
}

interface OwnerCommandDelivery {
  recipientId: string;
  messageId: string;
  source: OwnerCommandSource;
  prompt: AgentPromptInput;
}

export interface OwnerCommandServiceDependencies {
  /** The daemon's own record of what it ran; the only source of the owner mark. */
  ledger: Pick<OwnerCommandLedger, "begin" | "finish" | "forget">;
  /** Only durable, unarchived threads can keep the receipt and timeline entry. */
  threadRecord(agentId: string): { internal?: boolean; archivedAt?: string | null } | null;
  /** Loads the thread if needed and returns its working folder. */
  resolveCwd(agentId: string): Promise<string>;
  appendTimelineItem(agentId: string, item: AgentTimelineItem): Promise<unknown>;
  emitLiveTimelineItem(agentId: string, item: AgentTimelineItem): Promise<unknown>;
  /** Hands the finished command to the thread's agent; resolves once the provider has it. */
  deliver(message: OwnerCommandDelivery): Promise<unknown>;
  logger: Logger;
  /** Variables added to the daemon's environment for owner commands only. */
  envOverrides?: Record<string, string>;
  run?: OwnerCommandRunner;
}

interface RunningOwnerCommand {
  id: string;
  abort: AbortController;
  phase: "loading" | "starting" | "running" | "finishing";
  /** Settles when the request to start it has either launched the command or given up. */
  starting: Promise<void>;
  finished: Promise<void>;
}

export class OwnerCommandService {
  private readonly running = new Map<string, RunningOwnerCommand>();
  /** Deleted threads: nothing runs in one again. */
  private readonly deleted = new Set<string>();
  private closed = false;

  constructor(private readonly dependencies: OwnerCommandServiceDependencies) {}

  /**
   * Starts the command and returns once its entry is in the thread. The daemon's record and
   * the caller's receipt are both written first: a command that cannot be recorded never runs.
   */
  async start(input: {
    agentId: string;
    command: string;
    /** Who asked, as transport admission established it. */
    caller?: { clientId?: string; credential?: string };
    recordReceipt?: (commandId: string, command: string) => Promise<unknown>;
  }): Promise<{ commandId: string }> {
    const command = readOwnerCommand(input.command);
    if (!command || this.closed) {
      throw new OwnerCommandRefusal("invalid_command", "The command is empty or too long");
    }
    const { agentId } = input;
    if (this.running.has(agentId)) {
      throw new OwnerCommandRefusal("busy", "Another command is still running in this thread");
    }
    const unavailable = () => {
      const record = this.dependencies.threadRecord(agentId);
      return !record || record.internal || record.archivedAt;
    };
    const stopped = () =>
      new OwnerCommandRefusal("stopped", "Commands require a saved, unarchived thread");
    if (this.deleted.has(agentId) || unavailable()) throw stopped();
    const id = randomUUID();
    const abort = new AbortController();
    let started = () => {};
    const entry: RunningOwnerCommand = {
      id,
      abort,
      phase: "loading",
      starting: new Promise<void>((resolve) => {
        started = resolve;
      }),
      finished: Promise.resolve(),
    };
    // Claimed before the first await, so two requests cannot both start.
    this.running.set(agentId, entry);
    try {
      const cwd = await this.dependencies.resolveCwd(agentId);
      // The thread may have been archived or deleted while it loaded. Nothing is recorded
      // or launched for it then.
      if (abort.signal.aborted || unavailable()) throw stopped();
      entry.phase = "starting";
      await this.dependencies.ledger.begin({ id, agentId, command, cwd, ...input.caller });
      await input.recordReceipt?.(id, command);
      await this.dependencies.appendTimelineItem(agentId, runningItem({ id, command, cwd }));
      if (abort.signal.aborted || unavailable()) {
        // Stopped after its entry was written: the entry is closed, and no process starts.
        await this.closeUnstarted({ agentId, id, command, cwd });
        throw stopped();
      }
      entry.phase = "running";
      entry.finished = this.run({ agentId, id, command, cwd, entry }).finally(() => {
        if (this.running.get(agentId) === entry) this.running.delete(agentId);
      });
    } catch (error) {
      if (this.running.get(agentId) === entry) this.running.delete(agentId);
      throw error;
    } finally {
      started();
    }
    return { commandId: id };
  }

  private async closeUnstarted(input: {
    agentId: string;
    id: string;
    command: string;
    cwd: string;
  }): Promise<void> {
    const { agentId, id, command, cwd } = input;
    const result = { outcome: "canceled" as const, output: "" };
    await this.dependencies.ledger
      .finish(agentId, id, { ...result, command, cwd })
      .catch(() => undefined);
    await this.dependencies
      .appendTimelineItem(agentId, ownerCommandTimelineItem({ id, command, cwd, ...result }))
      .catch(() => undefined);
  }

  cancel(input: { agentId: string; commandId: string }): boolean {
    const entry = this.running.get(input.agentId);
    if (
      !entry ||
      entry.id !== input.commandId ||
      entry.phase === "finishing" ||
      entry.abort.signal.aborted
    )
      return false;
    entry.abort.abort();
    return true;
  }

  /**
   * An archived or deleted thread runs nothing: its command stops and is not given to the
   * agent. Resolves once the command has ended and its entry is written.
   */
  async stopThread(agentId: string, reason?: "archive"): Promise<void> {
    const entry = this.running.get(agentId);
    if (!entry) return;
    entry.abort.abort();
    // Loading waits for the archive lifecycle lock. No record exists yet and the abort
    // check after loading prevents launch, so the archive must not wait for that lock here.
    if (reason === "archive" && entry.phase === "loading") return;
    // A command still being started sees the stop before it launches anything.
    await entry.starting;
    await entry.finished;
  }

  /**
   * The first step of deleting a thread. It is closed to new commands before the running
   * one is stopped, so none can start in between and outlive the thread.
   */
  async closeThread(agentId: string): Promise<void> {
    this.deleted.add(agentId);
    await this.stopThread(agentId);
  }

  /** The last step: the daemon keeps no record of a deleted thread's commands. */
  async forgetThread(agentId: string): Promise<void> {
    await this.closeThread(agentId);
    await this.dependencies.ledger.forget(agentId);
  }

  /** Stops every running command; none outlives the daemon. */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.running.keys()].map((agentId) => this.stopThread(agentId)));
  }

  private async run(input: {
    agentId: string;
    id: string;
    command: string;
    cwd: string;
    entry: RunningOwnerCommand;
  }): Promise<void> {
    const { agentId, id, command, cwd } = input;
    const { logger } = this.dependencies;
    let latest = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    const emitLive = () => {
      timer = null;
      void this.dependencies
        .emitLiveTimelineItem(agentId, runningItem({ id, command, cwd, output: latest }))
        .catch((err: unknown) => logger.debug({ err, agentId }, "Owner command update dropped"));
    };

    let result: OwnerCommandResult;
    try {
      result = await (this.dependencies.run ?? runOwnerCommand)({
        command,
        cwd,
        env: createExternalProcessEnv(process.env, this.dependencies.envOverrides ?? {}),
        signal: input.entry.abort.signal,
        onOutput: (output) => {
          latest = output;
          timer ??= setTimeout(emitLive, LIVE_UPDATE_INTERVAL_MS);
        },
      });
    } catch (error) {
      result = {
        outcome: "failed",
        output: error instanceof Error ? error.message : String(error),
      };
    } finally {
      input.entry.phase = "finishing";
      if (timer) clearTimeout(timer);
    }

    // An accepted stop wins even if the runner had already resolved in this turn.
    if (input.entry.abort.signal.aborted) result = { outcome: "canceled", output: result.output };
    try {
      // Recorded before the agent can be told. Without the record the agent still gets the
      // output, but as quoted text, and a rebuilt thread shows it as a plain message.
      try {
        await this.dependencies.ledger.finish(agentId, id, { ...result, command, cwd });
      } catch (err) {
        logger.warn({ err, agentId, commandId: id }, "Owner command record was not completed");
      }
      await this.dependencies.appendTimelineItem(
        agentId,
        ownerCommandTimelineItem({ id, command, cwd, ...result }),
      );
      // The owner stopped it, so the thread keeps the entry and the agent is not prompted.
      if (result.outcome === "canceled" || input.entry.abort.signal.aborted) return;
      const source: OwnerCommandSource = {
        kind: "owner-command",
        command,
        outcome: result.outcome,
        ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
        cwd,
      };
      const body = formatOwnerCommandBody(result.output);
      // Not awaited: a busy agent takes the record at its next turn boundary, and the owner
      // can run another command meanwhile.
      void this.dependencies
        .deliver({ recipientId: agentId, messageId: id, source, prompt: body })
        .catch((err: unknown) => this.reportUndelivered(agentId, id, err));
    } catch (err) {
      await this.reportUndelivered(agentId, id, err);
    }
  }

  private async reportUndelivered(agentId: string, commandId: string, err: unknown): Promise<void> {
    this.dependencies.logger.warn(
      { err, agentId, commandId },
      "Owner command result was not delivered",
    );
    await this.dependencies
      .appendTimelineItem(agentId, {
        type: "notification",
        level: "warning",
        message: "The command's output could not be given to the agent",
        details: err instanceof Error ? err.message : String(err),
      })
      .catch(() => undefined);
  }
}

function runningItem(input: { id: string; command: string; cwd: string; output?: string }) {
  return ownerCommandTimelineItem({ ...input, outcome: "running", output: input.output ?? "" });
}
