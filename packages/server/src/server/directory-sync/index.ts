import { randomUUID } from "node:crypto";
import type {
  AgentSnapshotPayload,
  ProjectPlacementPayload,
  SessionOutboundMessage,
  WorkspaceDescriptorPayload,
  WorkspaceProjectDescriptorPayload,
} from "@getpaseo/protocol/messages";
import { type CollectionRead, VersionedCollection } from "./internal/versioned-collection.js";

interface AgentDirectoryEntry {
  agent: AgentSnapshotPayload;
  project: ProjectPlacementPayload;
}

interface DirectorySyncCursor {
  generation?: string;
  afterSeq?: number;
}

export interface DirectorySyncPageRequest {
  limit: number;
  cursor?: string;
}

interface DirectorySyncPageCursorPayload {
  v: 1;
  mode: "snapshot" | "changes";
  generation: string;
  afterSeq?: number;
  removalsThroughSeq?: number;
  lastSeq: number;
  lastId: string;
}

const DIRECTORY_SYNC_PAGE_CURSOR_PREFIX = "dsync1:";

export class DirectorySyncCursorError extends Error {}

export function isDirectorySyncPageCursor(cursor: string | undefined): boolean {
  return typeof cursor === "string" && cursor.startsWith(DIRECTORY_SYNC_PAGE_CURSOR_PREFIX);
}

function encodeDirectorySyncPageCursor(payload: DirectorySyncPageCursorPayload): string {
  return (
    DIRECTORY_SYNC_PAGE_CURSOR_PREFIX +
    Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")
  );
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function parseOptionalNonNegativeInteger(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (!isNonNegativeInteger(value)) {
    throw new DirectorySyncCursorError("Invalid directory sync pagination cursor payload");
  }
  return value;
}

function decodeDirectorySyncPageCursor(token: string): DirectorySyncPageCursorPayload {
  if (!token.startsWith(DIRECTORY_SYNC_PAGE_CURSOR_PREFIX)) {
    throw new DirectorySyncCursorError("Invalid directory sync pagination cursor");
  }
  const encoded = token.slice(DIRECTORY_SYNC_PAGE_CURSOR_PREFIX.length);
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new DirectorySyncCursorError("Malformed directory sync pagination cursor");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DirectorySyncCursorError("Malformed directory sync pagination cursor");
  }
  const record = parsed as Record<string, unknown>;
  const mode = record.mode;
  if (
    record.v !== 1 ||
    (mode !== "snapshot" && mode !== "changes") ||
    !isNonEmptyString(record.generation) ||
    !isNonNegativeInteger(record.lastSeq) ||
    !isNonEmptyString(record.lastId)
  ) {
    throw new DirectorySyncCursorError("Invalid directory sync pagination cursor payload");
  }
  const afterSeq = parseOptionalNonNegativeInteger(record.afterSeq);
  const removalsThroughSeq = parseOptionalNonNegativeInteger(record.removalsThroughSeq);
  return {
    v: 1,
    mode,
    generation: record.generation,
    ...(afterSeq !== undefined ? { afterSeq } : {}),
    ...(removalsThroughSeq !== undefined ? { removalsThroughSeq } : {}),
    lastSeq: record.lastSeq,
    lastId: record.lastId,
  };
}

function resolveEffectiveAgentCursor(
  cursor: DirectorySyncCursor | undefined,
  decodedCursor: DirectorySyncPageCursorPayload | null,
): DirectorySyncCursor {
  if (cursor) return cursor;
  if (decodedCursor?.mode === "changes" && decodedCursor.afterSeq !== undefined) {
    return { generation: decodedCursor.generation, afterSeq: decodedCursor.afterSeq };
  }
  return {};
}

function filterAgentsAfterCursor(
  values: CollectionRead<AgentDirectoryEntry>["values"],
  decodedCursor: DirectorySyncPageCursorPayload | null,
): CollectionRead<AgentDirectoryEntry>["values"] {
  if (!decodedCursor) return values;
  return values.filter(
    (item) =>
      item.seq > decodedCursor.lastSeq ||
      (item.seq === decodedCursor.lastSeq &&
        item.value.agent.id.localeCompare(decodedCursor.lastId) > 0),
  );
}

