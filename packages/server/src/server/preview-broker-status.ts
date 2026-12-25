import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { readBoundedRegularFile } from "./bounded-file-read.js";
import type { WorkspaceScriptPreview } from "@getpaseo/protocol/messages";

/**
 * The broker's channel. On the Host it is mode 0700 and owned by the daemon's OS user. In
 * Dev it sits in the container's home, so container agents can read, rewrite or replace
 * anything in it: treat what is read here as display data only, never as authority.
 */
export const PREVIEW_CHANNEL_DIRECTORY = join(homedir(), ".local/share/paseo-preview/https");

/**
 * Broker state is stale when the broker has not published for this long, or its
 * reconcile pass has visited no entry for this long. Staleness is judged for the broker
 * as a whole, not per entry: reconcile is round-robin with a 20-second budget per run,
 * so a long pass over many slow entries can leave one unvisited for minutes while the
 * broker is working normally, and flagging it would call healthy previews stale.
 */
const STALE_AFTER_SECONDS = 60;

export function previewBrokerIsStale(
  status: Pick<PreviewBrokerStatus, "publishedAt" | "lastVisitAt" | "services">,
  nowSeconds: number,
): boolean {
  if (nowSeconds - status.publishedAt > STALE_AFTER_SECONDS) return true;
  return status.services.size > 0 && nowSeconds - status.lastVisitAt > STALE_AFTER_SECONDS;
}

/**
 * How old the last published status may be and still say what the installed broker can do.
 * This is not health: STALE_AFTER_SECONDS stays the rule for what the owner sees.
 *
 * What a broker supports changes only when its files are replaced, not when a run is late.
 * One run may spend 40 seconds on requests and 20 on rechecks, overrun both by the check in
 * progress, then wait 10 more, so a loaded Host passes 60 seconds while the broker works.
 * Ten minutes is many such runs, and the same allowance the broker gives a loaded Host
 * before it withdraws a route (PROBE_ONLY_SECONDS in https_broker.py).
 *
 * The gate exists so a retire is not queued for a broker that would reject it. A replaced
 * broker that publishes overwrites this file on its first run, so the window matters only
 * for one that publishes nothing and leaves its predecessor's file behind, or one that has
 * stopped. Being wrong there is safe: a broker refuses an operation it does not know, and
 * any request older than 120 seconds, with a failed receipt and no other effect, and
 * without a receipt the daemon reports the retirement as unconfirmed.
 */
const STATUS_USABLE_SECONDS = 600;
/** Reads of a file the broker may replace mid-read; each replacement is a whole run apart. */
const STATUS_READ_ATTEMPTS = 3;

