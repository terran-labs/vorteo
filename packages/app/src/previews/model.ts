import type {
  PreviewAnnotation,
  PreviewGallery,
  PreviewVariantSet,
  PreviewVersion,
} from "@getpaseo/protocol/previews";
import { getPaseoToolLeafName } from "@getpaseo/protocol/tool-name-normalization";
import type { ToolCallItem } from "@/types/stream";

/** Pure gallery shaping for the Previews card. Nothing here talks to the daemon. */

export type PreviewScope = "thread" | "all";
export type PreviewSort = "newest" | "rating";

/** One gallery tile: every version that shares a lineage key, newest first. */
export interface PreviewLineage {
  lineage: string;
  newest: PreviewVersion;
  versions: PreviewVersion[];
}

export interface PreviewVariantGroup {
  set: PreviewVariantSet;
  options: PreviewVersion[];
}

function createdMs(version: PreviewVersion): number {
  const ms = Date.parse(version.createdAt);
  return Number.isFinite(ms) ? ms : 0;
}

function newestFirst(left: PreviewVersion, right: PreviewVersion): number {
  return right.number - left.number || createdMs(right) - createdMs(left);
}

/**
 * The gallery the daemon sends already holds only this workspace's previews, so "all" is
 * the whole workspace and "thread" narrows it to what this thread published.
 */
export function scopeVersions(
  versions: readonly PreviewVersion[],
  scope: PreviewScope,
  agentId: string,
): PreviewVersion[] {
  return scope === "all" ? [...versions] : versions.filter((v) => v.agentId === agentId);
}

export function groupByLineage(versions: readonly PreviewVersion[]): PreviewLineage[] {
  const groups = new Map<string, PreviewVersion[]>();
  for (const version of versions) {
    const group = groups.get(version.lineage);
    if (group) group.push(version);
    else groups.set(version.lineage, [version]);
  }
  return Array.from(groups, ([lineage, group]) => {
    const sorted = group.toSorted(newestFirst);
    return { lineage, newest: sorted[0], versions: sorted };
  });
}

/** Newest: by the newest version's time. Rating: highest first, unrated last, ties by time. */
export function sortLineages(lineages: readonly PreviewLineage[], sort: PreviewSort) {
  return lineages.toSorted((left, right) => {
    const byTime = createdMs(right.newest) - createdMs(left.newest);
    if (sort === "newest") return byTime;
    const leftRating = left.newest.rating ?? 0;
    const rightRating = right.newest.rating ?? 0;
    return rightRating - leftRating || byTime;
  });
}

/** Variant sets with at least one option in view, options in the set's own order. */
export function variantGroups(
  gallery: PreviewGallery,
  versions: readonly PreviewVersion[],
): PreviewVariantGroup[] {
  const byId = new Map(versions.map((version) => [version.id, version]));
  return gallery.variantSets.flatMap((set) => {
    const options = set.versionIds.flatMap((id) => byId.get(id) ?? []);
    return options.length > 0 ? [{ set, options }] : [];
  });
}

export function withRating(
  gallery: PreviewGallery,
  versionId: string,
  rating: number | null,
): PreviewGallery {
  return {
    ...gallery,
    versions: gallery.versions.map((v) => (v.id === versionId ? { ...v, rating } : v)),
  };
}

/** The tile's star tap: tapping the current rating clears it. */
export function nextRating(current: number | null, tapped: number): number | null {
  return current === tapped ? null : tapped;
}

/** Short, plain-text label for where a comment points. Selection text is untrusted. */
export function annotationLocation(annotation: PreviewAnnotation): string {
  const selection = annotation.selection;
  if (!selection || selection.kind === "page") return "Whole page";
  if (selection.kind === "region") return "Region";
  const text = selection.text?.replace(/\s+/g, " ").trim();
  if (text) return text.length > 60 ? `${text.slice(0, 59)}…` : text;
  return selection.tag ? `<${selection.tag}> element` : "Element";
}

// ---- Live links and their managed previews ------------------------------------------

/** The least of a workspace script that matching reads. */
export interface LiveLinkScript {
  scriptName: string;
  type?: "script" | "service";
  preview?: { origin?: string | null } | undefined;
}

export interface LiveLinkMatch<S extends LiveLinkScript> {
  workspaceId: string;
  script: S;
}

/**
 * The one managed preview a live link belongs to, by exact origin equality with the broker's
 * reserved origin, never a prefix or host-only comparison. A link whose origin more than one
 * service claims, anywhere on this host, matches nothing, so a forged or stale reservation can
 * cost a badge but never show the wrong preview's state or act on it.
 */
export function matchLivePreview<S extends LiveLinkScript>(
  liveUrl: string | null | undefined,
  workspaces: Iterable<{ workspaceId: string; scripts: readonly S[] }>,
): LiveLinkMatch<S> | null {
  if (!liveUrl) return null;
  let origin: string;
  try {
    const url = new URL(liveUrl);
    if (url.protocol !== "https:") return null;
    origin = url.origin;
  } catch {
    return null;
  }
  let found: LiveLinkMatch<S> | null = null;
  for (const workspace of workspaces) {
    for (const script of workspace.scripts) {
      if (script.type !== "service" || script.preview?.origin !== origin) continue;
      if (found) return null;
      found = { workspaceId: workspace.workspaceId, script };
    }
  }
  return found;
}

