/**
 * The guest's reading page: the shared workspaces and threads, and one thread's
 * timeline as it grows. Served by the share gateway to a signed-in guest, bundled by
 * scripts/build-share-guest.mjs, and run under a policy that allows no inline script
 * and no connection but this origin's.
 *
 * It can only read. It has no composer and sends nothing but the listing, timeline and
 * subscription requests in wire.ts. Text from the daemon reaches the document through
 * `textContent` alone, so nothing a thread says becomes markup or a link.
 */

import {
  emptyTimeline,
  helloFrame,
  readFrame,
  requests,
  sessionFrame,
  withLiveRow,
  withPage,
  type Inbound,
  type Place,
  type Row,
  type Thread,
  type Timeline,
} from "./wire.js";

const CLIENT_ID_KEY = "vorteo.share.clientId";
const PAGE_ROWS = 100;
const PING_MS = 25_000;
const RETRY_MS = [1000, 2000, 5000, 10_000, 30_000];
// The gateway's close when the daemon ends the session: signed out, removed or expired.
const CLOSE_SESSION_ENDED = 4403;
const CLOSE_POLICY = 1008;
const THREAD_HASH = "#t=";
// A refused upgrade, such as an expired cookie, looks like any failed connection.
// After this many in a row without one success the page stops and offers the sign-in.
const FAILURES_BEFORE_STOP = 5;
const NEAR_BOTTOM_PX = 120;

type Phase = "connecting" | "ready" | "retrying" | "stopped" | "ended";

interface State {
  phase: Phase;
  failures: number;
  listed: boolean;
  places: Map<string, Place>;
  threads: Map<string, Thread>;
  cut: boolean;
  open: Timeline | null;
  loadingOlder: boolean;
}

const state: State = {
  phase: "connecting",
  failures: 0,
  listed: false,
  places: new Map(),
  threads: new Map(),
  cut: false,
  open: null,
  loadingOlder: false,
};

let socket: WebSocket | null = null;
let requestCount = 0;
let pingTimer: number | undefined;
/** This connection's list subscriptions, released when the next connection replaces them. */
let subscriptions: string[] = [];
/** The rows last drawn, to redraw only the ones that changed. */
let drawnRows: readonly Row[] = [];
let drawnThreadId: string | null = null;
/** The newest request for the open thread's rows. Its refusal means the thread cannot be read. */
let tailRequestId: string | null = null;

/**
 * A random value made here and kept so a reload resumes the same daemon session
 * instead of opening another. It names nothing and proves nothing: the daemon binds a
 * session to the person the cookie signs in.
 */
