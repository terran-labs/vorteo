import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { BACKGROUND_WORK_LIMITS, clipBackgroundWorkText } from "../../background-work.js";
import type {
  AgentBackgroundWorkItem,
  AgentBackgroundWorkKind,
  AgentBackgroundWorkStatus,
} from "@getpaseo/protocol/agent-background-work";

/**
 * Background commands and monitors a Claude session left running, read from Claude Code's own
 * announcements. Verified on the wire (Claude Code 2.1.330; see the recorded fixture):
 *
 *   background_tasks_changed  the complete live set: task_id, task_type, description
 *   task_started              task_id, tool_use_id, description, task_type, is_backgrounded
 *   task_updated              task_id, patch.status, patch.end_time, patch.is_backgrounded
 *   task_notification         task_id, status, summary
 *
 * A background command and a monitor both announce `task_type: "local_bash"`. Only the tool call
 * that started the task tells them apart, and that call is forgotten once its result arrives, so
 * the kind is read when the task is announced. An ordinary foreground Bash call announces nothing.
 *
 * Claude orders a start as live set, then announcement, and an end as update, notification, then
 * live set. Nothing here depends on that order: the live set says what is running, an update or
 * notification says how a task ended, and a notification is the final word.
 */

const CLAUDE_COMMAND_TASK_TYPE = "local_bash";
const CLAUDE_MONITOR_TOOL_NAME = "Monitor";
/** Foreground tasks remembered in case they move to the background. Most never announce an end. */
const MAX_FOREGROUND_ITEMS = 50;

interface ClaudeBackgroundWorkOptions {
  /** The tool call behind a tool_use id, while the provider still remembers it. */
  getToolCall: (toolUseId: string) => { name?: string; input?: unknown } | null;
  /** The provider subagent that started a task, when it was not the agent itself. */
  resolveOwnerSubagentId?: (taskId: string, toolUseId?: string) => string | undefined;
  now?: () => Date;
}

interface TrackedItem extends AgentBackgroundWorkItem {
  kind: AgentBackgroundWorkKind;
  status: AgentBackgroundWorkStatus;
  /** Ended because it left the live set, with no outcome reported yet. */
  outcomePending: boolean;
}

/**
 * Read field by field as unknown values rather than through the SDK's message types. This is a
 * display feature fed from the same pump that drives the turn, so a shape the types do not
 * promise must cost a row at most, never an exception.
 */
interface TaskAnnouncement {
  task_id?: unknown;
  tool_use_id?: unknown;
  description?: unknown;
  task_type?: unknown;
  is_backgrounded?: unknown;
  skip_transcript?: unknown;
  status?: unknown;
  summary?: unknown;
  patch?: {
    status?: unknown;
    description?: unknown;
    end_time?: unknown;
    is_backgrounded?: unknown;
  } | null;
  tasks?: Array<{ task_id?: unknown; task_type?: unknown; description?: unknown } | null>;
}

function text(value: unknown, limit = Number.POSITIVE_INFINITY): string | null {
  return typeof value === "string" && value.trim() ? clipBackgroundWorkText(value, limit) : null;
}

/** An ISO timestamp for a provider's epoch milliseconds, or null when it is not a real time. */
function isoTime(value: unknown): string | null {
  if (typeof value !== "number") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function endedStatus(status: unknown): AgentBackgroundWorkStatus | null {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    // Claude says `killed` on the task and `stopped` in the notification. Either way someone
    // ended it on purpose; it did not fail.
    case "killed":
    case "stopped":
      return "stopped";
    default:
      return null;
  }
}

export class ClaudeBackgroundWork {
  /** In announcement order, which is the order the rows are listed in. */
  private readonly items = new Map<string, TrackedItem>();
  /** Announced while still blocking their tool call. Listed only if they move to the background. */
  private readonly foreground = new Map<string, TrackedItem>();

  constructor(private readonly options: ClaudeBackgroundWorkOptions) {}