const STOP_REASONS = new Set([
  "stopped",
  "exited",
  "daemon_restart",
  "config_changed",
  "process_changed",
  "workspace_unavailable",
]);
/** Broker messages are short plain sentences; anything else (a link, markup) is not shown. */
const PLAIN_ERROR = /^[A-Za-z0-9 ;:,.'()_-]{1,160}$/;
/** The broker holds at most 32 reservations; this bounds a file the daemon does not own. */
const MAX_STATUS_BYTES = 256 * 1024;

const seconds = z.number().finite().nonnegative();
const brokerServiceSchema = z.object({
  workspaceId: z.string(),
  service: z.string(),
  desired: z.string().optional(),
  status: z.string().optional(),
  stopReason: z.string().optional(),
  stoppedAt: seconds.optional(),
  restartedAt: seconds.optional(),
  verifiedAt: seconds.optional(),
  checkedAt: seconds.optional(),
  needsReview: z.boolean().optional(),
  error: z.string().max(300).optional(),
});
const brokerCapacitySchema = z.object({
  active: z.number().int().nonnegative(),
  activeLimit: z.number().int().positive(),
  stopped: z.number().int().nonnegative(),
  stoppedLimit: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
const brokerCapabilitiesSchema = z.object({
  retire: z.boolean().optional(),
});
const brokerStatusSchema = z.object({
  version: z.literal(1),
  publishedAt: seconds,
  capabilities: brokerCapabilitiesSchema.optional(),
  capacity: brokerCapacitySchema.optional(),
  services: z.array(z.unknown()).max(256),
});

export type PreviewBrokerCapacityStatus = z.infer<typeof brokerCapacitySchema>;
export type PreviewBrokerService = z.infer<typeof brokerServiceSchema>;

export interface PreviewBrokerStatus {
  /** The broker finished a run; says nothing about whether entries were rechecked. */
  publishedAt: number;
  /** The newest visit to any entry: whether the broker's reconcile pass is moving. */
  lastVisitAt: number;
  /** True only when the running broker consumer positively advertised `capabilities.retire`. */
  supportsRetire: boolean;
  /** Optional broker slot counts published by newer brokers. */
  capacity?: PreviewBrokerCapacityStatus;
  services: Map<string, PreviewBrokerService>;
}

/** "unknown" when no usable status says either way, which is not the same as "unsupported". */
export type PreviewRetireSupport = "supported" | "unsupported" | "unknown";

/** Whether the installed broker accepts `retire`, by its last status up to STATUS_USABLE_SECONDS old. */
export function previewBrokerRetireSupport(
  status: PreviewBrokerStatus | null | undefined,
  nowSeconds = Date.now() / 1000,
): PreviewRetireSupport {
  if (!status || nowSeconds - status.publishedAt > STATUS_USABLE_SECONDS) return "unknown";
  return status.supportsRetire ? "supported" : "unsupported";
}

/** Whether the most recently read broker status positively advertises `retire` support. */
export function cachedPreviewBrokerSupportsRetire(nowSeconds = Date.now() / 1000): boolean {
  return previewBrokerRetireSupport(cached?.status, nowSeconds) === "supported";
}

export function previewServiceKey(workspaceId: string, service: string): string {
  return `${workspaceId}.${service}`;
}

let cached: { file: string; stamp: string; status: PreviewBrokerStatus | null } | null = null;
const inFlight = new Map<string, Promise<PreviewBrokerStatus | null>>();

/**
 * The broker's published state from `preview-status.json`, or null when no broker
 * publishes it (not installed, or older than #586) or the file is unusable. Concurrent
 * callers share one read, and the file is read with readBoundedRegularFile, so a FIFO,
 * a link or an endless file planted in an agent-writable channel cannot block the
 * daemon's file system thread pool or grow its memory.
 *
 * The broker replaces the file on every run, and that read refuses a file replaced between
 * its check and its open, which a stalled event loop makes likely. So a refused read is
 * repeated, each time with every check, and if none succeeds the last status read from this
 * file still stands until it is STATUS_USABLE_SECONDS old. It ages as usual meanwhile.
 */
export function readPreviewBrokerStatus(
  file = join(PREVIEW_CHANNEL_DIRECTORY, "preview-status.json"),
): Promise<PreviewBrokerStatus | null> {
  const pending = inFlight.get(file);
  if (pending) return pending;
  const read = (async () => {
    let result = await readBoundedRegularFile(file, MAX_STATUS_BYTES);
    for (let attempt = 1; !result && attempt < STATUS_READ_ATTEMPTS; attempt += 1) {
      result = await readBoundedRegularFile(file, MAX_STATUS_BYTES);
    }
    if (!result) return lastUsableStatus(file);
    if (cached?.file === file && cached.stamp === result.stamp) return cached.status;
    let status: PreviewBrokerStatus | null;
    try {
      status = parsePreviewBrokerStatus(JSON.parse(result.text));
    } catch {
      status = null;
    }
    cached = { file, stamp: result.stamp, status };
    return status;
  })().finally(() => inFlight.delete(file));
  inFlight.set(file, read);
  return read;
}

function lastUsableStatus(file: string): PreviewBrokerStatus | null {
  const status = cached?.file === file ? cached.status : null;
  if (!status || Date.now() / 1000 - status.publishedAt > STATUS_USABLE_SECONDS) return null;
  return status;
}

function parsePreviewBrokerStatus(json: unknown): PreviewBrokerStatus | null {
  const parsed = brokerStatusSchema.safeParse(json);
  if (!parsed.success) return null;
  const services = new Map<string, PreviewBrokerService>();
  for (const candidate of parsed.data.services) {
    // One malformed entry hides only itself.
    const entry = brokerServiceSchema.safeParse(candidate);
    if (entry.success) {
      services.set(previewServiceKey(entry.data.workspaceId, entry.data.service), entry.data);
    }
  }
  let lastVisitAt = 0;
  for (const entry of services.values()) lastVisitAt = Math.max(lastVisitAt, entry.checkedAt ?? 0);
  return {
    publishedAt: parsed.data.publishedAt,
    lastVisitAt,
    supportsRetire: parsed.data.capabilities?.retire === true,
    ...(parsed.data.capacity ? { capacity: parsed.data.capacity } : {}),
    services,
  };
}

export type PreviewRestartMode = "start" | "restart" | "stop" | "retire";

export interface PreviewRestartOutcome {
  /** "starting" and "stopping" are in flight; the rest are finished. */
  status: "starting" | "stopping" | "failed" | "unconfirmed";
  /** The request this outcome belongs to, so a failed stop never reads as a failed start. */
  mode: PreviewRestartMode;
  error: string | null;
  at: number;
}

const iso = (value: number | undefined): string | null =>
  value === undefined || value <= 0 ? null : new Date(value * 1000).toISOString();

/**
 * One rule for what the owner sees, shared by the scripts list and restart checks.
 * "stopped" comes from the broker's intent or a stopped service; "not_responding" is a
 * preview the broker still wants running whose checks time out or whose server refuses
 * connections. The broker's reason is passed through only as recorded: the daemon never
 * infers a cause of its own.
 */
interface PreviewProjectionInput {
  broker: PreviewBrokerService;
  /** From previewBrokerIsStale(). */
  stale: boolean;
  lifecycle: "running" | "stopped";
  health: "healthy" | "unhealthy" | null;
  restart: PreviewRestartOutcome | null;
}

function previewState(input: PreviewProjectionInput): string {
  const { broker, restart } = input;
  const wantsRunning = broker.desired === "running";
  if (restart?.status === "starting" || (wantsRunning && broker.status === "pending")) {
    return "starting";
  }
  if (!wantsRunning || input.lifecycle !== "running") return "stopped";
  if (broker.status === "ready" && input.health !== "unhealthy") return "ready";
  return "not_responding";
}

/**
 * Why a running preview is not "ready", when the broker says its link is the cause rather than
 * the server: "unverified" while the broker keeps a link whose full checks time out but whose
 * listener still answers, "withdrawn" once it pulled the link after its checks kept timing
 * out. The state stays "not_responding", so an older app reads it as before. A daemon health
 * probe that says unhealthy outranks "unverified": then the server really is not answering.
 */
function linkCheck(input: PreviewProjectionInput, state: string): Partial<WorkspaceScriptPreview> {
  if (state !== "not_responding") return {};
  const { status } = input.broker;
  if (status === "unverified" && input.health !== "unhealthy") return { linkCheck: status };
  if (status === "withdrawn") return { linkCheck: status };
  return {};
}

/** The recorded cause and times of a stop the broker made; none for any other state. */
function stopDetails(broker: PreviewBrokerService): Partial<WorkspaceScriptPreview> {
  const reason =
    broker.stopReason && STOP_REASONS.has(broker.stopReason) ? broker.stopReason : null;
  return {
    ...(reason ? { stopReason: reason } : {}),
    stoppedAt: iso(broker.stoppedAt),
    ...(reason === "daemon_restart" ? { restartedAt: iso(broker.restartedAt) } : {}),
  };
}

function restartDetails(restart: PreviewRestartOutcome | null): Partial<WorkspaceScriptPreview> {
  if (!restart) return {};
  return {
    restart: {
      status: restart.status,
      error: restart.error,
      at: new Date(restart.at * 1000).toISOString(),
      mode: restart.mode,
    },
  };
}

/**
 * One rule for what the owner sees, shared by the scripts list and restart checks.
 * "stopped" comes from the broker's intent or a stopped service; "not_responding" is a
 * preview the broker still wants running whose checks time out or whose server refuses
 * connections. Only causes the broker recorded, from a known set, are passed through:
 * the daemon never infers one, and a forged Dev file cannot add one.
 */
export function projectWorkspaceScriptPreview(
  input: PreviewProjectionInput,
): WorkspaceScriptPreview {
  const { broker } = input;
  const state = previewState(input);
  const wantsRunning = broker.desired === "running";
  const showError =
    Boolean(broker.error) && state !== "ready" && PLAIN_ERROR.test(broker.error ?? "");
  return {
    state,
    ...(state === "stopped" && !wantsRunning ? stopDetails(broker) : {}),
    ...linkCheck(input, state),
    checkedAt: iso(broker.checkedAt),
    // checkedAt marks the entry's last visit, not a successful check.
    stale: input.stale,
    ...(broker.needsReview ? { needsReview: true } : {}),
    ...(showError ? { error: broker.error } : {}),
    ...restartDetails(input.restart),
  };
}

/**
 * Polls the broker's status file and reports workspaces whose preview state changed,
 * including a status going stale, so clients learn of stops without a health probe.
 */
export function watchPreviewBrokerStatus(options: {
  onWorkspaceChanged: (workspaceId: string) => void;
  intervalMs?: number;
  read?: () => Promise<PreviewBrokerStatus | null>;
  nowSeconds?: () => number;
}): () => void {
  const read = options.read ?? (() => readPreviewBrokerStatus());
  const nowSeconds = options.nowSeconds ?? (() => Date.now() / 1000);
  let previous: Map<string, string> | null = null;
  const check = async () => {
    const status = await read();
    const next = new Map<string, string>();
    if (status) {
      const stale = previewBrokerIsStale(status, nowSeconds());
      for (const entry of status.services.values()) {
        // checkedAt moves every cycle; only what the owner would see changes the digest.
        const { checkedAt: _checkedAt, ...shown } = entry;
        const digest = `${next.get(entry.workspaceId) ?? ""}|${JSON.stringify(shown)}:${stale}`;
        next.set(entry.workspaceId, digest);
      }
    }
    // The first read is the baseline: clients already get full state when they connect.
    if (previous) {
      for (const workspaceId of new Set([...previous.keys(), ...next.keys()])) {
        if (previous.get(workspaceId) !== next.get(workspaceId)) {
          options.onWorkspaceChanged(workspaceId);
        }
      }
    }
    previous = next;
  };
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    void check().finally(() => {
      running = false;
    });
  };
  tick();
  const timer = setInterval(tick, options.intervalMs ?? 5_000);
  timer.unref?.();
  return () => clearInterval(timer);
}
