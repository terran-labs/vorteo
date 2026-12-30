/**
 * A live demo of the guest's reading page with made-up data. Development only: it is
 * not compiled, packaged or started by anything.
 *
 * It serves the real page, policy and bundle from gateway-process.ts and
 * build-share-guest.mjs, and stands in for the gateway's `/ws` with a small fake
 * daemon. The fake answers with messages shaped like the ones the daemon's guard
 * delivers to a guest, and every frame it sends is checked against the wire schema, so
 * the demo cannot show the page something the daemon could not send. There is no
 * sign-in, no daemon and no real thread behind it.
 *
 * The page reloads when the client or its style sheet changes.
 *
 * Usage: PASEO_PORT=<port> [PASEO_PREVIEW_ORIGIN=<https origin>] npx tsx scripts/share-guest-demo.ts
 */

import { randomUUID } from "node:crypto";
import { watch } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WSOutboundMessageSchema } from "@getpaseo/protocol/messages";
import { WebSocketServer, type WebSocket } from "ws";
import { readFile } from "node:fs/promises";
import { SESSION_COOKIE } from "../src/server/sharing/gateway/gateway-server.js";
import { staticPage, type GatewayPages } from "../src/server/sharing/gateway/gateway-process.js";
// @ts-expect-error A build script without declarations.
import { buildShareGuest } from "./build-share-guest.mjs";

const port = Number(process.env.PASEO_PORT ?? "8788");
const publicOrigin = process.env.PASEO_PREVIEW_ORIGIN ?? `http://127.0.0.1:${port}`;
const guestSource = fileURLToPath(new URL("../src/server/sharing/gateway/guest/", import.meta.url));
const CHUNK_MS = 350;
const TURN_PAUSE_MS = 6000;
const LIVE_THREAD = "demo-thread-live";
const LONG_THREAD = "demo-thread-long";

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const now = () => new Date().toISOString();
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

/** A workspace the way the guard's `personWorkspace` rebuilds one. */
function demoWorkspace(id: string, name: string, status: string): Json {
  return {
    id,
    name,
    title: name,
    status,
    activityAt: minutesAgo(3),
    createdAt: minutesAgo(9000),
    projectId: "shared",
    projectDisplayName: "Shared with you",
    projectRootPath: "",
    workspaceDirectory: "",
    projectKind: "directory",
    workspaceKind: "directory",
    scripts: [],
    gitRuntime: null,
    githubRuntime: null,
  };
}

/** A thread the way the guard's `personThread` rebuilds one. */
function demoThread(id: string, title: string, status: string, workspaceId?: string): Json {
  return {
    id,
    title,
    status,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    createdAt: minutesAgo(600),
    updatedAt: status === "running" ? now() : minutesAgo(45),
    lastUserMessageAt: minutesAgo(50),
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
    provider: "shared",
    cwd: "",
    model: null,
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    labels: {},
    capabilities: {
      supportsStreaming: false,
      supportsSessionPersistence: false,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
    },
  };
}

const PLACEMENT = {
  projectKey: "shared",
  projectName: "Shared with you",
  workspaceName: null,
  checkout: {
    cwd: "",
    isGit: false,
    currentBranch: null,
    remoteUrl: null,
    worktreeRoot: null,
    isPaseoOwnedWorktree: false,
    mainRepoRoot: null,
  },
};

const WORKSPACES = [
  demoWorkspace("demo-ws-kiln", "Kiln firing schedule", "running"),
  demoWorkspace("demo-ws-letters", "Grant letters", "done"),
];

const THREADS = [
  demoThread(LIVE_THREAD, "Plan the March firing calendar", "running", "demo-ws-kiln"),
  demoThread(LONG_THREAD, "Glaze test log: cone 6 results", "idle", "demo-ws-kiln"),
  demoThread("demo-thread-letter", "Draft the arts council letter", "idle", "demo-ws-letters"),
  demoThread("demo-thread-loose", "Studio open day checklist", "idle"),
];

interface Entry {
  item: Json;
  turnId: string;
  timestamp: string;
  seqStart: number;
  seqEnd: number;
}

/** One thread's saved rows. A streaming reply grows its last row in place. */
class DemoTimeline {
  readonly epoch = randomUUID();
  readonly entries: Entry[] = [];
  private seq = 0;

