import { describe, expect, it } from "vitest";
import { flowStorage, type KeyedStorage, type Lock } from "@/graph-flows/model/flow-storage";
import { STARTER_FLOWS } from "@/graph-flows/model/starters";
import { flowChat } from "./attempt";
import type { ChatFlow } from "./brief";
import { isNews, latestFlowSource, readProposal } from "./proposal";
import { isOwnersThread, type ThreadFacts } from "./thread-check";

const own: ThreadFacts = { id: "remembered", workspaceId: "wks", archivedAt: null, labels: {} };

describe("a flow's chat reopens only the thread the owner's app started", () => {
  it("reopens the remembered thread", () => {
    expect(isOwnersThread(own, "remembered")).toBe(true);
  });

  it.each<[string, ThreadFacts | null]>([
    [
      "another thread that carries the flow's label",
      { ...own, id: "other", labels: { "vorteo.flow-chat": "flow" } },
    ],
    ["a thread an agent created", { ...own, createdByAgentId: "agent" }],
    [
      "a thread with a parent on another Host",
      { ...own, labels: { "paseo.parent-agent-id": "agent", "paseo.parent-server-id": "srv" } },
    ],
    ["an archived thread", { ...own, archivedAt: "2026-12-24T00:00:00.000Z" }],
    ["a thread that is gone", null],
  ])("does not reopen %s", (_name, thread) => {
    expect(isOwnersThread(thread, "remembered")).toBe(false);
  });
});

describe("one first message starts one thread at most", () => {
  /** A chat on real flow storage, with a Host that has only the threads in `made`. */
  function chatOnDevice() {
    const entries = new Map<string, string>();
    const storage = {
      getItem: async (key: string) => entries.get(key) ?? null,
      setItem: async (key: string, value: string) => void entries.set(key, value),
      removeItem: async (key: string) => void entries.delete(key),
      getAllKeys: async () => [...entries.keys()],
    } as KeyedStorage;
    const turns = new Map<string, Promise<unknown>>();
    const lock: Lock = (name, work) => {
      const turn = (turns.get(name) ?? Promise.resolve()).then(work, work);
      turns.set(name, turn);
      return turn;
    };
    const flows = flowStorage(storage, lock, "host");
    const made = new Set<string>();
    const chat = flowChat(
      {
        storage,
        lock,
        read: () => flows.readChat("flow"),
        remember: (uid, threadId) => flows.writeChatThread("flow", uid, threadId),
        find: async (id) => (made.has(id) ? { agentId: id, workspaceId: "wks" } : null),
      },
      "host:flow",
    );
    return { chat, made, storage, uid: async () => (await flows.readChat("flow")).uid };
  }

  it("gives two Sends at the same moment one thread id", async () => {
    const { chat } = chatOnDevice();
    const [one, two] = await Promise.all([chat.start("Hello", null), chat.start("Hello", null)]);
    expect(one).toEqual({ kind: "new", threadId: expect.any(String) });
    expect(two).toEqual(one);
  });

  it("sends into a chat the page recovered while Send was under way", async () => {
    const { chat, made } = chatOnDevice();
    const first = await chat.start("Hello", null);
    if (first.kind !== "new") throw new Error("Expected a new thread");
    // Its answer is lost. The page finds the thread just before the retry decides.
    made.add(first.threadId);
    const [state, same, other] = await Promise.all([
      chat.state(),
      chat.start("Hello", null),
      chat.start("Something else", null),
    ]);
    expect(state).toMatchObject({ remembered: first.threadId, unsent: null });
    const thread = { agentId: first.threadId, workspaceId: "wks" };
    expect(same).toEqual({ kind: "existing", thread, delivered: true });
    expect(other).toEqual({ kind: "existing", thread, delivered: false });
    // Starting over from that very chat is a choice, and makes a thread of its own.
    const over = await chat.start("Hello", first.threadId);
    expect(over).toMatchObject({ kind: "new" });
    expect(over).not.toMatchObject({ threadId: first.threadId });
  });

  it("goes on with a message the page's first version left unanswered", async () => {
    const { chat, storage, uid } = chatOnDevice();
    const threadId = crypto.randomUUID();
    const left = JSON.stringify({ threadId, text: "Hello", at: Date.now() });
    await storage.setItem(`flow-chat-attempt:${await uid()}`, left);
    expect(await chat.state()).toMatchObject({ thread: null, unsent: "Hello" });
    expect(await chat.start("Hello", null)).toEqual({ kind: "new", threadId });
  });
});

describe("a proposal is read from untrusted text", () => {
  const flow = STARTER_FLOWS[0]!;
  const nested = (levels: number) =>
    `${'{"kind":"repeat","tryLimit":3,"items":['.repeat(levels)}${"]}".repeat(levels)}`;

  it.each<[string, string, "flow" | "unreadable"]>([
    ["a real flow", JSON.stringify(flow), "flow"],
    [
      "a flow of over 200,000 characters",
      JSON.stringify({ ...flow, name: "a".repeat(200_000) }),
      "unreadable",
    ],
    [
      "a small flow padded to over 200,000 characters",
      JSON.stringify(flow) + " ".repeat(200_000),
      "unreadable",
    ],
    ["1,500 Repeats inside each other", `{"format":1,"items":[${nested(1500)}]}`, "unreadable"],
  ])("reads %s without throwing", (_name, json, kind) => {
    const text = `Here is my change.\n\n<!-- flow ${json} -->`;
    const source = latestFlowSource([
      { kind: "assistant_message", id: "reply", text, timestamp: new Date(0) },
    ]);
    expect(source && readProposal(source, flow.id)?.kind).toBe(kind);
  });
});

describe("a version the agent says it saved", () => {
  const graph = STARTER_FLOWS[0]!;
  const agents = { ...graph, name: "The agent's" };
  const clean: ChatFlow = {
    id: graph.id,
    name: graph.name,
    graph,
    version: 3,
    basedOn: 3,
    hasDraft: false,
    onHost: true,
  };

  it.each<[string, ChatFlow, boolean]>([
    ["one the Host does not report", clean, false],
    ["one beside the owner's unsaved draft", { ...clean, version: 4, hasDraft: true }, true],
    ["one the page shows", { ...clean, version: 4, basedOn: 4, graph: agents }, true],
    [
      "one the owner has changed since",
      { ...clean, version: 4, basedOn: 4, hasDraft: true },
      false,
    ],
    ["one with a newer version after it", { ...clean, version: 5, basedOn: 5 }, false],
  ])("shows or hides %s", (_name, page, shown) => {
    expect(isNews(agents, 4, page)).toBe(shown);
  });
});
