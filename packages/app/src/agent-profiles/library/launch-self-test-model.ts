/** One thing a thread might be asked to start a worker on. */
export interface LaunchTestTarget {
  key: string;
  label: string;
  profileId?: string;
  provider?: string;
}

/** What the Host said about one real worker it started and archived. */
export interface LaunchTestStarted {
  agentId: string | null;
  outcome: string;
  error: string | null;
  archived: boolean;
  archiveError: string | null;
}

export type LaunchTestState = "waiting" | "running" | "ok" | "refused" | "failed";

export interface LaunchTestRow {
  target: LaunchTestTarget;
  state: LaunchTestState;
  stage?: string | null;
  code?: string | null;
  /** The exact text the thread would be given, or why the test itself failed. */
  message?: string | null;
  starting?: boolean;
  started?: LaunchTestStarted;
}

export interface LaunchTestCaller {
  id: string;
  title: string;
  nodeCount: number;
  pinned: boolean;
}

interface CallerCandidate {
  id: string;
  title: string | null;
  archivedAt?: Date | null;
  attachedNodeIds?: string[];
  pinnedAt?: string | null;
  lastActivityAt: Date;
}

const DEFAULT_TARGET: LaunchTestTarget = { key: "default", label: "Default profile" };

/** Every saved profile, then the thread's default profile, then each connected account alone. */
export function launchTestTargets(
  profiles: readonly { id: string; name: string }[],
  accounts: readonly { provider: string; label?: string }[],
): LaunchTestTarget[] {
  return [
    ...profiles.map((profile) => ({
      key: `profile:${profile.id}`,
      label: profile.name,
      profileId: profile.id,
    })),
    DEFAULT_TARGET,
    ...accounts.map((account) => ({
      key: `account:${account.provider}`,
      label: `No profile, account ${account.label ?? account.provider}`,
      provider: account.provider,
    })),
  ];
}

/**
 * Threads the owner can test as, the likeliest first: a result depends on what the caller holds,
 * so the thread with the most Nodes leads, then pinned threads, then the most recently active.
 */
export function rankLaunchTestCallers(agents: Iterable<CallerCandidate>): LaunchTestCaller[] {
  const live = [...agents].filter((agent) => !agent.archivedAt);
  live.sort((left, right) => {
    const nodes = (right.attachedNodeIds?.length ?? 0) - (left.attachedNodeIds?.length ?? 0);
    if (nodes !== 0) return nodes;
    const pinned = Number(Boolean(right.pinnedAt)) - Number(Boolean(left.pinnedAt));
    if (pinned !== 0) return pinned;
    return right.lastActivityAt.getTime() - left.lastActivityAt.getTime();
  });
  return live.map((agent) => ({
    id: agent.id,
    title: agent.title?.trim() || "Untitled thread",
    nodeCount: agent.attachedNodeIds?.length ?? 0,
    pinned: Boolean(agent.pinnedAt),
  }));
}

export function describeCaller(caller: LaunchTestCaller): string {
  const parts: string[] = [];
  if (caller.nodeCount > 0)
    parts.push(caller.nodeCount === 1 ? "1 Node" : `${caller.nodeCount} Nodes`);
  if (caller.pinned) parts.push("pinned");
  return parts.length > 0 ? parts.join(", ") : "no Nodes";
}

const STARTED_OUTCOMES: Record<string, string> = {
  completed: "A real worker started and finished its first turn",
  failed: "A real worker started, then its first turn failed",
  timeout: "A real worker started but did not finish its first turn in two minutes",
  "needs-permission": "A real worker started and stopped to ask for a permission",
  "not-started": "A real worker could not be started",
};

/** One or two sentences on the real worker, always saying when a thread was left behind. */
export function describeStarted(started: LaunchTestStarted): string {
  const outcome = STARTED_OUTCOMES[started.outcome] ?? `A real worker ended as ${started.outcome}`;
  const detail = started.error ? `: ${started.error}` : ".";
  if (!started.agentId) return `${outcome}${detail}`;
  const archive = started.archived
    ? "It was archived."
    : `It could not be archived and is still in the thread's workspace${
        started.archiveError ? `: ${started.archiveError}` : "."
      }`;
  return `${outcome}${detail} ${archive}`;
}

export function describeRow(row: LaunchTestRow): string {
  switch (row.state) {
    case "waiting":
      return "Waiting";
    case "running":
      return "Checking";
    case "ok":
      return "OK";
    case "refused": {
      const code = row.code ? ` (${row.code})` : "";
      return `Refused at ${row.stage ?? "an unknown stage"}${code}: ${row.message ?? ""}`;
    }
    case "failed":
      return `The test could not run: ${row.message ?? "unknown error"}`;
  }
}

/** Plain text of the whole run, for pasting into a thread or an issue. */
export function formatLaunchTestReport(input: {
  caller: LaunchTestCaller | null;
  rows: readonly LaunchTestRow[];
  notCovered: readonly string[];
}): string {
  const lines = ["Worker launch test"];
  if (input.caller) {
    lines.push(
      `Tested as: ${input.caller.title} (${input.caller.id}, ${describeCaller(input.caller)})`,
    );
  }
  lines.push("");
  for (const row of input.rows) {
    lines.push(`${row.target.label}: ${describeRow(row)}`);
    if (row.started) lines.push(`  ${describeStarted(row.started)}`);
  }
  if (input.notCovered.length > 0) {
    lines.push("", "Not covered by this test:");
    for (const item of input.notCovered) lines.push(`- ${item}`);
  }
  return lines.join("\n");
}