function resolvePageRemovals(
  removals: CollectionRead<AgentDirectoryEntry>["removals"],
  decodedCursor: DirectorySyncPageCursorPayload | null,
) {
  if (!decodedCursor) return removals;
  if (decodedCursor.removalsThroughSeq === undefined) return [];
  const floor = decodedCursor.removalsThroughSeq;
  return removals.filter((removal) => removal.seq > floor);
}

function toSequencedAgentEntries(
  values: CollectionRead<AgentDirectoryEntry>["values"],
): FetchAgentsResponse["entries"] {
  const entries: FetchAgentsResponse["entries"] = [];
  for (const item of values) {
    entries.push({ ...item.value, syncSeq: item.seq });
  }
  return entries;
}

interface DirectoryVersion {
  generation: string;
  seq: number;
}

type ProjectUpdate = Extract<SessionOutboundMessage, { type: "project.update" }>;
type ProjectListResponse = Extract<
  SessionOutboundMessage,
  { type: "project.list.response" }
>["payload"];
type FetchWorkspacesResponse = Extract<
  SessionOutboundMessage,
  { type: "fetch_workspaces_response" }
>["payload"];
type FetchAgentsResponse = Extract<
  SessionOutboundMessage,
  { type: "fetch_agents_response" }
>["payload"];

/** Daemon-global latest-state sequence owner for the active app directory. */
export class DirectorySyncService {
  private readonly generation: string;
  private readonly projects = new VersionedCollection<WorkspaceProjectDescriptorPayload>({
    getId: (project) => project.projectId,
  });
  private readonly workspaces = new VersionedCollection<WorkspaceDescriptorPayload>({
    getId: (workspace) => workspace.id,
  });
  private readonly agents = new VersionedCollection<AgentDirectoryEntry>({
    getId: (entry) => entry.agent.id,
  });

  constructor(generation = randomUUID()) {
    this.generation = generation;
  }

  synchronizeProjects(
    snapshot: Iterable<WorkspaceProjectDescriptorPayload>,
    cursor: DirectorySyncCursor,
  ): Pick<ProjectListResponse, "projects" | "sync"> {
    this.projects.replaceAll(snapshot);
    const read = this.read(this.projects, cursor);
    return {
      projects: read.values.map(({ seq, value }) => ({ ...value, syncSeq: seq })),
      sync: this.metadata(read),
    };
  }

  synchronizeWorkspaces(
    snapshot: Iterable<WorkspaceDescriptorPayload>,
    cursor: DirectorySyncCursor,
    includeBackground = false,
  ): Pick<FetchWorkspacesResponse, "entries" | "emptyProjects" | "pageInfo" | "sync"> {
    this.workspaces.replaceAll(snapshot);
    const read = this.read(this.workspaces, cursor, includeBackground);
    return {
      entries: read.values.map(({ seq, value }) => ({ ...value, syncSeq: seq })),
      emptyProjects: [],
      pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
      sync: this.metadata(read, includeBackground),
    };
  }

