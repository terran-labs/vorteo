/**
 * Plain words for the reasons a node refuses to update itself.
 *
 * The node daemon answers with the technical sentences matched below
 * (`tools/vorteo-node/internal/daemon/update.go`). They are matched here, in the interface, so a
 * node that cannot update still gets a readable explanation: it is the one daemon that cannot
 * receive better wording. Anything unrecognized is shown as the node wrote it.
 */

export interface NodeUpdateProblem {
  /** What happened, in plain words. */
  summary: string;
  /** What to do about it; commands are run on the node's own machine. */
  fix: string;
  /** The node's own wording, kept for support and search. */
  detail: string;
}

const REPAIR_COMMAND = "vorteo-node install --repair";

/**
 * What to do on the node's own machine to move it to `version`. A fresh node has no release
 * address saved, so the command names the signed release itself.
 */
export function localUpdateSteps(version: string | undefined): string {
  if (!version)
    return "On that machine, run the node installer again; it keeps the node's identity and linked Hosts.";
  const channel = version.includes("-beta.") ? "beta" : "stable";
  return `On that machine, when no jobs are running, run \`vorteo-node update apply --manifest-url https://github.com/terran-labs/vorteo/releases/download/node-${version}/${channel}.json\`.`;
}

interface KnownProblem {
  pattern: RegExp;
  summary: string;
  /** Absent where updating on that machine is the whole answer. */
  fix?: string;
  /** Also say how to update on that machine. */
  local?: boolean;
}

const KNOWN_PROBLEMS: readonly KnownProblem[] = [
  {
    pattern: /registered service executable path could not be read|no registered launchd service/i,
    summary:
      "This node is not installed as a background service, so it cannot restart itself into a new version.",
    fix: `On that machine, run \`${REPAIR_COMMAND}\` to register the service, then update again.`,
  },
  {
    pattern: /registered service executes .+ instead of/i,
    summary:
      "This node's background service starts a different copy of the software than the one an update replaces.",
    fix: `On that machine, run \`${REPAIR_COMMAND}\` to point the service at the installed copy, then update again.`,
  },
  {
    pattern:
      /symlink missing or broken|target .+ is outside|running executable .+ does not match|resolve current executable|resolve executable symlink/i,
    summary:
      "This node is not running from its installed location, so an update would not reach the copy that is running.",
    fix: `On that machine, run \`${REPAIR_COMMAND}\`. If that does not help, run the node installer again; it keeps the node's identity and linked Hosts.`,
  },
  {
    pattern: /remote self-updates are not yet supported on/i,
    summary: "Updating from here works for Mac nodes only so far.",
    local: true,
  },
  {
    pattern: /host-initiated updates are disabled/i,
    summary: "This node is set to refuse updates requested by a Host.",
    fix: "To allow them, set `allowHostUpdates` to true in the node's config.json and restart it.",
    local: true,
  },
];

export function describeNodeUpdateProblem(raw: string, version?: string): NodeUpdateProblem | null {
  const detail = raw.trim();
  if (!detail) return null;
  const known = KNOWN_PROBLEMS.find((problem) => problem.pattern.test(detail));
  if (!known) return null;
  const fix = [known.local ? localUpdateSteps(version) : null, known.fix].filter(Boolean).join(" ");
  return { summary: known.summary, fix, detail };
}