  /** The complete list after this message, or null when the message changed nothing. */
  observe(message: SDKMessage): AgentBackgroundWorkItem[] | null {
    if (message.type !== "system") return null;
    const announcement = message as unknown as TaskAnnouncement;
    switch (message.subtype) {
      case "background_tasks_changed":
        return this.report(this.observeLiveSet(announcement));
      case "task_started":
        return this.report(this.observeStarted(announcement));
      case "task_updated":
        return this.report(this.observeUpdated(announcement));
      case "task_notification":
        return this.report(this.observeNotification(announcement));
      default:
        return null;
    }
  }

  /**
   * These processes live inside the Claude Code process and end with it. Nothing announces that,
   * so the provider says so when the runtime exits or is replaced.
   */
  loseRunning(): AgentBackgroundWorkItem[] | null {
    this.foreground.clear();
    let changed = false;
    for (const item of this.items.values()) {
      if (item.status !== "running") continue;
      item.status = "lost";
      item.endedAt = this.timestamp();
      changed = true;
    }
    return this.report(changed);
  }

  list(): AgentBackgroundWorkItem[] {
    return [...this.items.values()].map(({ outcomePending: _outcomePending, ...item }) => item);
  }

  private report(changed: boolean): AgentBackgroundWorkItem[] | null {
    if (!changed) return null;
    this.dropOldestEnded();
    return this.list();
  }

  private observeLiveSet(announcement: TaskAnnouncement): boolean {
    const tasks = Array.isArray(announcement.tasks) ? announcement.tasks : [];
    const live = new Set<string>();
    let changed = false;
    for (const task of tasks) {
      const id = text(task?.task_id);
      if (!task || !id) continue;
      live.add(id);
      if (task.task_type !== CLAUDE_COMMAND_TASK_TYPE) continue;
      const moved = this.foreground.get(id);
      if (moved) {
        this.foreground.delete(id);
        this.items.set(id, moved);
        changed = true;
        continue;
      }
      const known = this.items.get(id);
      if (!known) {
        this.items.set(
          id,
          this.createItem(id, { title: text(task.description, BACKGROUND_WORK_LIMITS.title) }),
        );
        changed = true;
      } else if (known.outcomePending) {
        // It left the live set and came back, so it never ended.
        known.status = "running";
        known.endedAt = null;
        known.outcomePending = false;
        changed = true;
      }
    }
    for (const item of this.items.values()) {
      if (item.status !== "running" || live.has(item.id)) continue;
      // No longer running. Until Claude says how it ended, assume it simply finished: leaving it
      // as running would strand a row that nothing will ever correct.
      item.status = "completed";
      item.endedAt = this.timestamp();
      item.outcomePending = true;
      changed = true;
    }
    return changed;
  }

  private observeStarted(announcement: TaskAnnouncement): boolean {
    const id = text(announcement.task_id);
    if (!id || announcement.skip_transcript === true) return false;
    const toolCallId = text(announcement.tool_use_id);
    const tool = toolCallId ? this.options.getToolCall(toolCallId) : null;
    if (!this.isCommandTask(announcement, tool?.name)) return false;

    const facts = {
      title: text(announcement.description, BACKGROUND_WORK_LIMITS.title),
      toolCallId,
      detail: text(
        (tool?.input as { command?: unknown } | null | undefined)?.command,
        BACKGROUND_WORK_LIMITS.detail,
      ),
      kind: tool?.name === CLAUDE_MONITOR_TOOL_NAME ? ("monitor" as const) : undefined,
      ownerSubagentId: this.options.resolveOwnerSubagentId?.(id, toolCallId ?? undefined) ?? null,
    };
    const known = this.items.get(id) ?? this.foreground.get(id);
    if (known) return this.fillIn(known, facts);

    const item = this.createItem(id, facts);
    if (announcement.is_backgrounded === false) {
      this.foreground.set(id, item);
      // A foreground task that ends with its tool call announces nothing more, so cap the wait.
      const oldest = this.foreground.keys().next().value;
      if (this.foreground.size > MAX_FOREGROUND_ITEMS && oldest) this.foreground.delete(oldest);
      return false;
    }
    this.items.set(id, item);
    return true;
  }

