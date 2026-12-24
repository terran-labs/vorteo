import type { OrphanedPreviewReservation, PreviewVersion } from "@getpaseo/protocol/previews";
import { previewLinkCheck } from "@/preview-status/describe";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { formatTimeAgo } from "@/utils/time";

export type LivePreviewWorkspaceScript = WorkspaceDescriptor["scripts"][number];

export const LIVE_PREVIEW_STALE_MS = 24 * 60 * 60 * 1000;

export type LivePreviewSortOption = "newest" | "recent" | "alphabetical" | "status";
export type LivePreviewFilterOption = "all" | "running" | "stopped";

export interface LivePreviewRowItem {
  destinations?: LivePreviewRowItem[];
  /** Link publications are historical metadata, never proof of a running revision. */
  publications?: PreviewVersion[];
  key: string;
  serverId: string;
  workspaceId: string | null;
  script: LivePreviewWorkspaceScript | null;
  title: string;
  description: string | null;
  url: string;
  /** Optional project + host context shown in the global sidebar accordion. */
  projectLabel?: string | null;
  workspaceTitle?: string | null;
  hostLabel?: string | null;
  /** Registered live-url artifact version (if present) for deleting/unpinning entries. */
  artifactVersionId?: string;
  artifactLineage?: string;
  artifactAgentId?: string;
  /** True when the agent registered a preview image thumbnail for this live preview. */
  hasThumbnail?: boolean;
  /** Creation timestamp in epoch ms (artifact createdAt or workspace/preview creation fallback). */
  createdAtMs?: number | null;
  /** Latest known usage/activity timestamp in epoch ms from workspace, agents, artifact or broker. */
  lastUsedAtMs?: number | null;
  /** True when this row represents a broker reservation whose workspace is archived or missing. */
  isOrphaned?: boolean;
}

export interface HostPreviewEntry {
  serverId: string;
  workspaces: ReadonlyMap<string, WorkspaceDescriptor>;
  artifactsV2: boolean;
  /** Latest agent activity epoch ms per workspaceId on this host. */
  workspaceLastActivity?: ReadonlyMap<string, number>;
}

