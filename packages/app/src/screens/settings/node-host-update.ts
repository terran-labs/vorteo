import type { NodeSummary } from "@getpaseo/protocol/nodes";

const LOCAL_UPDATE_COMMAND = "vorteo-node update apply";

function jobsPhrase(node: NodeSummary): string {
  const jobs = (node.telemetry?.activeJobs ?? 0) + (node.telemetry?.queuedJobs ?? 0);
  return jobs === 1 ? "1 job" : `${jobs} jobs`;
}

function reason(node: NodeSummary, state: string, since: string): string {
  switch (state) {
    case "waiting_for_jobs":
      return `Waiting for ${jobsPhrase(node)} to finish. Behind since ${since}.`;
    case "draining":
      return `Holding new jobs back and updating after ${jobsPhrase(node)}.`;
    case "updating":
      return "Updating now.";
    case "paused":
      return "This node is paused. It updates after it resumes.";
    case "off":
      return "Automatic updates are off on that machine. Use Update node software here, or turn on Follow Host release in its menu.";
    case "install_there":
      return `This kind of node cannot update itself yet. On that machine, run \`${LOCAL_UPDATE_COMMAND}\`.`;
    case "failed":
      return "The last automatic update did not start. It is tried again on its own.";
    default:
      return "It updates on its own shortly.";
  }
}

/** Says which node software is available and why this node does not have it yet. */
export function describeNodeHostUpdate(node: NodeSummary): string | null {
  const update = node.hostUpdate;
  if (!update) return null;
  if (node.status !== "online")
    return `Node software ${update.version} is available. It updates after this node is back online.`;
  const since = new Date(update.since).toLocaleString();
  return `Node software ${node.version}, ${update.version} is available. ${reason(node, update.state, since)}`;
}