  private observeUpdated(announcement: TaskAnnouncement): boolean {
    const id = text(announcement.task_id);
    const patch = announcement.patch;
    if (!id || !patch) return false;
    const status = endedStatus(patch.status);

    const waiting = this.foreground.get(id);
    if (waiting) {
      if (status) this.foreground.delete(id);
      if (status || patch.is_backgrounded !== true) return false;
      this.foreground.delete(id);
      this.items.set(id, waiting);
      return true;
    }

    const item = this.items.get(id);
    if (!item) return false;
    let changed = false;
    const title = text(patch.description, BACKGROUND_WORK_LIMITS.title);
    if (title && title !== item.title) {
      item.title = title;
      changed = true;
    }
    // An update may settle a running task or one whose outcome was only assumed. A notification
    // outranks it, so an update never overturns an outcome already reported.
    if (status && (item.status === "running" || item.outcomePending)) {
      item.status = status;
      item.endedAt = isoTime(patch.end_time) ?? item.endedAt ?? this.timestamp();
      item.outcomePending = false;
      changed = true;
    }
    return changed;
  }

  private observeNotification(announcement: TaskAnnouncement): boolean {
    const id = text(announcement.task_id);
    const status = endedStatus(announcement.status);
    if (!id || !status) return false;
    this.foreground.delete(id);
    const item = this.items.get(id);
    if (!item || item.status === "lost") return false;
    const summary = text(announcement.summary, BACKGROUND_WORK_LIMITS.summary);
    if (item.status === status && item.summary === summary && !item.outcomePending) return false;
    item.status = status;
    item.summary = summary;
    item.endedAt = item.endedAt ?? this.timestamp();
    item.outcomePending = false;
    return true;
  }

  /** Releases that predate `task_type` are recognized by the tool that started the task. */
  private isCommandTask(announcement: TaskAnnouncement, toolName: string | undefined): boolean {
    if (announcement.task_type !== undefined) {
      return announcement.task_type === CLAUDE_COMMAND_TASK_TYPE;
    }
    return toolName === "Bash" || toolName === CLAUDE_MONITOR_TOOL_NAME;
  }

  private createItem(
    id: string,
    facts: Partial<Pick<TrackedItem, "title" | "detail" | "toolCallId" | "ownerSubagentId">> & {
      kind?: AgentBackgroundWorkKind;
    },
  ): TrackedItem {
    return {
      id,
      kind: facts.kind ?? "command",
      status: "running",
      title: facts.title ?? null,
      detail: facts.detail ?? null,
      summary: null,
      startedAt: this.timestamp(),
      endedAt: null,
      toolCallId: facts.toolCallId ?? null,
      ownerSubagentId: facts.ownerSubagentId ?? null,
      outcomePending: false,
    };
  }

  /** A later announcement adds what an earlier one could not know. It never changes the status. */
  private fillIn(
    item: TrackedItem,
    facts: {
      title: string | null;
      detail: string | null;
      toolCallId: string | null;
      ownerSubagentId: string | null;
      kind?: AgentBackgroundWorkKind;
    },
  ): boolean {
    let changed = false;
    if (facts.kind && item.kind !== facts.kind) {
      item.kind = facts.kind;
      changed = true;
    }
    for (const key of ["title", "detail", "toolCallId", "ownerSubagentId"] as const) {
      const value = facts[key];
      if (value === null || item[key] === value) continue;
      item[key] = value;
      changed = true;
    }
    return changed;
  }

  /**
   * By when each row ended, not when it started: a long-running task that has just failed is the
   * newest outcome on the list, however early it was announced.
   */
  private dropOldestEnded(): void {
    const ended = [...this.items.values()]
      .filter((item) => item.status !== "running")
      .toSorted((a, b) => (a.endedAt ?? "").localeCompare(b.endedAt ?? ""));
    for (const item of ended.slice(0, Math.max(0, ended.length - BACKGROUND_WORK_LIMITS.ended))) {
      this.items.delete(item.id);
    }
  }

  private timestamp(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }
}