// ---- Daemon HTTP routes ----------------------------------------------------------------

function route(base: string, path: string): string {
  return new URL(path, base).toString();
}

/**
 * Why a tile shows an icon instead of a picture. Live links and PDFs are never rendered;
 * a frozen page has no thumbnail when the daemon cannot run its sandboxed renderer, which
 * is usual inside a container.
 */
export function placeholderReason(version: Pick<PreviewVersion, "kind">): string {
  if (version.kind === "url") return "Live page";
  if (version.kind === "pdf") return "PDF";
  if (version.kind === "model") return "3D model";
  return "No thumbnail here";
}

export function thumbnailUrl(base: string, versionId: string): string {
  return route(base, `/api/previews/thumb/${encodeURIComponent(versionId)}`);
}

/** The frozen snapshot. `bare` hides the review toolbar inside the in-app zoom. */
export function snapshotUrl(base: string, versionId: string, bare: boolean): string {
  const url = route(base, `/api/previews/snap/${encodeURIComponent(versionId)}/`);
  return bare ? `${url}?bare=1` : url;
}

/** Direct URL to a frozen 3D model entry so relative .gltf buffers resolve inside its snapshot. */
export function modelSnapshotUrl(
  base: string,
  version: Pick<PreviewVersion, "id" | "entry">,
): string {
  if (!version.entry) return snapshotUrl(base, version.id, true);
  const encodedEntry = version.entry.split("/").map(encodeURIComponent).join("/");
  return route(base, `/api/previews/snap/${encodeURIComponent(version.id)}/${encodedEntry}`);
}

function isHttpsOrHttp(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Where the paired browser lands: the version's review page, or a live version's own page.
 * Only these two targets are ever produced, so an agent cannot steer the pairing elsewhere
 * except to the live URL it published for that version.
 */
export function pairTarget(version: PreviewVersion): string {
  if (version.kind === "url" && version.liveUrl && isHttpsOrHttp(version.liveUrl))
    return version.liveUrl;
  return `/api/previews/view/${encodeURIComponent(version.id)}`;
}

/** Resolve only the exact version returned for this thread's workspace. */
export function requireArtifactVersion(gallery: PreviewGallery, versionId: string): PreviewVersion {
  const version = gallery.versions.find((candidate) => candidate.id === versionId);
  if (!version) throw new Error("This artifact is not in this workspace, or it has been removed.");
  return version;
}

/** Pairs the owner's browser with a one-time ticket in the fragment, then continues on. */
export function buildPairUrl(base: string, ticket: string, version: PreviewVersion): string {
  const fragment = `ticket=${encodeURIComponent(ticket)}&next=${encodeURIComponent(pairTarget(version))}`;
  return `${route(base, "/api/previews/pair")}#${fragment}`;
}

const PUBLISH_TOOL_NAMES = new Set(["publish_artifact", "publish_preview"]);
const VERSION_ID = /^[A-Za-z0-9_-]{16,64}$/;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parsedText(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * The version a publish_artifact call created, read from its tool output. Claude wraps the
 * parsed result as `{ output }`; Codex keeps the MCP result, with `structuredContent` or only
 * a JSON text block. Anything else, including a failed call, yields null.
 */
/** True for publish_artifact and its alias, as Claude or Codex names them. */
export function isPublishArtifactToolName(toolName: string): boolean {
  const leaf = getPaseoToolLeafName(toolName);
  return leaf !== null && PUBLISH_TOOL_NAMES.has(leaf);
}

export function publishedArtifactVersionId(toolName: string, output: unknown): string | null {
  if (!isPublishArtifactToolName(toolName)) return null;
  const wrapper = asRecord(parsedText(output));
  if (!wrapper) return null;
  const firstText = Array.isArray(wrapper.content)
    ? asRecord(wrapper.content.find((block) => asRecord(block)?.type === "text"))?.text
    : undefined;
  const candidates = [
    asRecord(parsedText(wrapper.output)),
    asRecord(wrapper.structuredContent),
    asRecord(parsedText(firstText)),
    wrapper,
  ];
  for (const candidate of candidates) {
    const versionId = candidate?.versionId;
    if (typeof versionId === "string" && VERSION_ID.test(versionId)) return versionId;
  }
  return null;
}

/** The artifact version a timeline tool call published, or null for any other row. */
export function publishedArtifactOfToolCall(item: Pick<ToolCallItem, "payload">): string | null {
  const { payload } = item;
  if (payload.source === "agent") {
    const { name, detail } = payload.data;
    return publishedArtifactVersionId(name, detail.type === "unknown" ? detail.output : null);
  }
  return publishedArtifactVersionId(payload.data.toolName, payload.data.result);
}
