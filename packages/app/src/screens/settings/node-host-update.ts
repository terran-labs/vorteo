import type { NodeSummary } from "@getpaseo/protocol/nodes";
import { localUpdateSteps } from "./node-update-errors";

function jobsPhrase(node: NodeSummary): string {
  const jobs = (node.telemetry?.activeJobs ?? 0) + (node.telemetry?.queuedJobs ?? 0);
  return jobs === 1 ? "1 job" : `${jobs} jobs`;
}

function reason(node: NodeSummary, version: string, state: string, since: string): string {
  switch (state) {
    case "waiting_for_jobs":
      return `Waiting for ${jobsPhrase(node)} to finish. Behind since ${since}.`;
    case "draining":
      return "Holding new jobs back until its accepted jobs finish and their results are read. Then it updates.";
    case "updating":
      return "Updating now.";
    case "paused":
      return "This node is paused. It updates after it resumes.";
    case "off":
      return `This node does not update automatically. ${localUpdateSteps(version)}`;
    case "install_there":
      return `This kind of node cannot update itself yet. ${localUpdateSteps(version)}`;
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
    return `Node software ${update.version} is available. This node is not online.`;
  const since = new Date(update.since).toLocaleString();
  return `Node software ${node.version}. Version ${update.version} is available. ${reason(node, update.version, update.state, since)}`;
}
