import type { NodeHostUpdate } from "@getpaseo/protocol/nodes";
import type { NodeWireStatus } from "./client.js";

type NodeHostUpdateState =
  | "waiting_for_jobs"
  | "draining"
  | "updating"
  | "paused"
  | "off"
  | "install_there"
  | "failed"
  | "due";

// Release preparation sets this to the exact verified Node version shipped with
// the Host. An unpinned development Host must never discover or install "latest".
export const HOST_NODE_RELEASE: string | null = "26.12.25-beta.30";

function releaseParts(version: string) {
  // The Node workflow uses YY.MM.DD-beta.N or YY.MM.DD.N, not semver.
  const match = /^(\d{2})\.(\d{2})\.(\d{2})(-beta\.|\.)(\d+)$/.exec(version);
  if (!match) return null;
  const channel = match[4] === "." ? "stable" : "beta";
  return { channel, date: version.slice(0, 8), run: Number(match[5]) } as const;
}

type UpdateStatus = Pick<
  NodeWireStatus,
  "version" | "channel" | "os" | "followHostRelease" | "draining" | "updateState"
> & { telemetry: Pick<NodeWireStatus["telemetry"], "activeJobs" | "queuedJobs"> };

/** How long a busy Node may finish its work undisturbed before it is asked to drain. */
const WAIT_BEFORE_DRAIN_MS = 30 * 60_000;
/** A drain refuses new jobs, so it is short and rare. Accepted jobs always finish. */
const DRAIN_SECONDS = 15 * 60;
const DRAIN_RETRY_MS = 2 * 60 * 60_000;
const ATTEMPT_RETRY_MS = 15 * 60_000;
const MAX_ATTEMPT_BACKOFF_STEPS = 4;

/** What this Host remembers about bringing one Node to its release. Saved with the Node. */
export interface HostUpdateRecord {
  version: string;
  /** When this Host first saw the Node behind this version. */
  since: number;
  attempts: number;
  nextAttemptAt: number;
  nextDrainAt: number;
  /** Why the last attempt was refused, in the Node's words. */
  error?: string;
}

/** The pinned version, when it is a newer release on the Node's own channel. */
function newerPin(status: Pick<UpdateStatus, "version" | "channel">, pin: string | null) {
  if (!pin) return null;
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
  return { version: pin, channel: target.channel };
}

function isBusy(status: UpdateStatus): boolean {
  return status.telemetry?.activeJobs !== 0 || status.telemetry?.queuedJobs !== 0;
}

export function pinnedUpdate(status: UpdateStatus, pin: string | null, drain = false) {
  if (
    status.followHostRelease !== true ||
    status.draining ||
    (isBusy(status) && !(drain && status.os === "darwin")) ||
    !["darwin", "linux"].includes(status.os) ||
    ["checking", "draining", "applying"].includes(status.updateState ?? "")
  )
    return null;
  const newer = newerPin(status, pin);
  if (!newer) return null;
  return {
    tag: "node-" + newer.version,
    channel: newer.channel,
    followHostRelease: true,
    dryRun: status.os === "linux",
    // A Node too old to know this field refuses while busy, as it always has.
    ...(isBusy(status) ? { drainSeconds: DRAIN_SECONDS } : {}),
  };
}

/** Decides whether to ask the Node now, and what to remember either way. */
export function planHostUpdate(
  status: UpdateStatus,
  pin: string | null,
  saved: HostUpdateRecord | undefined,
  now: number,
): { record: HostUpdateRecord | undefined; request: ReturnType<typeof pinnedUpdate> } {
  const newer = newerPin(status, pin);
  if (!newer) return { record: undefined, request: null };
  const record: HostUpdateRecord =
    saved?.version === newer.version
      ? { ...saved }
      : { version: newer.version, since: now, attempts: 0, nextAttemptAt: 0, nextDrainAt: 0 };
  const busy = isBusy(status);
  const due = busy
    ? now >= Math.max(record.since + WAIT_BEFORE_DRAIN_MS, record.nextDrainAt, record.nextAttemptAt)
    : now >= record.nextAttemptAt;
  const request = due ? pinnedUpdate(status, pin, busy) : null;
  if (!request) return { record, request: null };
  if (busy) {
    record.nextDrainAt = now + DRAIN_RETRY_MS;
  } else {
    // Still behind after an attempt means it did not take, so each one waits longer.
    record.nextAttemptAt =
      now + ATTEMPT_RETRY_MS * 2 ** Math.min(record.attempts, MAX_ATTEMPT_BACKOFF_STEPS);
    if (!request.dryRun) record.attempts += 1;
  }
  return { record, request };
}

/** A Node that became busy, or is too old to drain on request, is waiting rather than failing. */
export function isDeferredUpdate(message: string): boolean {
  return /automatic update deferred|already in progress/i.test(message);
}

function updateStateOf(status: UpdateStatus, record: HostUpdateRecord): NodeHostUpdateState {
  if (status.updateState === "draining") return "draining";
  if (["checking", "applying"].includes(status.updateState ?? "")) return "updating";
  if (status.followHostRelease !== true) return "off";
  if (status.os !== "darwin") return "install_there";
  if (status.draining) return "paused";
  if (record.error) return "failed";
  return isBusy(status) ? "waiting_for_jobs" : "due";
}

/** Why a Node is behind this Host's release, for its row. Absent when it is not behind. */
export function describeHostUpdate(
  status: UpdateStatus,
  record: HostUpdateRecord | undefined,
): NodeHostUpdate | undefined {
  if (!record || !newerPin(status, record.version)) return undefined;
  return {
    version: record.version,
    state: updateStateOf(status, record),
    since: new Date(record.since).toISOString(),
    ...(record.error ? { error: record.error } : {}),
  };
}