  add(item: Json, turnId: string): number {
    this.seq += 1;
    const last = this.entries.at(-1);
    const joins =
      last !== undefined &&
      last.turnId === turnId &&
      last.item.type === item.type &&
      (item.type === "assistant_message" || item.type === "reasoning");
    if (joins) {
      last.item = { ...last.item, text: `${String(last.item.text)}${String(item.text)}` };
      last.seqEnd = this.seq;
      return this.seq;
    }
    const held = this.entries.find(
      (entry) => item.type === "tool_call" && entry.item.callId === item.callId,
    );
    if (held) {
      held.item = item;
      held.seqEnd = this.seq;
      return this.seq;
    }
    this.entries.push({
      item,
      turnId,
      timestamp: now(),
      seqStart: this.seq,
      seqEnd: this.seq,
    });
    return this.seq;
  }

  page(direction: string, beforeSeq: number | null, limit: number): Json {
    const pool =
      direction === "before" && beforeSeq !== null
        ? this.entries.filter((entry) => entry.seqEnd < beforeSeq)
        : this.entries;
    const taken = pool.slice(-limit);
    const first = taken.at(0);
    const last = taken.at(-1);
    return {
      direction: direction === "before" ? "before" : "tail",
      projection: "projected",
      epoch: this.epoch,
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 1, maxSeq: this.seq, nextSeq: this.seq + 1 },
      startCursor: first ? { epoch: this.epoch, seq: first.seqStart } : null,
      endCursor: last ? { epoch: this.epoch, seq: last.seqEnd } : null,
      hasOlder: taken.length < pool.length,
      hasNewer: false,
      entries: taken.map((entry) => ({
        provider: "shared",
        item: entry.item,
        turnId: entry.turnId,
        timestamp: entry.timestamp,
        seqStart: entry.seqStart,
        seqEnd: entry.seqEnd,
        sourceSeqRanges: [{ startSeq: entry.seqStart, endSeq: entry.seqEnd }],
        collapsed: [],
      })),
      error: null,
    };
  }
}

function tool(callId: string, name: string, status: string, detail: Json): Json {
  // The wire requires a failed call to say why.
  return {
    type: "tool_call",
    callId,
    name,
    status,
    error: status === "failed" ? "request_failed" : null,
    detail,
  };
}

function seededTimelines(): Map<string, DemoTimeline> {
  const timelines = new Map<string, DemoTimeline>();

  const live = new DemoTimeline();
  live.add(
    {
      type: "user_message",
      text: "We have 14 bisque loads and 9 glaze loads to fit into March. Draft a calendar.",
    },
    "t0",
  );
  live.add(
    {
      type: "assistant_message",
      text: "Here is a first pass.\n\nWeek 1: bisque Monday, Wednesday, Friday.\nWeek 2: glaze Tuesday and Thursday, bisque Saturday.\n\nThe kiln needs a full day to cool between a glaze load and the next one. More detail at https://example.com/kiln-notes (shown as plain text, not a link).",
    },
    "t0",
  );
  timelines.set(LIVE_THREAD, live);

  const long = new DemoTimeline();
  for (let test = 1; test <= 70; test += 1) {
    const turn = `log-${test}`;
    long.add({ type: "user_message", text: `Log test tile ${test}.` }, turn);
    long.add(
      tool(`read-${test}`, "Read", "completed", {
        type: "read",
        filePath: `notes/tile-${test}.md`,
        content: `Tile ${test}\nGlaze: celadon over white slip\nResult: even melt, slight pinholing at the rim`,
      }),
      turn,
    );
    long.add(
      {
        type: "assistant_message",
        text: `Tile ${test} is logged: even melt, slight pinholing at the rim.`,
      },
      turn,
    );
  }
  timelines.set(LONG_THREAD, long);

  const letter = new DemoTimeline();
  letter.add(
    {
      type: "user_message",
      text: "Draft a letter to the arts council asking for the kiln repair grant.",
    },
    "l1",
  );
  letter.add(
    {
      type: "reasoning",
      text: "The council asks for a budget line and a public benefit statement. I will lead with the open studio days.",
    },
    "l1",
  );
  letter.add(
    {
      type: "todo",
      items: [
        { text: "Find last year's letter", completed: true },
        { text: "Draft the new letter", completed: true },
        { text: "Check the budget figure", completed: false },
      ],
    },
    "l1",
  );
  letter.add(
    tool("sh-1", "Shell", "failed", {
      type: "shell",
      command: "wc -w drafts/council-letter.md",
      output: "wc: drafts/council-letter.md: No such file or directory",
      exitCode: 1,
    }),
    "l1",
  );
  // The guard's fixed codes, as a guest receives them: a hidden notice, a switch of
  // account or model, and an error.
  letter.add({ type: "notification", level: "info", message: "notice_hidden" }, "l1");
  letter.add({ type: "notification", level: "info", message: "session_changed" }, "l1");
  letter.add({ type: "error", message: "request_failed" }, "l1");
  letter.add(
    {
      type: "assistant_message",
      text: "I could not find the earlier draft, so I wrote a new one from the notes.",
    },
    "l1",
  );
  timelines.set("demo-thread-letter", letter);

  const loose = new DemoTimeline();
  loose.add({ type: "user_message", text: "What do we still need for the open day?" }, "o1");
  loose.add(
    {
      type: "assistant_message",
      text: "Signs for the glaze room, a sign-in sheet, and someone on the wheel from noon.",
    },
    "o1",
  );
  timelines.set("demo-thread-loose", loose);

  return timelines;
}