export function normalizeOrigin(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function normalizeLiveUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const pathname = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : "/";
    return `${parsed.origin}${pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

export function scriptPublicPreviewUrl(script: LivePreviewWorkspaceScript): string | null {
  return script.preview?.origin ?? script.publicProxyUrl ?? script.proxyUrl ?? null;
}

export function liveUrlLineageKey(version: PreviewVersion): string {
  return `${version.workspaceId ?? version.agentId}\n${version.lineage}`;
}

export function indexLatestLiveUrlsByLineage(
  versions: readonly PreviewVersion[],
): Map<string, PreviewVersion> {
  const latestByLineage = new Map<string, PreviewVersion>();
  for (const version of versions) {
    if (version.kind !== "url" || !version.liveUrl) continue;
    const key = liveUrlLineageKey(version);
    const existing = latestByLineage.get(key);
    if (!existing || isNewerVersion(version, existing)) {
      latestByLineage.set(key, version);
    }
  }
  // A republished bookmark may have a new lineage. Keep the newest exact
  // destination without discarding path, query, fragment or workspace identity.
  const byDestination = new Map<string, PreviewVersion>();
  for (const [key, version] of latestByLineage) {
    const destination = JSON.stringify([version.workspaceId ?? version.agentId, version.liveUrl]);
    const previous = byDestination.get(destination);
    if (previous && !isNewerVersion(version, previous)) {
      latestByLineage.delete(key);
      continue;
    }
    if (previous) latestByLineage.delete(liveUrlLineageKey(previous));
    byDestination.set(destination, version);
  }
  return latestByLineage;
}

function isNewerVersion(candidate: PreviewVersion, current: PreviewVersion): boolean {
  if (candidate.createdAt !== current.createdAt) {
    return candidate.createdAt > current.createdAt;
  }
  return candidate.number > current.number;
}

function workspaceMatchesArtifact(
  version: PreviewVersion,
  workspaceId: string,
  requireExplicitWorkspace: boolean,
): boolean {
  if (version.workspaceId) return version.workspaceId === workspaceId;
  return !requireExplicitWorkspace;
}

/**
 * Selects at most one unconsumed URL artifact lineage belonging to `workspaceId` whose origin
 * matches `scriptUrl`. Exact normalized URL matches take precedence over other paths on the
 * same origin, and ties break toward the newest artifact. Only the chosen lineage is marked
 * consumed so distinct sibling lineages on the same origin remain visible as standalone rows.
 */
function claimMatchingUrlArtifact({
  workspaceId,
  scriptUrl,
  latestByLineage,
  consumedLineageKeys,
  requireExplicitWorkspace,
}: {
  workspaceId: string;
  scriptUrl: string;
  latestByLineage: ReadonlyMap<string, PreviewVersion>;
  consumedLineageKeys: Set<string>;
  requireExplicitWorkspace: boolean;
}): PreviewVersion | undefined {
  const scriptOrigin = normalizeOrigin(scriptUrl);
  if (!scriptOrigin) return undefined;
  const scriptNormalizedUrl = normalizeLiveUrl(scriptUrl);

  let bestKey: string | null = null;
  let bestVersion: PreviewVersion | undefined;
  let bestExact = false;

  for (const [lineageKey, version] of latestByLineage.entries()) {
    if (consumedLineageKeys.has(lineageKey)) continue;
    if (!version.liveUrl) continue;
    if (!workspaceMatchesArtifact(version, workspaceId, requireExplicitWorkspace)) continue;
    if (normalizeOrigin(version.liveUrl) !== scriptOrigin) continue;

    const exact =
      scriptNormalizedUrl !== null && normalizeLiveUrl(version.liveUrl) === scriptNormalizedUrl;
    if (
      !bestVersion ||
      (exact && !bestExact) ||
      (exact === bestExact && isNewerVersion(version, bestVersion))
    ) {
      bestKey = lineageKey;
      bestVersion = version;
      bestExact = exact;
    }
  }

  if (bestKey) consumedLineageKeys.add(bestKey);
  return bestVersion;
}

function resolveProjectLabel(workspace: WorkspaceDescriptor): string {
  return (
    workspace.projectCustomName?.trim() ||
    workspace.projectDisplayName?.trim() ||
    workspace.title?.trim() ||
    workspace.name
  );
}

function previewRank(item: LivePreviewRowItem): number {
  const state = item.script?.preview?.state;
  if (isLivePreviewAnswering(item)) return 0;
  if (state === "starting") return 1;
  if (state === "not_responding") return 2;
  return 3;
}

function artifactDescription(version: PreviewVersion | undefined): string | null {
  return version?.description ?? version?.note ?? null;
}

function parseIsoMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function maxTimestampMs(values: readonly (number | null | undefined)[]): number | null {
  let latest: number | null = null;
  for (const value of values) {
    if (
      typeof value === "number" &&
      Number.isFinite(value) &&
      (latest === null || value > latest)
    ) {
      latest = value;
    }
  }
  return latest;
}

function artifactLastUsedMs(version: PreviewVersion | undefined): number | null {
  if (!version) return null;
  const candidates: (number | null)[] = [parseIsoMs(version.createdAt)];
  if (Array.isArray(version.annotations)) {
    for (const annotation of version.annotations) {
      candidates.push(parseIsoMs(annotation.createdAt));
    }
  }
  return maxTimestampMs(candidates);
}

function scriptLastUsedMs(script: LivePreviewWorkspaceScript | null): number | null {
  const preview = script?.preview;
  if (!preview) return null;
  const restartAt = preview.restart?.mode === "stop" ? null : parseIsoMs(preview.restart?.at);
  return maxTimestampMs([restartAt, parseIsoMs(preview.restartedAt)]);
}

function workspaceLastUsedMs(
  workspace: WorkspaceDescriptor | undefined,
  agentActivityMs: number | null | undefined,
): number | null {
  return maxTimestampMs([
    workspace?.lastUserMessageAt?.getTime(),
    agentActivityMs,
    workspace?.createdAt?.getTime(),
  ]);
}

/** Stable cleanup key for a broker-managed workspace preview. */
export function managedPreviewCleanupKey(
  item: Pick<LivePreviewRowItem, "serverId" | "workspaceId" | "script">,
): string | null {
  if (!item.workspaceId || !item.script) return null;
  return `${item.serverId}:${item.workspaceId}:${item.script.scriptName}`;
}

/** Signature tying a dismissed stopped preview to its specific stop instance. */
export function previewStoppedSignature(item: Pick<LivePreviewRowItem, "script">): string {
  return item.script?.preview?.stoppedAt ?? "";
}

/** True when a managed preview is currently stopped (shut down or exited) and not transitioning. */
export function isLivePreviewStopped(item: Pick<LivePreviewRowItem, "script">): boolean {
  const preview = item.script?.preview;
  if (!preview) return false;
  if (preview.restart?.status === "starting" || preview.restart?.status === "stopping") {
    return false;
  }
  return preview.state === "stopped";
}

/** True when a managed preview is running and can be stopped by batch cleanup. */
export function isLivePreviewRunning(
  item: Pick<LivePreviewRowItem, "workspaceId" | "script">,
): boolean {
  if (!item.workspaceId || !item.script?.preview) return false;
  const { preview, lifecycle } = item.script;
  if (preview.restart?.status === "stopping" || preview.state === "stopped") return false;
  if (preview.state === "starting") return false;
  return (
    lifecycle === "running" && (preview.state === "ready" || preview.state === "not_responding")
  );
}

/**
 * True when a managed preview's link is up as far as anyone knows: ready, or kept by the
 * broker while its checks are slow. This is what the header counts as running, so a row
 * that says "Not responding" is never counted.
 */
export function isLivePreviewAnswering(
  item: Pick<LivePreviewRowItem, "workspaceId" | "script">,
): boolean {
  if (!isLivePreviewRunning(item)) return false;
  const preview = item.script?.preview;
  if (!preview) return false;
  return preview.state === "ready" || previewLinkCheck(preview) === "delayed";
}

/**
 * True for the Running list: every managed preview that is not stopped. A preview being
 * started, restarted or shut down is known to exist, so its row stays where the owner
 * clicked it and reports the transition instead of vanishing.
 */
export function isLivePreviewListedAsRunning(
  item: Pick<LivePreviewRowItem, "workspaceId" | "script">,
): boolean {
  if (!item.workspaceId || !item.script?.preview) return false;
  return !isLivePreviewStopped(item);
}

/** A stopped preview the owner just started keeps its row in the Stopped list until it is up. */
function isStartingFromStopped(item: Pick<LivePreviewRowItem, "script">): boolean {
  const restart = item.script?.preview?.restart;
  return restart?.status === "starting" && restart.mode === "start";
}

export type LivePreviewRowState =
  | "link"
  | "ready"
  | "slow"
  | "starting"
  | "restarting"
  | "stopping"
  | "dead"
  | "stopped";

/**
 * What one row shows. "slow" is a running preview whose link the broker kept while its
 * checks time out: it is up, so it is never struck through or disabled. "dead" covers a
 * preview that is not responding and one that stopped unexpectedly.
 */
export function resolveLivePreviewRowState(
  script: LivePreviewWorkspaceScript | null,
  optimistic: "start" | "restart" | "stop" | null,
): LivePreviewRowState {
  if (optimistic === "restart") return "restarting";
  if (optimistic === "start") return "starting";
  if (optimistic === "stop") return "stopping";
  if (!script?.preview) return "link";
  const { preview, lifecycle } = script;
  if (preview.restart?.status === "starting") {
    return preview.restart.mode === "restart" ? "restarting" : "starting";
  }
  if (preview.state === "starting") return "starting";
  if (preview.restart?.status === "stopping") return "stopping";
  if (preview.state === "ready" && lifecycle === "running") return "ready";
  if (preview.state === "not_responding") {
    return previewLinkCheck(preview) === "delayed" ? "slow" : "dead";
  }
  if (preview.state === "stopped") {
    if (preview.stopReason === "exited" || preview.stopReason === "daemon_restart") return "dead";
    return "stopped";
  }
  return lifecycle === "running" ? "ready" : "stopped";
}

/**
 * Whether the row's link can be opened. Only a preview known to be stopped has no link to
 * try. A failed or slow check never disables the click: the owner decides whether to try
 * a link the checks could not confirm.
 */
export function isLivePreviewRowOpenable(
  state: LivePreviewRowState,
  script: LivePreviewWorkspaceScript | null,
): boolean {
  if (state === "stopped") return false;
  return !(state === "dead" && script?.preview?.state === "stopped");
}

function failedStartCaption(script: LivePreviewWorkspaceScript | null): string | null {
  const restart = script?.preview?.restart;
  if (!restart || (restart.status !== "failed" && restart.status !== "unconfirmed")) return null;
  if (restart.mode === "restart") return "Restart failed";
  if (restart.mode === "start") return "Start failed";
  return null;
}

/** The status words beside a row; null when the row is simply up. */
export function livePreviewRowCaption(
  state: LivePreviewRowState,
  script: LivePreviewWorkspaceScript | null,
  now: Date = new Date(),
): string | null {
  const preview = script?.preview;
  switch (state) {
    case "link":
      return "Saved link";
    case "ready":
      return null;
    case "slow": {
      const verified = preview?.verifiedAt ? Date.parse(preview.verifiedAt) : Number.NaN;
      return Number.isFinite(verified)
        ? `Slow to answer · last good check ${formatTimeAgo(new Date(verified), now)}`
        : "Slow to answer";
    }
    case "starting":
      return "Starting…";
    case "restarting":
      return "Restarting…";
    case "stopping":
      return "Shutting down…";
    case "dead": {
      const failed = failedStartCaption(script);
      if (failed) return failed;
      if (preview?.state !== "not_responding") return "Stopped unexpectedly";
      return previewLinkCheck(preview) === "withdrawn"
        ? "Link paused · checks timing out"
        : "Not responding";
    }
    case "stopped":
      return failedStartCaption(script) ?? "Shut down";
  }
}

/** True when the owner already deleted this stopped preview occurrence from Live previews. */
export function isDismissedStoppedPreview(
  item: Pick<LivePreviewRowItem, "serverId" | "workspaceId" | "script">,
  dismissedStopped: Readonly<Record<string, string>>,
): boolean {
  if (!isLivePreviewStopped(item)) return false;
  const key = managedPreviewCleanupKey(item);
  if (!key || !Object.prototype.hasOwnProperty.call(dismissedStopped, key)) return false;
  return dismissedStopped[key] === previewStoppedSignature(item);
}

/** Filters out stopped managed previews that the owner already dismissed. */
export function filterDismissedStoppedPreviews(
  items: readonly LivePreviewRowItem[],
  dismissedStopped: Readonly<Record<string, string>>,
): LivePreviewRowItem[] {
  return items.filter((item) => !isDismissedStoppedPreview(item, dismissedStopped));
}

/** Resolves the latest usage timestamp across server metadata and client open/start tracking. */
export function resolveLivePreviewLastUsedAt(
  item: LivePreviewRowItem,
  recordedUsage: Readonly<Record<string, number>>,
): number | null {
  const cleanupKey = managedPreviewCleanupKey(item);
  const originKey = normalizeOrigin(item.url);
  return maxTimestampMs([
    item.lastUsedAtMs,
    cleanupKey ? recordedUsage[cleanupKey] : undefined,
    originKey ? recordedUsage[originKey] : undefined,
  ]);
}

/** Returns all currently stopped live preview rows eligible for batch deletion. */
export function selectStoppedLivePreviews(
  items: readonly LivePreviewRowItem[],
): LivePreviewRowItem[] {
  return items.filter((item) => isLivePreviewStopped(item));
}

/**
 * Returns running managed previews whose latest usage/activity timestamp is at least `maxAgeMs`
 * old. Previews with no known timestamp are kept running to avoid stopping fresh previews.
 */
export function selectStaleRunningLivePreviews(
  items: readonly LivePreviewRowItem[],
  recordedUsage: Readonly<Record<string, number>>,
  nowMs: number,
  maxAgeMs = LIVE_PREVIEW_STALE_MS,
): LivePreviewRowItem[] {
  return items.filter((item) => {
    if (!isLivePreviewRunning(item)) return false;
    const lastUsed = resolveLivePreviewLastUsedAt(item, recordedUsage);
    return lastUsed !== null && nowMs - lastUsed >= maxAgeMs;
  });
}

/** Filters live previews by lifecycle bucket (`all`, `running`, or `stopped`). */
export function filterLivePreviews(
  items: readonly LivePreviewRowItem[],
  filter: LivePreviewFilterOption,
): LivePreviewRowItem[] {
  if (filter === "all") return [...items];
  if (filter === "stopped") {
    return items.filter((item) => isLivePreviewStopped(item) || isStartingFromStopped(item));
  }
  return items.filter(isLivePreviewListedAsRunning);
}

function compareNullableDesc(
  left: number | null | undefined,
  right: number | null | undefined,
): number {
  const hasLeft = typeof left === "number" && Number.isFinite(left);
  const hasRight = typeof right === "number" && Number.isFinite(right);
  if (hasLeft && hasRight) return right - left;
  if (hasLeft) return -1;
  if (hasRight) return 1;
  return 0;
}

function compareTitles(left: LivePreviewRowItem, right: LivePreviewRowItem): number {
  return left.title.localeCompare(right.title, undefined, { sensitivity: "base" });
}

/** Sorts live preview rows by newest created (default), recently used, alphabetical, or status. */
export function sortLivePreviews(
  items: readonly LivePreviewRowItem[],
  sort: LivePreviewSortOption,
  recordedUsage: Readonly<Record<string, number>> = {},
): LivePreviewRowItem[] {
  return [...items].sort((left, right) => {
    if (sort === "alphabetical") {
      return (
        compareTitles(left, right) ||
        compareNullableDesc(left.createdAtMs, right.createdAtMs) ||
        left.key.localeCompare(right.key)
      );
    }
    if (sort === "recent") {
      return (
        compareNullableDesc(
          resolveLivePreviewLastUsedAt(left, recordedUsage),
          resolveLivePreviewLastUsedAt(right, recordedUsage),
        ) ||
        compareNullableDesc(left.createdAtMs, right.createdAtMs) ||
        compareTitles(left, right)
      );
    }
    if (sort === "status") {
      return (
        previewRank(left) - previewRank(right) ||
        compareNullableDesc(left.createdAtMs, right.createdAtMs) ||
        compareTitles(left, right)
      );
    }
    // Default ("newest"): newest created first, breaking ties by recent activity then title.
    return (
      compareNullableDesc(left.createdAtMs, right.createdAtMs) ||
      compareNullableDesc(
        resolveLivePreviewLastUsedAt(left, recordedUsage),
        resolveLivePreviewLastUsedAt(right, recordedUsage),
      ) ||
      compareTitles(left, right)
    );
  });
}

function buildManagedScriptRow({
  key,
  serverId,
  workspace,
  script,
  latestByLineage,
  consumedLineageKeys,
  requireExplicitWorkspace,
  hostLabel,
  workspaceActivityMs,
}: {
  key: string;
  serverId: string;
  workspace: WorkspaceDescriptor;
  script: LivePreviewWorkspaceScript;
  latestByLineage: ReadonlyMap<string, PreviewVersion>;
  consumedLineageKeys: Set<string>;
  requireExplicitWorkspace: boolean;
  hostLabel?: string;
  workspaceActivityMs?: number | null;
}): LivePreviewRowItem | null {
  if (script.type !== "service" || !script.preview) return null;
  const url = scriptPublicPreviewUrl(script);
  if (!url) return null;
  const meta = claimMatchingUrlArtifact({
    workspaceId: workspace.id,
    scriptUrl: url,
    latestByLineage,
    consumedLineageKeys,
    requireExplicitWorkspace,
  });
  return {
    key,
    serverId,
    workspaceId: workspace.id,
    script,
    title: meta?.title ?? script.scriptName,
    description: artifactDescription(meta),
    url: meta?.liveUrl ?? url,
    ...(hostLabel !== undefined
      ? {
          projectLabel: resolveProjectLabel(workspace),
          workspaceTitle: workspace.title ?? workspace.name,
          hostLabel,
        }
      : {}),
    artifactVersionId: meta?.id,
    artifactLineage: meta?.lineage,
    artifactAgentId: meta?.agentId,
    hasThumbnail: Boolean(meta?.hasThumbnail),
    createdAtMs:
      parseIsoMs(meta?.createdAt) ??
      workspace.createdAt?.getTime() ??
      scriptLastUsedMs(script) ??
      parseIsoMs(script.preview?.stoppedAt),
    lastUsedAtMs: maxTimestampMs([
      scriptLastUsedMs(script),
      artifactLastUsedMs(meta),
      workspaceLastUsedMs(workspace, workspaceActivityMs),
    ]),
  };
}

function buildStandaloneUrlRow({
  key,
  serverId,
  workspaceId,
  version,
  workspace,
  hostLabel,
  workspaceActivityMs,
}: {
  key: string;
  serverId: string;
  workspaceId: string | null;
  version: PreviewVersion;
  workspace?: WorkspaceDescriptor;
  hostLabel?: string;
  workspaceActivityMs?: number | null;
}): LivePreviewRowItem | null {
  if (!version.liveUrl) return null;
  return {
    key,
    serverId,
    workspaceId,
    script: null,
    title: version.title,
    description: artifactDescription(version),
    url: version.liveUrl,
    ...(hostLabel !== undefined
      ? {
          projectLabel: workspace ? resolveProjectLabel(workspace) : (version.agentTitle ?? null),
          workspaceTitle: workspace ? (workspace.title ?? workspace.name) : null,
          hostLabel,
        }
      : {}),
    artifactVersionId: version.id,
    artifactLineage: version.lineage,
    artifactAgentId: version.agentId,
    hasThumbnail: Boolean(version.hasThumbnail),
    createdAtMs: parseIsoMs(version.createdAt) ?? workspace?.createdAt?.getTime() ?? null,
    lastUsedAtMs: maxTimestampMs([
      artifactLastUsedMs(version),
      workspaceLastUsedMs(workspace, workspaceActivityMs),
    ]),
  };
}

/**
 * Combines a workspace's managed Tailscale preview services with any `kind: "url"` artifact
 * entries so every active or crashed/stopped live preview shows its agent-provided title and
 * description, distinct same-origin artifact lineages are preserved once each, and another
 * workspace's metadata is never borrowed.
 */
export function collectWorkspaceLivePreviews({
  serverId,
  workspace,
  urlVersions,
}: {
  serverId: string;
  workspace: WorkspaceDescriptor | undefined;
  urlVersions: readonly PreviewVersion[];
}): LivePreviewRowItem[] {
  const latestByLineage = indexLatestLiveUrlsByLineage(urlVersions);
  const consumedLineageKeys = new Set<string>();
  const rows: LivePreviewRowItem[] = [];

  if (workspace) {
    for (const script of workspace.scripts) {
      const row = buildManagedScriptRow({
        key: `script:${workspace.id}:${script.scriptName}`,
        serverId,
        workspace,
        script,
        latestByLineage,
        consumedLineageKeys,
        requireExplicitWorkspace: false,
      });
      if (row) rows.push(row);
    }
  }

  for (const [lineageKey, version] of latestByLineage.entries()) {
    if (consumedLineageKeys.has(lineageKey)) continue;
    const row = buildStandaloneUrlRow({
      key: `url:${version.id}`,
      serverId,
      workspaceId: workspace?.id ?? version.workspaceId ?? null,
      version,
    });
    if (row) rows.push(row);
  }

  return rows;
}

function buildOrphanedReservationRow({
  serverId,
  hostLabel,
  orphan,
}: {
  serverId: string;
  hostLabel: string;
  orphan: OrphanedPreviewReservation;
}): LivePreviewRowItem {
  const isRunning = orphan.state === "ready" || orphan.state === "not_responding";
  const script: LivePreviewWorkspaceScript = {
    scriptName: orphan.service,
    type: "service",
    hostname: "",
    port: null,
    localProxyUrl: null,
    publicProxyUrl: orphan.origin ?? null,
    proxyUrl: orphan.origin ?? null,
    lifecycle: isRunning ? "running" : "stopped",
    health: null,
    exitCode: null,
    terminalId: null,
    preview: {
      state: orphan.state,
      origin: orphan.origin ?? null,
      stopReason: orphan.stopReason ?? "workspace_unavailable",
      stoppedAt: orphan.stoppedAt ?? null,
      error: orphan.error ?? null,
    },
  };
  const stoppedMs = parseIsoMs(orphan.stoppedAt);
  return {
    key: `${serverId}:orphan:${orphan.workspaceId}:${orphan.service}`,
    serverId,
    workspaceId: orphan.workspaceId,
    script,
    title: orphan.service,
    description: "Archived thread reservation",
    url: orphan.origin ?? "",
    projectLabel: "Archived thread",
    workspaceTitle: orphan.workspaceId,
    hostLabel,
    createdAtMs: stoppedMs,
    lastUsedAtMs: stoppedMs,
    isOrphaned: true,
  };
}

/** Only services and broker reservations have a lifecycle. A published URL can
 * decorate its own workspace's service or supply a deep link, never create a service. */
export function collectHostLivePreviews(
  entry: HostPreviewEntry,
  hostLabel: string,
  metaVersions: readonly PreviewVersion[],
  orphanedReservations: readonly OrphanedPreviewReservation[] = [],
): LivePreviewRowItem[] {
  const latestByLineage = indexLatestLiveUrlsByLineage(metaVersions);
  const consumedLineageKeys = new Set<string>();
  const rows: LivePreviewRowItem[] = [];

  for (const workspace of entry.workspaces.values()) {
    const workspaceActivityMs = entry.workspaceLastActivity?.get(workspace.id) ?? null;
    for (const script of workspace.scripts) {
      const row = buildManagedScriptRow({
        key: `${entry.serverId}:${workspace.id}:${script.scriptName}`,
        serverId: entry.serverId,
        workspace,
        script,
        latestByLineage,
        consumedLineageKeys,
        requireExplicitWorkspace: true,
        hostLabel,
        workspaceActivityMs,
      });
      if (row) rows.push(row);
    }
  }

  attachServiceLinks(entry, hostLabel, rows, latestByLineage, consumedLineageKeys, metaVersions);

  for (const orphan of orphanedReservations) {
    if (entry.workspaces.has(orphan.workspaceId)) continue;
    rows.push(buildOrphanedReservationRow({ serverId: entry.serverId, hostLabel, orphan }));
  }

  return rows;
}

function attachServiceLinks(
  entry: HostPreviewEntry,
  hostLabel: string,
  rows: LivePreviewRowItem[],
  latestByLineage: ReadonlyMap<string, PreviewVersion>,
  consumed: ReadonlySet<string>,
  versions: readonly PreviewVersion[],
): void {
  const services = new Map<string, LivePreviewRowItem>();
  const key = (workspaceId: string, origin: string) => JSON.stringify([workspaceId, origin]);
  for (const row of rows) {
    const origin = normalizeOrigin(row.url);
    if (row.workspaceId && origin) services.set(key(row.workspaceId, origin), row);
  }
  for (const version of versions) {
    if (version.kind !== "url" || !version.workspaceId) continue;
    const origin = normalizeOrigin(version.liveUrl);
    if (!origin) continue;
    const service = services.get(key(version.workspaceId, origin));
    if (service) (service.publications ??= []).push(version);
  }
  for (const row of rows) {
    row.publications?.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.number - a.number);
  }
  for (const [lineageKey, version] of latestByLineage) {
    if (consumed.has(lineageKey) || !version.workspaceId) continue;
    const origin = normalizeOrigin(version.liveUrl);
    if (!origin) continue;
    const service = services.get(key(version.workspaceId, origin));
    if (!service) continue;
    const link = buildStandaloneUrlRow({
      key: `${entry.serverId}:url:${version.id}`,
      serverId: entry.serverId,
      workspaceId: version.workspaceId,
      version,
      workspace: entry.workspaces.get(version.workspaceId),
      workspaceActivityMs: entry.workspaceLastActivity?.get(version.workspaceId),
      hostLabel,
    });
    if (!link) continue;
    (service.destinations ??= []).push(link);
    service.lastUsedAtMs = maxTimestampMs([service.lastUsedAtMs, link.lastUsedAtMs]);
  }
}

export function collectGlobalLivePreviews(
  hostEntries: readonly HostPreviewEntry[],
  hostLabels: ReadonlyMap<string, string>,
  metaByHost: ReadonlyMap<string, readonly PreviewVersion[]>,
  orphansByHost?: ReadonlyMap<string, readonly OrphanedPreviewReservation[]>,
): LivePreviewRowItem[] {
  const collected: LivePreviewRowItem[] = [];
  const hostsWithPreviews = new Set<string>();
  for (const entry of hostEntries) {
    const label = hostLabels.get(entry.serverId) ?? entry.serverId;
    const rows = collectHostLivePreviews(
      entry,
      label,
      metaByHost.get(entry.serverId) ?? [],
      orphansByHost?.get(entry.serverId) ?? [],
    );
    if (rows.length > 0) hostsWithPreviews.add(entry.serverId);
    collected.push(...rows);
  }
  if (hostsWithPreviews.size <= 1) {
    for (const item of collected) item.hostLabel = null;
  }
  return sortLivePreviews(collected, "newest");
}
