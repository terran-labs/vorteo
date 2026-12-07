import type { MarkExplanation } from "@/components/ui/mark-hint";
import type { SidebarStateBucket } from "@/utils/sidebar-agent-state";

// What the sidebar's marks say on hover. Each names the mark, then says what it means; a line
// mentions clicking only when the mark has an action of its own.

/** One line for each workspace status. The label is the status's existing name. */
export const STATUS_EXPLANATION: Record<SidebarStateBucket, string> = {
  needs_input: "An agent is waiting for your approval or answer. Open the workspace to respond.",
  failed: "An agent stopped with an error. Open the workspace to see it.",
  running: "An agent is running here. Nothing is needed from you.",
  attention: "An agent finished. Open the workspace to see the result.",
  done: "No agent is running and nothing is waiting for you.",
};

/** A workspace being created or archived shows the working mark, so it takes that state's name. */
export const WORKSPACE_BUSY_EXPLANATION = "This workspace is being created or archived.";

export const PINNED_EXPLANATION: MarkExplanation = {
  label: "Pinned",
  description: "Also listed under Pinned. Unpin from the row menu.",
};

export const FOCUS_EXPLANATION =
  "Show only this in the sidebar. Use the breadcrumb at the top to come back.";

export const PROTECTED_EXPLANATION = "Cannot be archived. Change this from the row menu.";

export const SCHEDULED_EXPLANATION = "Runs on a schedule. Click to manage its schedules.";

export const SCHEDULE_PAUSED_EXPLANATION = "Its schedules are paused. Click to manage them.";

export const RUNS_ON_HOST_EXPLANATION: MarkExplanation = {
  label: "Runs on Host",
  description: "On the Host computer itself, not inside the Dev container.",
};

export const RUNS_IN_CONTAINER_EXPLANATION: MarkExplanation = {
  label: "Runs in Dev container",
  description: "Inside the Dev container, not on the Host computer itself.",
};

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

export function openQuestionsExplanation(count: number): MarkExplanation {
  return {
    label: `${count} open ${plural(count, "question", "questions")}`,
    description: "Agents here are waiting for your answers.",
  };
}

export function queuedMessagesExplanation(count: number): MarkExplanation {
  return {
    label: `${count} queued ${plural(count, "message", "messages")}`,
    description: "Waiting to be sent to an agent in this workspace.",
  };
}

export function activeSubagentsExplanation(count: number): MarkExplanation {
  return {
    label: `${count} active ${plural(count, "subagent", "subagents")}`,
    description: "Helper agents running in this workspace right now.",
  };
}

export function hiddenItemsExplanation(count: number): MarkExplanation {
  return {
    label: `${count} ${plural(count, "item", "items")} inside`,
    description: "Unfold to see them.",
  };
}

export function projectWorkspacesExplanation(count: number): MarkExplanation {
  return {
    label: `${count} ${plural(count, "workspace", "workspaces")}`,
    description: "Unfold the project to see them.",
  };
}

export function diffStatExplanation(
  additions: number,
  deletions: number,
  scope: "workspace" | "project",
): MarkExplanation {
  const where = scope === "project" ? "across this project's workspaces" : "in this workspace";
  return {
    label: scope === "project" ? "Changes" : "Diff stats",
    description: `${additions} ${plural(additions, "line", "lines")} added and ${deletions} removed ${where}.`,
  };
}

/** For a heading row's leading slot, where the fold arrow appears on hover. */
export function foldExplanation(collapsed: boolean, inside?: string): MarkExplanation {
  const action = collapsed ? "Click the row to unfold it." : "Click the row to fold it.";
  return {
    label: collapsed ? "Expand" : "Collapse",
    description: inside ? `${inside} ${action}` : action,
  };
}

export const OPENS_IN_BROWSER_EXPLANATION = "Opens in your browser.";

export function serviceExplanation(name: string, unhealthy: boolean): MarkExplanation {
  return {
    label: unhealthy ? `Service not responding: ${name}` : `Service running: ${name}`,
    description: "Its link is on the card beside this row.",
  };
}

export const CHECK_FOR_UPDATES_EXPLANATION: MarkExplanation = {
  label: "Check for updates",
  description: "Opens Maintenance for this installation.",
};