const REPLIES = [
  "Moving the second glaze load to Thursday keeps the cooling day free. ",
  "That leaves Saturday for the large platters, which need the slow schedule. ",
  "I have marked the two days the studio is closed, so nothing lands on them.",
];

/** One guest connection: its own copy of the data and a reply that keeps streaming. */
class DemoSession {
  private readonly timelines = seededTimelines();
  private followed = new Set<string>();
  private turn = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly socket: WebSocket) {
    socket.on("message", (data, isBinary) => {
      if (!isBinary) this.receive(String(data));
    });
    socket.on("close", () => clearTimeout(this.timer));
    socket.on("error", () => socket.terminate());
  }

  private send(message: Json): void {
    // A frame the wire schema refuses is a mistake in this demo, and should be loud.
    const frame = WSOutboundMessageSchema.safeParse({ type: "session", message });
    if (!frame.success) {
      process.stderr.write(`Demo frame refused by the wire schema: ${frame.error.message}\n`);
      return;
    }
    if (this.socket.readyState === this.socket.OPEN) this.socket.send(JSON.stringify(frame.data));
  }

  private receive(text: string): void {
    const frame: unknown = JSON.parse(text);
    if (!isRecord(frame)) return;
    if (frame.type === "ping") {
      this.socket.send('{"type":"pong"}');
      return;
    }
    if (frame.type === "hello") {
      this.send({
        type: "status",
        payload: {
          status: "server_info",
          protocolVersion: 1,
          serverId: "demo-server",
          permissions: [],
          features: { ownedSubscriptions: true, binaryChunkingV1: true },
        },
      });
      this.runTurns();
      return;
    }
    if (frame.type === "session" && isRecord(frame.message)) this.answer(frame.message);
  }

  private answer(request: Json): void {
    const requestId = String(request.requestId);
    const subscribe = isRecord(request.subscribe) ? request.subscribe : {};
    const pageInfo = { nextCursor: null, prevCursor: null, hasMore: false };
    switch (request.type) {
      case "fetch_workspaces_request":
        this.send({
          type: "fetch_workspaces_response",
          payload: {
            requestId,
            subscriptionId: subscribe.subscriptionId,
            entries: WORKSPACES,
            emptyProjects: [],
            pageInfo,
          },
        });
        break;
      case "fetch_agents_request":
        this.send({
          type: "fetch_agents_response",
          payload: {
            requestId,
            subscriptionId: subscribe.subscriptionId,
            entries: THREADS.map((agent) => ({ agent, project: PLACEMENT })),
            pageInfo,
          },
        });
        break;
      case "fetch_agent_timeline_request": {
        const agentId = String(request.agentId);
        const timeline = this.timelines.get(agentId);
        if (!timeline) {
          this.send({ type: "rpc_error", payload: { requestId, error: "The request failed" } });
          break;
        }
        const cursor = isRecord(request.cursor) ? Number(request.cursor.seq) : null;
        const limit = typeof request.limit === "number" && request.limit > 0 ? request.limit : 100;
        this.send({
          type: "fetch_agent_timeline_response",
          payload: {
            requestId,
            agentId,
            agent: null,
            ...timeline.page(String(request.direction), cursor, limit),
          },
        });
        break;
      }
      case "agent.timeline.set_subscription.request": {
        const agentIds = Array.isArray(request.agentIds) ? request.agentIds.map(String) : [];
        this.followed = new Set(agentIds);
        this.send({
          type: "agent.timeline.set_subscription.response",
          payload: { requestId, agentIds, subscriptionId: `timeline-${requestId}` },
        });
        break;
      }
      case "subscription.release.request":
        this.send({
          type: "subscription.release.response",
          payload: { requestId, subscriptionId: String(request.subscriptionId) },
        });
        break;
      default:
        // What the daemon's guard would do with anything else a guest sent.
        this.send({ type: "rpc_error", payload: { requestId, error: "The request failed" } });
    }
  }

  private emit(event: Json, seq?: number): void {
    if (!this.followed.has(LIVE_THREAD)) return;
    const timeline = this.timelines.get(LIVE_THREAD);
    this.send({
      type: "agent_stream",
      payload: {
        agentId: LIVE_THREAD,
        event: { provider: "shared", ...event },
        timestamp: now(),
        ...(seq === undefined ? {} : { seq }),
        epoch: timeline?.epoch,
      },
    });
  }

  private row(item: Json, turnId: string): void {
    const seq = this.timelines.get(LIVE_THREAD)?.add(item, turnId);
    this.emit({ type: "timeline", item, turnId }, seq);
  }

  /** The live thread works through one made-up turn after another, a piece at a time. */
  private runTurns(): void {
    this.turn += 1;
    const turnId = `live-${this.turn}`;
    const callId = `call-${this.turn}`;
    const reply = REPLIES[this.turn % REPLIES.length];
    const shell = { type: "shell", command: "node scripts/calendar.mjs --month march" };
    const steps: Array<() => void> = [
      () => this.emit({ type: "turn_started", turnId }),
      () =>
        this.row(
          { type: "user_message", text: `Check the plan again (pass ${this.turn}).` },
          turnId,
        ),
      () => this.row({ type: "reasoning", text: "The cooling day is the constraint. " }, turnId),
      () => this.row({ type: "reasoning", text: "Count the loads against the free days." }, turnId),
      () => this.row(tool(callId, "Shell", "running", shell), turnId),
      () =>
        this.row(
          tool(callId, "Shell", "completed", {
            ...shell,
            output: "14 bisque, 9 glaze, 2 closed days\nfits: yes",
            exitCode: 0,
          }),
          turnId,
        ),
      ...reply
        .split(/(?<= )/)
        .map((word) => () => this.row({ type: "assistant_message", text: word }, turnId)),
      () => this.emit({ type: "turn_completed", turnId }),
    ];
    const next = (index: number) => {
      const step = steps[index];
      if (!step) {
        this.timer = setTimeout(() => this.runTurns(), TURN_PAUSE_MS);
        return;
      }
      step();
      this.timer = setTimeout(() => next(index + 1), CHUNK_MS);
    };
    next(0);
  }
}