  synchronizeAgents(
    snapshot: Iterable<AgentDirectoryEntry>,
    cursor: DirectorySyncCursor | undefined,
    includeBackground = false,
    page?: DirectorySyncPageRequest,
    filter?: (entry: AgentDirectoryEntry) => boolean,
  ): Pick<FetchAgentsResponse, "entries" | "pageInfo" | "sync"> {
    this.agents.replaceAll(snapshot);
    const generation = this.generationFor(includeBackground);
    const decodedCursor = page?.cursor ? decodeDirectorySyncPageCursor(page.cursor) : null;
    if (decodedCursor && decodedCursor.generation !== generation) {
      throw new DirectorySyncCursorError("Directory sync pagination cursor generation mismatch");
    }
    const effectiveCursor = resolveEffectiveAgentCursor(cursor, decodedCursor);
    const read = this.read(this.agents, effectiveCursor, includeBackground);
    if (decodedCursor && decodedCursor.mode !== read.mode) {
      throw new DirectorySyncCursorError("Directory sync pagination cursor mode mismatch");
    }
    const visibleValues = filter ? read.values.filter((item) => filter(item.value)) : read.values;
    if (!page) {
      return {
        entries: toSequencedAgentEntries(visibleValues),
        pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
        sync: this.metadata(read, includeBackground),
      };
    }
    const values = filterAgentsAfterCursor(visibleValues, decodedCursor);
    const pagedValues = values.slice(0, page.limit);
    const hasMore = values.length > page.limit;
    const last = pagedValues[pagedValues.length - 1];
    const removalsThroughSeq = Math.max(decodedCursor?.removalsThroughSeq ?? 0, read.headSeq);
    const nextCursor =
      hasMore && last
        ? encodeDirectorySyncPageCursor({
            v: 1,
            mode: read.mode,
            generation,
            ...(read.mode === "changes" && effectiveCursor.afterSeq !== undefined
              ? { afterSeq: effectiveCursor.afterSeq }
              : {}),
            removalsThroughSeq,
            lastSeq: last.seq,
            lastId: last.value.agent.id,
          })
        : null;
    const syncMetadata = this.metadata(read, includeBackground);
    return {
      entries: toSequencedAgentEntries(pagedValues),
      pageInfo: {
        nextCursor,
        prevCursor: page.cursor ?? null,
        hasMore,
      },
      sync: {
        ...syncMetadata,
        removals: resolvePageRemovals(syncMetadata.removals, decodedCursor),
      },
    };
  }

  sequenceProjectUpdate(
    update: ProjectUpdate["payload"],
    includeSequence: boolean,
  ): ProjectUpdate["payload"] {
    if (update.kind === "upsert") {
      this.projects.replace(update.project);
    } else {
      this.projects.remove(update.projectId);
    }
    const id = update.kind === "upsert" ? update.project.projectId : update.projectId;
    return this.withVersion(update, includeSequence, this.version(this.projects, id));
  }

  sequenceWorkspaceUpdate<T extends object>(
    payload: T,
    value: WorkspaceDescriptorPayload | null,
    id: string,
    includeSequence: boolean,
    includeBackground = false,
  ): T & Partial<DirectoryVersion> {
    if (value) {
      this.workspaces.replace(value);
    } else {
      this.workspaces.remove(id);
    }
    return this.withVersion(
      payload,
      includeSequence,
      this.version(this.workspaces, id),
      includeBackground,
    );
  }

  sequenceAgentUpdate<T extends object>(
    payload: T,
    value: AgentDirectoryEntry | null,
    id: string,
    includeSequence: boolean,
    includeBackground = false,
  ): T & Partial<DirectoryVersion> {
    if (value) {
      this.agents.replace(value);
    } else {
      this.agents.remove(id);
    }
    return this.withVersion(
      payload,
      includeSequence,
      this.version(this.agents, id),
      includeBackground,
    );
  }

  private metadata(read: CollectionRead<unknown>, includeBackground = false) {
    return {
      generation: this.generationFor(includeBackground),
      headSeq: read.headSeq,
      mode: read.mode,
      ...(read.reason ? { reason: read.reason } : {}),
      removals: read.removals,
    };
  }

  private withVersion<T extends object>(
    payload: T,
    includeSequence: boolean,
    version: DirectoryVersion | null,
    includeBackground = false,
  ): T & Partial<DirectoryVersion> {
    return version && includeSequence
      ? { ...payload, ...version, generation: this.generationFor(includeBackground) }
      : payload;
  }

  private read<T>(
    collection: VersionedCollection<T>,
    cursor: DirectorySyncCursor,
    includeBackground = false,
  ): CollectionRead<T> {
    if (cursor.generation !== this.generationFor(includeBackground)) {
      return collection.readSnapshot(
        cursor.generation === undefined ? "no_cursor" : "generation_changed",
      );
    }
    if (cursor.afterSeq === undefined) {
      return collection.readSnapshot("no_cursor");
    }
    return collection.readAfter(cursor.afterSeq);
  }

  private generationFor(includeBackground: boolean): string {
    return includeBackground ? `${this.generation}:background` : this.generation;
  }

  private version<T>(collection: VersionedCollection<T>, id: string): DirectoryVersion | null {
    const seq = collection.sequenceFor(id);
    return seq === null ? null : { generation: this.generation, seq };
  }
}
