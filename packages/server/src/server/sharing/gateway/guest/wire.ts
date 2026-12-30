/**
 * What the guest's page reads from the daemon and what it keeps of it.
 *
 * The page is served by the share gateway to a signed-in guest and talks to the daemon
 * through the gateway's `/ws`. It holds no schema library: every inbound frame is
 * `unknown` and is read here field by field into the few shapes the page draws. A
 * field this file does not name is never shown, whatever the daemon sent.
 *
 * Nothing here touches the document, so it runs under a plain test.
 */

type Json = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordOf(value: unknown): Json {
  return isRecord(value) ? value : {};
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function listOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/** A shared workspace as listed. */
export interface Place {
  id: string;
  name: string;
  status: string;
}

/** A shared thread as listed. `workspaceId` is null for a thread shared on its own. */
export interface Thread {
  id: string;
  title: string;
  status: string;
  workspaceId: string | null;
  updatedAt: string;
  needsAttention: boolean;
}

/** One drawn row of a timeline. */
export type Row =
  | { kind: "user" | "assistant" | "reasoning"; text: string; turnId: string }
  | { kind: "tool"; callId: string; name: string; status: string; summary: string; detail: string }
  | { kind: "todo"; items: ReadonlyArray<{ text: string; done: boolean }> }
  | { kind: "note"; tone: "info" | "error"; text: string };

export interface Cursor {
  epoch: string;
  seq: number;
}

export interface TimelinePage {
  requestId: string;
  agentId: string;
  direction: "tail" | "before" | "after";
  epoch: string;
  rows: Row[];
  startCursor: Cursor | null;
  endCursor: Cursor | null;
  hasOlder: boolean;
  failed: boolean;
}

export type TurnState = "started" | "completed" | "failed" | "canceled";

/** Everything the page acts on. Any other frame reads as null and is ignored. */
export type Inbound =
  | { type: "ready" }
  | { type: "places"; places: Place[]; cut: boolean }
  | { type: "threads"; threads: Thread[]; cut: boolean }
  | { type: "place"; place: Place }
  | { type: "place_gone"; id: string }
  | { type: "thread"; thread: Thread }
  | { type: "thread_gone"; id: string }
  | { type: "page"; page: TimelinePage }
  | { type: "live_row"; agentId: string; seq: number | null; row: Row }
  | { type: "turn"; agentId: string; state: TurnState }
  | { type: "replaced"; agentId: string }
  | { type: "refused"; requestId: string };

/** The guard's notice for a thread that moved to another account or model. */
const SESSION_CHANGED = "session_changed";

/** Long tool output is cut for display. The rest stays unread on the wire side. */
export const DETAIL_CHARS_LIMIT = 20_000;

function clipped(text: string): string {
  if (text.length <= DETAIL_CHARS_LIMIT) return text;
  return `${text.slice(0, DETAIL_CHARS_LIMIT)}\n(shortened)`;
}

function readPlace(value: unknown): Place | null {
  const from = recordOf(value);
  const id = textOf(from.id);
  if (id === "") return null;
  return {
    id,
    name: textOf(from.title) || textOf(from.name) || "Workspace",
    status: textOf(from.status),
  };
}

function readThread(value: unknown): Thread | null {
  const from = recordOf(value);
  const id = textOf(from.id);
  if (id === "") return null;
  return {
    id,
    title: textOf(from.title) || "Untitled thread",
    status: textOf(from.status),
    workspaceId: textOf(from.workspaceId) || null,
    updatedAt: textOf(from.updatedAt),
    needsAttention: from.requiresAttention === true,
  };
}

function readCursor(value: unknown): Cursor | null {
  const from = recordOf(value);
  if (typeof from.epoch !== "string" || typeof from.seq !== "number") return null;
  return { epoch: from.epoch, seq: from.seq };
}

function toolSummary(detail: Json, name: string): string {
  switch (detail.type) {
    case "shell":
      return textOf(detail.command);
    case "read":
    case "edit":
    case "write":
      return textOf(detail.filePath);
    case "search":
      return textOf(detail.query);
    case "fetch":
      return textOf(detail.url);
    case "sub_agent":
      return textOf(detail.description);
    case "plain_text":
      return textOf(detail.label);
    case "worktree_setup":
      return textOf(detail.branchName);
    default:
      return name;
  }
}

function toolDetail(detail: Json): string {
  switch (detail.type) {
    case "shell":
      return textOf(detail.output);
    case "read":
    case "write":
    case "search":
      return textOf(detail.content);
    case "edit":
      return textOf(detail.unifiedDiff) || textOf(detail.newString);
    case "fetch":
      return textOf(detail.result);
    case "plain_text":
    case "plan":
      return textOf(detail.text);
    case "worktree_setup":
      return textOf(detail.log);
    default:
      return "";
  }
}

/**
 * A timeline item as a drawn row, or null for one this page does not draw.
 *
 * The daemon's guard replaces some text with fixed codes (person-session-guard.ts):
 * an error's message, a switch of account or model, and every other notice. The first
 * two are drawn as one plain sentence each. A hidden notice draws nothing.
 */
export function readRow(item: unknown, turnId = ""): Row | null {
  const from = recordOf(item);
  switch (from.type) {
    case "user_message":
      return { kind: "user", text: textOf(from.text), turnId };
    case "assistant_message":
      return { kind: "assistant", text: textOf(from.text), turnId };
    case "reasoning":
      return { kind: "reasoning", text: textOf(from.text), turnId };
    case "tool_call": {
      const detail = recordOf(from.detail);
      const name = textOf(from.name) || "Tool";
      return {
        kind: "tool",
        callId: textOf(from.callId),
        name,
        status: textOf(from.status),
        summary: toolSummary(detail, name),
        detail: clipped(toolDetail(detail)),
      };
    }
    case "todo": {
      const items = listOf(from.items).map((entry) => {
        const task = recordOf(entry);
        return { text: textOf(task.text), done: task.completed === true };
      });
      return { kind: "todo", items };
    }
    case "error":
      // The guard sends one fixed code in place of the error's text.
      return { kind: "note", tone: "error", text: "The agent reported an error." };
    case "notification":
      // Only the switch notice is drawn. The guard's code for a hidden notice, and any
      // text this page does not know, draws nothing.
      return from.message === SESSION_CHANGED
        ? { kind: "note", tone: "info", text: "The thread continued on another account or model." }
        : null;
    case "compaction":
      return { kind: "note", tone: "info", text: "Earlier conversation was summarized here." };
    default:
      return null;
  }
}

function readPage(payload: Json): TimelinePage {
  const rows: Row[] = [];
  for (const entry of listOf(payload.entries)) {
    const from = recordOf(entry);
    const row = readRow(from.item, textOf(from.turnId));
    if (row) rows.push(row);
  }
  const direction = payload.direction;
  return {
    requestId: textOf(payload.requestId),
    agentId: textOf(payload.agentId),
    direction: direction === "before" || direction === "after" ? direction : "tail",
    epoch: textOf(payload.epoch),
    rows,
    startCursor: readCursor(payload.startCursor),
    endCursor: readCursor(payload.endCursor),
    hasOlder: payload.hasOlder === true,
    failed: typeof payload.error === "string",
  };
}

function kept<T>(values: readonly unknown[], read: (value: unknown) => T | null): T[] {
  const out: T[] = [];
  for (const value of values) {
    const item = read(value);
    if (item) out.push(item);
  }
  return out;
}

const TURN_STATES: Readonly<Record<string, TurnState>> = {
  turn_started: "started",
  turn_completed: "completed",
  turn_failed: "failed",
  turn_canceled: "canceled",
};

function readStream(payload: Json): Inbound | null {
  const agentId = textOf(payload.agentId);
  const event = recordOf(payload.event);
  const eventType = textOf(event.type);
  if (eventType === "timeline") {
    const row = readRow(event.item, textOf(event.turnId));
    const seq = typeof payload.seq === "number" ? payload.seq : null;
    return row ? { type: "live_row", agentId, seq, row } : null;
  }
  const state = Object.hasOwn(TURN_STATES, eventType) ? TURN_STATES[eventType] : undefined;
  return state ? { type: "turn", agentId, state } : null;
}

function readSessionMessage(message: Json): Inbound | null {
  const payload = recordOf(message.payload);
  switch (message.type) {
    case "status":
      return payload.status === "server_info" ? { type: "ready" } : null;
    case "fetch_workspaces_response":
      return {
        type: "places",
        places: kept(listOf(payload.entries), readPlace),
        cut: recordOf(payload.pageInfo).hasMore === true,
      };
    case "fetch_agents_response":
      return {
        type: "threads",
        threads: kept(listOf(payload.entries), (entry) => readThread(recordOf(entry).agent)),
        cut: recordOf(payload.pageInfo).hasMore === true,
      };
    case "workspace_update": {
      if (payload.kind === "remove") return { type: "place_gone", id: textOf(payload.id) };
      const place = readPlace(payload.workspace);
      return place ? { type: "place", place } : null;
    }
    case "agent_update": {
      if (payload.kind === "remove") return { type: "thread_gone", id: textOf(payload.agentId) };
      const thread = readThread(payload.agent);
      return thread ? { type: "thread", thread } : null;
    }
    case "fetch_agent_timeline_response":
      return { type: "page", page: readPage(payload) };
    case "agent_stream":
      return readStream(payload);
    case "agent.timeline.replacement":
      return { type: "replaced", agentId: textOf(payload.agentId) };
    case "rpc_error":
      return { type: "refused", requestId: textOf(payload.requestId) };
    default:
      return null;
  }
}

/** One text frame from the socket as something to act on, or null. Never throws. */
export function readFrame(text: string): Inbound | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const frame = recordOf(parsed);
  if (frame.type !== "session") return null;
  return readSessionMessage(recordOf(frame.message));
}