function clientId(): string {
  const fresh = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return `guest-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  };
  try {
    const held = localStorage.getItem(CLIENT_ID_KEY);
    if (held && /^guest-[0-9a-f]{32}$/.test(held)) return held;
    const made = fresh();
    localStorage.setItem(CLIENT_ID_KEY, made);
    return made;
  } catch {
    // Storage is off in some private windows. The page still works for this visit.
    return fresh();
  }
}

function nextId(): string {
  requestCount += 1;
  return `g${requestCount}`;
}

function send(message: Readonly<Record<string, unknown>>): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(sessionFrame(message));
}

function connect(): void {
  const address = `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws`;
  const opened = new WebSocket(address);
  socket = opened;
  opened.addEventListener("open", () => opened.send(helloFrame(clientId())));
  opened.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    const inbound = readFrame(event.data);
    if (inbound) receive(inbound);
  });
  opened.addEventListener("close", (event) => {
    if (socket !== opened) return;
    socket = null;
    window.clearInterval(pingTimer);
    if (event.code === CLOSE_SESSION_ENDED || event.code === CLOSE_POLICY) {
      state.phase = "ended";
      draw();
      return;
    }
    state.failures += 1;
    if (state.failures >= FAILURES_BEFORE_STOP) {
      state.phase = "stopped";
      draw();
      return;
    }
    state.phase = "retrying";
    window.setTimeout(connect, RETRY_MS[Math.min(state.failures - 1, RETRY_MS.length - 1)]);
    draw();
  });
}

function startSession(): void {
  state.phase = "ready";
  state.failures = 0;
  for (const subscriptionId of subscriptions) send(requests.release(nextId(), subscriptionId));
  const placesId = `places-${nextId()}`;
  const threadsId = `threads-${nextId()}`;
  subscriptions = [placesId, threadsId];
  send(requests.places(nextId(), placesId));
  send(requests.threads(nextId(), threadsId));
  if (state.open) follow(state.open.agentId);
  window.clearInterval(pingTimer);
  pingTimer = window.setInterval(() => {
    if (socket?.readyState === WebSocket.OPEN) socket.send('{"type":"ping"}');
  }, PING_MS);
}

function readTail(agentId: string): void {
  tailRequestId = nextId();
  send(requests.tail(tailRequestId, agentId, PAGE_ROWS));
}

function follow(agentId: string): void {
  send(requests.follow(nextId(), [agentId]));
  readTail(agentId);
}

/** The lists and their changes. False for anything else. */
function receiveDirectory(inbound: Inbound): boolean {
  switch (inbound.type) {
    case "places":
      state.places = new Map(inbound.places.map((place) => [place.id, place]));
      state.cut ||= inbound.cut;
      return true;
    case "threads":
      state.threads = new Map(inbound.threads.map((thread) => [thread.id, thread]));
      state.cut ||= inbound.cut;
      state.listed = true;
      return true;
    case "place":
      state.places.set(inbound.place.id, inbound.place);
      return true;
    case "place_gone":
      state.places.delete(inbound.id);
      return true;
    case "thread":
      state.threads.set(inbound.thread.id, inbound.thread);
      return true;
    case "thread_gone":
      state.threads.delete(inbound.id);
      return true;
    default:
      return false;
  }
}

/** Rows and turns of the open thread. Anything about another thread is ignored. */
function receiveTimeline(inbound: Inbound): void {
  const open = state.open;
  switch (inbound.type) {
    case "page": {
      if (!open) return;
      state.open = withPage(open, inbound.page);
      if (inbound.page.direction !== "before") break;
      // Earlier rows go in above. The reader stays on the row they were looking at.
      state.loadingOlder = false;
      const heightBefore = document.body.scrollHeight;
      draw();
      window.scrollBy(0, document.body.scrollHeight - heightBefore);
      return;
    }
    case "live_row":
      if (open?.agentId !== inbound.agentId) return;
      state.open = withLiveRow(open, inbound.row, inbound.seq);
      break;
    case "turn":
      if (open?.agentId !== inbound.agentId) return;
      state.open = { ...open, running: inbound.state === "started" };
      // The saved rows are the record. Reading them again corrects anything joined live.
      if (inbound.state !== "started") readTail(inbound.agentId);
      break;
    case "replaced":
      if (open?.agentId === inbound.agentId) readTail(inbound.agentId);
      return;
    case "refused":
      state.loadingOlder = false;
      if (open && inbound.requestId === tailRequestId)
        state.open = { ...open, failed: true, loaded: true };
      break;
    default:
      return;
  }
  draw();
}

function receive(inbound: Inbound): void {
  if (inbound.type === "ready") startSession();
  else if (!receiveDirectory(inbound)) return receiveTimeline(inbound);
  draw();
}

/** The thread the address names, or null for the list. */
function addressedThread(): string | null {
  if (!location.hash.startsWith(THREAD_HASH)) return null;
  try {
    return decodeURIComponent(location.hash.slice(THREAD_HASH.length)) || null;
  } catch {
    // A mangled address, such as a lone percent sign, names no thread.
    return null;
  }
}

function route(): void {
  const threadId = addressedThread();
  if (threadId === (state.open?.agentId ?? null)) return;
  state.loadingOlder = false;
  if (threadId === null) {
    state.open = null;
    send(requests.follow(nextId(), []));
  } else {
    state.open = emptyTimeline(threadId);
    follow(threadId);
  }
  draw();
  window.scrollTo(0, 0);
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const STATUS_WORDS: Readonly<Record<string, string>> = {
  initializing: "Starting",
  idle: "Idle",
  running: "Working",
  error: "Stopped on an error",
  closed: "Closed",
};

function statusWord(status: string): string {
  return Object.hasOwn(STATUS_WORDS, status) ? STATUS_WORDS[status] : "";
}

function connectionNotice(): HTMLElement | null {
  if (state.phase === "ready") return null;
  const notice = el("p", "notice");
  if (state.phase === "ended") {
    notice.append("Your session ended. ");
  } else if (state.phase === "stopped") {
    notice.append("Cannot connect. Reload this page, or ");
  } else if (state.phase === "retrying" && state.failures >= 2) {
    notice.append("Cannot connect. Trying again. If this stays, ");
  } else {
    notice.textContent = "Connecting";
    return notice;
  }
  const again = el("a", "", "sign in again");
  again.href = "/auth/start";
  notice.append(again, ".");
  return notice;
}

function threadLink(thread: Thread): HTMLElement {
  const item = el("li", "thread");
  const link = el("a", "thread-title", thread.title);
  link.href = `${THREAD_HASH}${encodeURIComponent(thread.id)}`;
  const status = el("span", `status status-${thread.status === "running" ? "on" : "off"}`);
  status.textContent = statusWord(thread.status);
  item.append(link, status);
  return item;
}

function threadGroup(title: string, threads: Thread[]): HTMLElement {
  const group = el("section", "group");
  group.append(el("h2", "", title));
  if (threads.length === 0) {
    group.append(el("p", "empty", "No threads here yet."));
    return group;
  }
  const list = el("ul", "threads");
  const newestFirst = [...threads].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  list.append(...newestFirst.map(threadLink));
  group.append(list);
  return group;
}

function listView(): HTMLElement[] {
  if (!state.listed) return [el("p", "empty", "Loading")];
  const threads = [...state.threads.values()];
  const places = [...state.places.values()].sort((a, b) => a.name.localeCompare(b.name));
  const views = places.map((place) =>
    threadGroup(
      place.name,
      threads.filter((thread) => thread.workspaceId === place.id),
    ),
  );
  const loose = threads.filter(
    (thread) => thread.workspaceId === null || !state.places.has(thread.workspaceId),
  );
  if (loose.length > 0) views.push(threadGroup("Threads", loose));
  if (views.length === 0) views.push(el("p", "empty", "Nothing is shared with you right now."));
  if (state.cut) views.push(el("p", "empty", "The list is long, so some entries are not shown."));
  return views;
}

function rowView(row: Row, wasOpen: boolean): HTMLElement {
  switch (row.kind) {
    case "user":
    case "assistant": {
      const view = el("article", `row row-${row.kind}`);
      view.append(
        el("div", "who", row.kind === "user" ? "Message" : "Reply"),
        el("pre", "text", row.text),
      );
      return view;
    }
    case "reasoning":
      return folded("row row-reasoning", "Thinking", row.text, wasOpen);
    case "tool": {
      const title =
        row.summary && row.summary !== row.name ? `${row.name}: ${row.summary}` : row.name;
      const status = row.status === "completed" ? "" : ` (${row.status})`;
      return folded(`row row-tool tool-${row.status}`, `${title}${status}`, row.detail, wasOpen);
    }
    case "todo": {
      const view = el("article", "row row-todo");
      const list = el("ul", "todo");
      for (const task of row.items) list.append(el("li", task.done ? "done" : "", task.text));
      view.append(el("div", "who", "Tasks"), list);
      return view;
    }
    case "note":
      return el("p", `row row-note note-${row.tone}`, row.text);
  }
}

/** A row that opens to show more. Without more to show it is one plain line. */
function folded(className: string, title: string, body: string, wasOpen: boolean): HTMLElement {
  if (body === "") return el("p", `${className} line`, title);
  const view = el("details", className);
  view.open = wasOpen;
  view.append(el("summary", "line", title), el("pre", "text", body));
  return view;
}

/** Redraws only the rows that changed, so an open row stays open while a reply streams. */
function syncRows(container: HTMLElement, rows: readonly Row[]): void {
  for (let index = 0; index < rows.length; index += 1) {
    const current = container.children.item(index);
    if (current && drawnRows[index] === rows[index]) continue;
    const wasOpen = current instanceof HTMLDetailsElement && current.open;
    const view = rowView(rows[index], wasOpen);
    if (current) current.replaceWith(view);
    else container.append(view);
  }
  while (container.children.length > rows.length) container.lastElementChild?.remove();
  drawnRows = rows;
}

function threadView(app: HTMLElement, timeline: Timeline): void {
  const thread = state.threads.get(timeline.agentId);
  const isSameThread = drawnThreadId === timeline.agentId && app.querySelector(".rows") !== null;
  if (!isSameThread) {
    const back = el("a", "back", "All threads");
    back.href = "#";
    const older = el("button", "older", "Show earlier");
    older.type = "button";
    older.addEventListener("click", () => {
      const open = state.open;
      if (!open?.oldest || state.loadingOlder) return;
      state.loadingOlder = true;
      send(requests.older(nextId(), open.agentId, open.oldest, PAGE_ROWS));
      draw();
    });
    app.replaceChildren(
      back,
      el("h2", "thread-heading"),
      el("p", "notice-slot"),
      older,
      el("div", "rows"),
      el("p", "working"),
      el("p", "read-only", "You can read this thread. You cannot send messages."),
    );
    drawnRows = [];
    drawnThreadId = timeline.agentId;
  }
  const part = (selector: string) => app.querySelector<HTMLElement>(selector);
  const heading = part(".thread-heading");
  if (heading) heading.textContent = thread?.title ?? "Thread";
  const slot = part(".notice-slot");
  if (slot) {
    const notice = connectionNotice();
    let text = "";
    if (timeline.failed) text = "This thread cannot be shown. It may no longer be shared with you.";
    else if (!timeline.loaded) text = "Loading";
    if (notice) slot.replaceChildren(notice);
    else slot.textContent = text;
    slot.hidden = notice === null && text === "";
  }
  const older = part(".older");
  if (older) {
    older.hidden = !timeline.hasOlder || timeline.oldest === null;
    older.textContent = state.loadingOlder ? "Loading" : "Show earlier";
  }
  const rows = part(".rows");
  if (rows) syncRows(rows, timeline.rows);
  const working = part(".working");
  if (working) {
    const isWorking = timeline.running || thread?.status === "running";
    working.textContent = isWorking ? "Working" : "";
    working.hidden = !isWorking;
  }
}

function draw(): void {
  const app = document.getElementById("app");
  if (!app) return;
  const wasNearBottom =
    window.innerHeight + window.scrollY >= document.body.scrollHeight - NEAR_BOTTOM_PX;
  if (state.open) {
    threadView(app, state.open);
    // Follow a growing thread only for a reader already at its end.
    if (wasNearBottom && state.open.loaded) window.scrollTo(0, document.body.scrollHeight);
    return;
  }
  drawnThreadId = null;
  drawnRows = [];
  const notice = connectionNotice();
  app.replaceChildren(...(notice ? [notice] : []), ...listView());
}

window.addEventListener("hashchange", route);
connect();
route();
draw();