const DEMO_NOTE =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Demo</title></head><body><p>This is a demo with made-up data. Signing in and out do nothing here.</p><p><a href="/">Back to the demo</a></p></body></html>';
// Reloads the page when the bundle changes. The page's policy allows this origin's scripts.
const RELOAD_SCRIPT =
  'let seen=null;setInterval(async()=>{try{const v=await(await fetch("/demo-version")).text();if(seen!==null&&v!==seen)location.reload();seen=v}catch{}},1000);';

async function main(): Promise<void> {
  const outDir = await mkdtemp(path.join(tmpdir(), "share-guest-demo-"));
  let version = 0;
  let pages: GatewayPages = { guest: null, publicOrigin };
  const rebuild = async () => {
    try {
      await buildShareGuest({ outDir });
      const [script, style] = await Promise.all([
        readFile(path.join(outDir, "guest.js"), "utf8"),
        readFile(path.join(outDir, "guest.css"), "utf8"),
      ]);
      pages = { guest: { script, style }, publicOrigin };
      version += 1;
    } catch (error) {
      process.stderr.write(`Build failed: ${error instanceof Error ? error.message : "unknown"}\n`);
    }
  };
  await rebuild();
  let pending: NodeJS.Timeout | undefined;
  watch(guestSource, () => {
    clearTimeout(pending);
    pending = setTimeout(() => void rebuild(), 100);
  });

  const server = createServer((request, response) => {
    request.resume();
    const pathname = (request.url ?? "").split("?", 1)[0];
    if (pathname === "/demo-version") {
      response.writeHead(200, { "Cache-Control": "no-store" }).end(String(version));
      return;
    }
    if (pathname === "/demo-reload.js") {
      response.writeHead(200, { "Content-Type": "text/javascript" }).end(RELOAD_SCRIPT);
      return;
    }
    // Every visitor is treated as signed in: the demo has no sign-in to pass.
    const page = staticPage(
      {
        method: "GET",
        url: pathname,
        headers: { cookie: `${SESSION_COOKIE}=demo` },
        clientAddress: null,
      },
      pages,
    );
    if (!page) {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(DEMO_NOTE);
      return;
    }
    for (const [name, value] of page.headers) {
      // The demo may be opened over plain HTTP on this machine.
      if (name !== "Strict-Transport-Security") response.setHeader(name, value);
    }
    const body =
      pathname === "/"
        ? page.body.replace("</body>", '<script src="/demo-reload.js" defer></script></body>')
        : page.body;
    response.writeHead(page.status).end(body);
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    if ((request.url ?? "").split("?", 1)[0] !== "/ws") {
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => new DemoSession(ws));
  });
  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`Guest page demo on ${publicOrigin}\n`);
  });
}

void main();