/** The open thread's timeline as the page holds it. */
export interface Timeline {
  agentId: string;
  rows: Row[];
  /** Where an older page starts, or null when nothing older can be asked for. */
  oldest: Cursor | null;
  hasOlder: boolean;
  /** The highest sequence number already drawn. A live row at or below it is a repeat. */
  maxSeq: number;
  running: boolean;
  failed: boolean;
  loaded: boolean;
}

export function emptyTimeline(agentId: string): Timeline {
  return {
    agentId,
    rows: [],
    oldest: null,
    hasOlder: false,
    maxSeq: -1,
    running: false,
    failed: false,
    loaded: false,
  };
}

/** A fetched page folded in: a tail page replaces what is held, an older page goes in front. */
export function withPage(timeline: Timeline, page: TimelinePage): Timeline {
  if (page.agentId !== timeline.agentId) return timeline;
  if (page.failed) return { ...timeline, failed: true, loaded: true };
  if (page.direction === "before") {
    return {
      ...timeline,
      rows: [...page.rows, ...timeline.rows],
      oldest: page.startCursor,
      hasOlder: page.hasOlder,
    };
  }
  return {
    ...timeline,
    rows: page.rows,
    oldest: page.startCursor,
    hasOlder: page.hasOlder,
    maxSeq: page.endCursor?.seq ?? -1,
    failed: false,
    loaded: true,
  };
}

