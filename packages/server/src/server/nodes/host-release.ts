import type { NodeWireStatus } from "./client.js";

// Release preparation sets this to the exact verified Node version shipped with
// the Host. An unpinned development Host must never discover or install "latest".
export const HOST_NODE_RELEASE: string | null = "26.12.24-beta.26";

function releaseParts(version: string) {
  // The Node workflow uses YY.MM.DD-beta.N or YY.MM.DD.N, not semver.
  const match = /^(\d{2})\.(\d{2})\.(\d{2})(-beta\.|\.)(\d+)$/.exec(version);
  if (!match) return null;
  const channel = match[4] === "." ? "stable" : "beta";
  return { channel, date: version.slice(0, 8), run: Number(match[5]) } as const;
}

export function pinnedUpdate(
  status: Pick<
    NodeWireStatus,
    "version" | "channel" | "os" | "followHostRelease" | "draining" | "updateState"
  > & { telemetry: Pick<NodeWireStatus["telemetry"], "activeJobs" | "queuedJobs"> },
  pin: string | null,
) {
  if (
    !pin ||
    status.followHostRelease !== true ||
    status.draining ||
    status.telemetry?.activeJobs !== 0 ||
    status.telemetry?.queuedJobs !== 0 ||
    !["darwin", "linux"].includes(status.os) ||
    ["checking", "draining", "applying"].includes(status.updateState ?? "")
  )
    return null;
  const current = releaseParts(status.version);
  const target = releaseParts(pin);
  if (
    !current ||
    !target ||
    current.channel !== target.channel ||
    status.channel !== target.channel
  )
    return null;
  if (target.date < current.date || (target.date === current.date && target.run <= current.run))
    return null;
  return {
    tag: "node-" + pin,
    channel: target.channel,
    followHostRelease: true,
    dryRun: status.os === "linux",
  };
}