/**
 * A live row folded in the way the daemon's own projection folds saved rows: message
 * and reasoning text arrives in pieces that join the row before it, and a tool call
 * arrives again as it progresses. The page asks for the tail again when a turn ends,
 * so a piece joined wrongly here is corrected then.
 */
export function withLiveRow(timeline: Timeline, row: Row, seq: number | null): Timeline {
  if (seq !== null && seq <= timeline.maxSeq) return timeline;
  const maxSeq = seq ?? timeline.maxSeq;
  const rows = [...timeline.rows];
  const last = rows.at(-1);
  if (
    (row.kind === "assistant" || row.kind === "reasoning") &&
    last?.kind === row.kind &&
    last.turnId === row.turnId
  ) {
    rows[rows.length - 1] = { ...last, text: last.text + row.text };
    return { ...timeline, rows, maxSeq };
  }
  if (row.kind === "tool" && row.callId !== "") {
    const at = rows.findLastIndex((held) => held.kind === "tool" && held.callId === row.callId);
    const held = at === -1 ? undefined : rows[at];
    if (held?.kind === "tool") {
      rows[at] = {
        ...row,
        summary: row.summary || held.summary,
        detail: row.detail || held.detail,
      };
      return { ...timeline, rows, maxSeq };
    }
  }
  rows.push(row);
  return { ...timeline, rows, maxSeq };
}

/** The text of a hello frame. The ID is the browser's own random value and proves nothing. */
export function helloFrame(clientId: string): string {
  return JSON.stringify({ type: "hello", clientId, clientType: "browser", protocolVersion: 1 });
}

/**
 * Everything this page ever sends after hello. Each is one of the operations a guest
 * may send (person-operations.ts); the daemon's guard decides, not this list.
 */
export const requests = {
  places: (requestId: string, subscriptionId: string) => ({
    type: "fetch_workspaces_request",
    requestId,
    subscribe: { subscriptionId },
  }),
  threads: (requestId: string, subscriptionId: string) => ({
    type: "fetch_agents_request",
    requestId,
    subscribe: { subscriptionId },
  }),
  tail: (requestId: string, agentId: string, limit: number) => ({
    type: "fetch_agent_timeline_request",
    requestId,
    agentId,
    direction: "tail",
    limit,
    projection: "projected",
  }),
  older: (requestId: string, agentId: string, cursor: Cursor, limit: number) => ({
    type: "fetch_agent_timeline_request",
    requestId,
    agentId,
    direction: "before",
    cursor,
    limit,
    projection: "projected",
  }),
  follow: (requestId: string, agentIds: readonly string[]) => ({
    type: "agent.timeline.set_subscription.request",
    requestId,
    agentIds,
  }),
  release: (requestId: string, subscriptionId: string) => ({
    type: "subscription.release.request",
    requestId,
    subscriptionId,
  }),
} as const;

export function sessionFrame(message: Readonly<Record<string, unknown>>): string {
  return JSON.stringify({ type: "session", message });
}
