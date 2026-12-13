import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { runPluginClientBundle, type PluginClientRuntime } from "@/plugins/evaluate";
import { transformTimelineItem, type TimelineItemTransform } from "@/plugins/timeline/model";
import type { InstalledPlugin } from "@/plugins/types";
import {
  applyStreamEvent,
  getStreamItemMessageId,
  hydrateStreamState,
  type StreamItem,
  type ToolCallItem,
  type UserMessageItem,
} from "@/types/stream";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { updateUsageLimitExpansion } from "@/usage-limit/model";
import { buildAgentStreamRenderModel } from "./model";
import { createStreamPresentation } from "./presentation";
import { createReadingAnchor } from "./reading-anchor";

const runtime = {
  paseo: {},
  async rpc() {},
  openSettings() {},
  openSurface() {},
  openPanel() {},
  addHeaderButton() {
    return { update() {}, remove() {} };
  },
  addComposerPill() {
    return { update() {}, remove() {} };
  },
} as unknown as PluginClientRuntime;

function installProbe(
  itemType: "user_message" | "assistant_message" | "tool_call" | "reasoning",
  condition = "true",
): InstalledPlugin {
  const clientBundle = `(function() {
    return { default: function(client) {
      client.addTimelineTransformer({
        id: "probe",
        query: { itemType: ${JSON.stringify(itemType)} },
        transform: function({ item, phase }) {
          if (!(${condition})) return undefined;
          return {
            items: [{
              type: "plugin",
              kind: "probe",
              version: 1,
              data: item.type === "tool_call"
                ? { callId: item.callId, name: item.name, status: item.status,
                    detail: item.detail, ...(item.metadata ? { metadata: item.metadata } : {}), error: item.error, phase: phase }
                : { text: item.text, phase: phase }
            }]
          };
        }
      });
      return function() {};
    } };
  })`;
  const evaluated = runPluginClientBundle("probe-plugin", clientBundle, runtime);
  return {
    ...evaluated,
    serverId: "host-1",
    clientBundle,
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    queryClient: new QueryClient(),
    paseo: {} as InstalledPlugin["paseo"],
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
  };
}

function installedTransform(plugin: InstalledPlugin): TimelineItemTransform {
  return (input) => transformTimelineItem({ ...input, plugins: [plugin] });
}

function toolCall(callId: string, name: string): ToolCallItem {
  return {
    kind: "tool_call",
    id: `tool-${callId}`,
    timestamp: new Date("2026-01-01T00:00:00.000Z"),
    payload: {
      source: "agent",
      data: {
        provider: "codex",
        callId,
        name,
        status: "completed",
        error: null,
        detail: { type: "unknown", input: { callId }, output: { callId } },
      },
    },
  };
}

function pluginData(items: StreamItem[]): unknown[] {
  return items.flatMap((item) => (item.kind === "plugin" ? [item.data] : []));
}

const presentationOptions = {
  display: "collapseToolCalls" as const,
  expandedTurnHostIds: new Set<string>(),
  isTurnActive: true,
};

function streamHarness(transform?: TimelineItemTransform) {
  let state: { tail: StreamItem[]; head: StreamItem[] } = { tail: [], head: [] };
  const present = createStreamPresentation();
  return {
    send(event: AgentStreamEventPayload) {
      state = applyStreamEvent({ ...state, event, timestamp: new Date(1000) });
      return this.render();
    },
    render(nextTransform = transform) {
      return present({ ...presentationOptions, ...state, transform: nextTransform });
    },
    source: () => state,
  };
}

function assistant(text: string, messageId = "message-1"): AgentStreamEventPayload {
  return {
    type: "timeline",
    provider: "claude",
    item: { type: "assistant_message", messageId, text },
  };
}

function rows(result: { tail: StreamItem[]; head: StreamItem[] }): StreamItem[] {
  return [...result.tail, ...result.head];
}

describe("whole-message Markdown presentation", () => {
  it("keeps paragraphs, fences and quotes in one progressively updated row", () => {
    const present = createStreamPresentation();
    const text = "First paragraph.\n\nSecond paragraph.\n\n```ts\nconst n = 1;\n```\n\n> Quote";
    for (const length of [10, 30, text.length]) {
      const source = hydrateStreamState([
        { event: assistant(text.slice(0, length)), timestamp: new Date(1000) },
      ]);
      const result = present({
        ...presentationOptions,
        tail: [],
        head: source,
        transform: undefined,
      });
      expect(rows(result)).toEqual(source);
    }
  });
});

describe("stream presentation through installed plugins", () => {
  it("offers every source tool call to an installed transformer in Overview mode", () => {
    const calls = [toolCall("call-1", "bash"), toolCall("call-2", "read")];
    const rendered = createStreamPresentation()({
      ...presentationOptions,
      tail: calls,
      head: [],
      transform: installedTransform(installProbe("tool_call")),
    });
    expect(pluginData([...rendered.tail, ...rendered.head])).toMatchObject([
      { callId: "call-1", name: "bash", phase: "complete" },
      { callId: "call-2", name: "read", phase: "complete" },
    ]);
  });

  it.each([
    { type: "turn_completed", provider: "claude" },
    { type: "turn_canceled", provider: "claude", reason: "test cancellation" },
    { type: "turn_failed", provider: "claude", error: "test failure" },
  ] satisfies AgentStreamEventPayload[])(
    "streams accumulated assistant text with one identity through $type",
    (completion) => {
      const harness = streamHarness(installedTransform(installProbe("assistant_message")));
      const first = rows(harness.send(assistant("Header")));
      const fullText = "Header\n\n\n# Body\n\n```ts\nconst x = 1;\n\nconst y = 2;\n```\n";
      const live = rows(harness.send(assistant(fullText.slice("Header".length))));
      const completed = rows(harness.send(completion));

      expect(pluginData(first)).toEqual([{ text: "Header", phase: "streaming" }]);
      expect(pluginData(live)).toEqual([{ text: fullText, phase: "streaming" }]);
      expect(pluginData(completed)).toEqual([{ text: fullText, phase: "complete" }]);
      expect(live.map((item) => item.id)).toEqual(first.map((item) => item.id));
      expect(completed.map((item) => item.id)).toEqual(first.map((item) => item.id));
      expect(rows(harness.source())).toMatchObject([{ kind: "assistant_message", text: fullText }]);
    },
  );

  it("addresses a prompt a plugin replaced by the prompt's own id", () => {
    const harness = streamHarness(installedTransform(installProbe("user_message")));
    const rendered = rows(
      harness.send({
        type: "timeline",
        provider: "claude",
        item: { type: "user_message", messageId: "prompt-1", text: "Earlier prompt" },
      }),
    );
    const source = rows(harness.source());

    expect(source).toMatchObject([{ kind: "user_message", id: "prompt-1" }]);
    expect(rendered).toMatchObject([{ kind: "plugin", id: "probe-plugin/prompt-1/0" }]);
    // The chat outline jumps to the source id; the row it lands on is the plugin's.
    expect(rendered.map(getStreamItemMessageId)).toEqual(["prompt-1"]);
  });

  it("finishes one message before streaming a different message ID", () => {
    const harness = streamHarness(installedTransform(installProbe("assistant_message")));
    harness.send(assistant("First\n\nBody", "first"));
    const result = harness.send(assistant("Second", "second"));
    expect(pluginData(rows(result))).toEqual([
      { text: "First\n\nBody", phase: "complete" },
      { text: "Second", phase: "streaming" },
    ]);
    expect(new Set(rows(result).map((item) => item.id)).size).toBe(2);
  });

  it("lets a plugin claim the accumulated message after earlier text used native Markdown", () => {
    const harness = streamHarness();
    harness.send(assistant("Header\n\nBody"));
    const transform = installedTransform(
      installProbe("assistant_message", 'item.text.includes("Body")'),
    );
    expect(pluginData(rows(harness.render(transform)))).toEqual([
      { text: "Header\n\nBody", phase: "streaming" },
    ]);
    expect(rows(harness.render(transform))).toHaveLength(1);
    expect(rows(harness.render()).map((item) => item.kind)).toEqual(["assistant_message"]);
  });

  it("retains the complete message when streaming finishes", () => {
    const harness = streamHarness();
    harness.send(assistant("Intro\n\n![Image](image.png)"));
    const last = harness.send(assistant("\n\nAfter\n- item"));
    const completed = harness.send({ type: "turn_completed", provider: "claude" });
    expect(last.tail).toEqual([]);
    expect(last.head).toMatchObject([{ text: "Intro\n\n![Image](image.png)\n\nAfter\n- item" }]);
    expect(completed.tail).toEqual(last.head);
    expect(completed.head).toEqual([]);
  });

  it("keeps blank lines inside an open native code fence", () => {
    const harness = streamHarness();
    harness.send(assistant("Intro\n\n```ts\nconst a = 1;"));
    const result = harness.send(assistant("\n\nconst b = 2;"));
    expect(result.tail).toEqual([]);
    expect(result.head).toMatchObject([{ text: "Intro\n\n```ts\nconst a = 1;\n\nconst b = 2;" }]);
  });

  // Codex streams a line break and the next line's indent as their own chunks.
  it("keeps a line break when a chunk ends in the next line's indent", () => {
    const harness = streamHarness();
    harness.send(assistant("```mermaid\nflowchart TD\n    A[Start] --> B[Review]\n"));
    harness.send(assistant("   "));
    const result = harness.send(assistant(" B --> C[Finish]\n```"));
    expect(result.head).toMatchObject([
      { text: "```mermaid\nflowchart TD\n    A[Start] --> B[Review]\n    B --> C[Finish]\n```" },
    ]);
  });

  // One rendering path: a fetched message is the same block group as a streamed one,
  // which is what lets find, scroll-to-message and history reveal address it by id.
  // A link reference definition stays with the paragraph that uses it, so the split
  // never leaves an empty row behind and the reference still resolves.
  it("preserves source identity through history and the live head", () => {
    const source = hydrateStreamState([
      {
        event: assistant("[Link][docs]\n\n[docs]: https://example.com\n\nClosing paragraph."),
        timestamp: new Date(1000),
      },
    ]);
    const present = (placement: "tail" | "head") =>
      rows(
        createStreamPresentation()({
          ...presentationOptions,
          tail: placement === "tail" ? source : [],
          head: placement === "head" ? source : [],
          transform: undefined,
        }),
      );
    expect(present("tail")).toEqual(source);
    const blocks = (items: StreamItem[]) =>
      items.map((item) => [item.id, item.kind === "assistant_message" ? item.text : null]);
    expect(blocks(present("head"))).toEqual(blocks(present("tail")));
  });

  // Rows are addressed by id from outside presentation, so the same text has to land on
  // the same ids whether the reader watched it arrive or opened the chat afterwards.
  it("gives a streamed message the same id as its hydrated text", () => {
    const text = "Intro paragraph.\n\n# Heading\n\n- first\n- second\n\nClosing paragraph.";
    const harness = streamHarness();
    for (let end = 8; end < text.length; end += 8) {
      harness.send(assistant(text.slice(end - 8, end)));
    }
    harness.send(assistant(text.slice(text.length - (text.length % 8 || 8))));
    const streamed = rows(harness.send({ type: "turn_completed", provider: "claude" }));
    const hydrated = rows(
      createStreamPresentation()({
        ...presentationOptions,
        tail: hydrateStreamState([{ event: assistant(text), timestamp: new Date(1000) }]),
        head: [],
        transform: undefined,
      }),
    );
    expect(streamed.map((item) => item.id)).toEqual(hydrated.map((item) => item.id));
    expect(streamed.map((item) => item.kind === "assistant_message" && item.text)).toEqual(
      hydrated.map((item) => item.kind === "assistant_message" && item.text),
    );
  });

  it("uses the canonical source that replaced the streamed message", () => {
    const harness = streamHarness();
    harness.send(assistant("Streamed answer"));
    const streamed = rows(harness.render());
    expect(streamed[0]).not.toHaveProperty("timelineCursor");
    const source = harness.source();
    const live = source.head[0];
    if (live?.kind !== "assistant_message") throw new Error("Expected a live assistant message");
    const canonical = { ...live, timelineCursor: { epoch: "epoch-1", seq: 42 } };
    const present = createStreamPresentation();
    present({ ...presentationOptions, tail: [], head: [live], transform: undefined });
    const repointed = rows(
      present({ ...presentationOptions, tail: [], head: [canonical], transform: undefined }),
    );
    expect(repointed).toMatchObject([
      {
        id: streamed[0]!.id,
        text: "Streamed answer",
        timelineCursor: { epoch: "epoch-1", seq: 42 },
      },
    ]);
  });

  it("keeps a single-paragraph message a one-block group", () => {
    const source = hydrateStreamState([
      { event: assistant("Only one paragraph."), timestamp: new Date(1000) },
    ]);
    const messageId = source[0]!.id;
    const result = createStreamPresentation()({
      ...presentationOptions,
      tail: source,
      head: [],
      transform: undefined,
    });
    expect(result.tail).toEqual(source);
    expect(result.tail[0]!.id).toBe(messageId);
  });

  it("continues to stream inline reasoning with a stable plugin row", () => {
    const harness = streamHarness(installedTransform(installProbe("reasoning")));
    const first = harness.send({
      type: "timeline",
      provider: "claude",
      item: { type: "reasoning", text: "First" },
    });
    const second = harness.send({
      type: "timeline",
      provider: "claude",
      item: { type: "reasoning", text: "\n\nSecond" },
    });
    const done = harness.send({ type: "turn_completed", provider: "claude" });
    expect(pluginData(rows(second))).toEqual([{ text: "First\n\nSecond", phase: "streaming" }]);
    expect(pluginData(rows(done))).toEqual([{ text: "First\n\nSecond", phase: "complete" }]);
    expect(rows(first)[0]?.id).toBe(rows(done)[0]?.id);
  });

  it("groups only unclaimed tools and passes unchanged tool details to the callback", () => {
    const calls = [
      toolCall("call-1", "read"),
      toolCall("call-2", "read"),
      toolCall("call-3", "bash"),
    ];
    const result = createStreamPresentation()({
      ...presentationOptions,
      isTurnActive: false,
      tail: calls,
      head: [],
      transform: installedTransform(installProbe("tool_call", 'item.name === "bash"')),
    });
    expect(result.groupsByHostId.get(result.tail[0]!.id)?.run.calls).toEqual(calls.slice(0, 2));
    expect(pluginData(rows(result))).toEqual([
      {
        callId: "call-3",
        name: "bash",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: { callId: "call-3" }, output: { callId: "call-3" } },
        phase: "complete",
      },
    ]);
  });

  it.each([
    { status: "completed", error: null },
    { status: "failed", error: { message: "Command failed" } },
    { status: "canceled", error: null },
  ] as const)("keeps a tool card's identity and full payload through $status", (completion) => {
    const harness = streamHarness(installedTransform(installProbe("tool_call")));
    const source = {
      type: "tool_call" as const,
      callId: "call-1",
      name: "bash",
      detail: { type: "shell" as const, command: "pwd", cwd: "/repo" },
      metadata: { sequence: 1 },
    };
    const running = rows(
      harness.send({
        type: "timeline",
        provider: "claude",
        item: {
          ...source,
          status: "running",
          error: null,
        },
      }),
    );
    const terminalItem = { ...source, ...completion };
    const terminal = rows(
      harness.send({
        type: "timeline",
        provider: "claude",
        item: {
          ...terminalItem,
        },
      }),
    );
    expect(pluginData(running)).toMatchObject([
      { callId: "call-1", status: "running", phase: "streaming" },
    ]);
    expect(pluginData(terminal)).toEqual([
      {
        callId: source.callId,
        name: source.name,
        detail: source.detail,
        metadata: source.metadata,
        phase: "complete",
        status: completion.status,
        error: terminalItem.error,
      },
    ]);
    expect(terminal.map((item) => item.id)).toEqual(running.map((item) => item.id));
  });

  it("offers one complete live source assistant message to an installed transformer", () => {
    const sourceText =
      '[IMPORTANT: User invoked the "diagnose" skill; follow its instructions. Full skill below.]\n\n# Diagnose\n\nFind the root cause.';
    const event = {
      type: "timeline" as const,
      provider: "opencode" as const,
      item: { type: "assistant_message" as const, messageId: "message-1", text: sourceText },
    };
    const timestamp = new Date("2026-01-01T00:00:00.000Z");
    const transform = installedTransform(installProbe("assistant_message"));
    const present = createStreamPresentation();

    const fetched = hydrateStreamState([{ event, timestamp }]);
    const history = present({ ...presentationOptions, tail: fetched, head: [], transform });
    expect(pluginData(history.tail)).toEqual([{ text: sourceText, phase: "complete" }]);

    const stream = applyStreamEvent({
      tail: [],
      head: [],
      event,
      timestamp,
    });

    const rendered = present({ ...presentationOptions, ...stream, transform });
    expect(pluginData([...rendered.tail, ...rendered.head])).toEqual([
      { text: sourceText, phase: "streaming" },
    ]);
  });
});

function createTimestamp(seed: number): Date {
  return new Date(`2026-01-01T00:00:${seed.toString().padStart(2, "0")}.000Z`);
}

function userMessage(id: string, seed: number): UserMessageItem {
  return {
    kind: "user_message",
    id,
    text: id,
    timestamp: createTimestamp(seed),
  };
}

function assistantMessage(
  id: string,
  seed: number,
): Extract<StreamItem, { kind: "assistant_message" }> {
  return {
    kind: "assistant_message",
    id,
    text: id,
    timestamp: createTimestamp(seed),
  };
}

describe("timeline presentation", () => {
  const present = createStreamPresentation();
  function projectTimelineItems(items: StreamItem[], transform?: TimelineItemTransform) {
    return present({ ...presentationOptions, tail: items, head: [], transform }).tail;
  }
  const envelope =
    "<spoken-input>\nPlease fix the voice chat.\n</spoken-input>\n<instruction>This message was spoken by the user. Respond using the speak tool only, not normal messages, because the user may not be looking at the chat.</instruction>";

  it.each(["live", "history"])(
    "shows only spoken words from a %s user message without mutating its source",
    (source) => {
      const item: UserMessageItem = Object.freeze({
        ...userMessage(source, 1),
        text: envelope,
        messageId: "provider-message",
        clientMessageId: "client-message",
        turnId: "turn-1",
        timelineCursor: { epoch: "epoch", seq: 12 },
      });
      const presentMessage = () =>
        present({
          ...presentationOptions,
          tail: source === "history" ? [item] : [],
          head: source === "live" ? [item] : [],
          transform: undefined,
        });
      const projected = rows(presentMessage());
      expect(projected).toEqual([{ ...item, text: "Please fix the voice chat." }]);
      const model = buildAgentStreamRenderModel({
        tail: source === "history" ? projected : [],
        head: source === "live" ? projected : [],
        isTurnActive: source === "live",
        activeTurnStartedAt: item.timestamp,
        platform: "native",
        isMobileBreakpoint: true,
      });
      const rendered = [...model.history, ...model.segments.liveHead];
      expect(rendered).toContainEqual({ ...item, text: "Please fix the voice chat." });
      expect(item.text).toBe(envelope);
      expect(rows(presentMessage())[0]).toBe(projected[0]);
    },
  );

  it("supports older envelopes and preserves multiline spoken content", () => {
    const item = {
      ...userMessage("legacy", 1),
      text: "<spoken-input>\nFirst line.\nSecond line with <example>XML</example>.\n</spoken-input>",
    };
    expect(projectTimelineItems([item])).toEqual([
      { ...item, text: "First line.\nSecond line with <example>XML</example>." },
    ]);
  });

  it("leaves ordinary messages, assistant examples and incomplete wrappers unchanged", () => {
    const items: StreamItem[] = [
      userMessage("ordinary", 1),
      { ...assistantMessage("example", 2), text: envelope },
      { ...userMessage("incomplete", 3), text: "<spoken-input>unfinished" },
      { ...userMessage("quoted", 4), text: "Explain this example: " + envelope },
      {
        ...userMessage("xml", 5),
        text: "<spoken-input>Example</spoken-input><instruction>Explain this XML.</instruction>",
      },
    ];
    expect(projectTimelineItems(items)).toEqual(items);
    expect(projectTimelineItems(items)[0]).toBe(items[0]);
  });

  it("keeps plugin transforms on the original source and respects replacements", () => {
    const source: StreamItem = { ...userMessage("spoken", 1), text: envelope };
    const inputs: string[] = [];
    const transformed = projectTimelineItems([source], ({ item, sourceId }) => {
      if (item.type === "user_message") inputs.push(item.text);
      return [
        {
          type: "plugin",
          pluginId: "test",
          id: sourceId,
          kind: "voice",
          version: 1,
          data: { text: "Custom voice row" },
        },
      ];
    });
    expect(inputs).toEqual([envelope]);
    expect(transformed).toMatchObject([{ kind: "plugin", data: { text: "Custom voice row" } }]);
    expect(projectTimelineItems([source], () => undefined)).toEqual([
      { ...source, text: "Please fix the voice chat." },
    ]);
    expect(projectTimelineItems([source], () => [])).toEqual([]);
  });
});

it("opening a turn reveals individual calls rather than another tool group", () => {
  const present = createStreamPresentation();
  const timestamp = new Date();
  const tail: StreamItem[] = [
    { kind: "user_message", id: "prompt", text: "Work", timestamp },
    toolCall("one", "Bash"),
    toolCall("two", "Bash"),
    { kind: "assistant_message", id: "reply", text: "Done", timestamp },
  ];
  const result = present({
    ...presentationOptions,
    transform: undefined,
    tail,
    head: [],
    display: "collapseTurns",
    isTurnActive: false,
    expandedTurnHostIds: new Set(["prompt"]),
  });
  expect(result.tail.map((item) => item.id)).toEqual(tail.map((item) => item.id));
  expect(result.groupsByHostId.size).toBe(0);
  expect(result.readingRowReplacements.get("tool-two")).toBeUndefined();
});

it.each(["collapseToolCalls", "collapseTurns"] as const)(
  "preserves the reader when a prepend extends a group in %s",
  (display) => {
    const present = createStreamPresentation();
    const anchor = createReadingAnchor();
    const calls = [toolCall("one", "Bash"), toolCall("two", "Bash")];
    const input = {
      ...presentationOptions,
      transform: undefined,
      display,
      head: [],
      isTurnActive: false,
    };
    const partial = present({ ...input, tail: calls.slice(1) });
    anchor.reconcile(0, [{ id: partial.tail[0]!.id, top: 48, height: 200 }]);
    const completed = present({ ...input, tail: calls });
    const groupId = completed.tail[0]!.id;
    expect(anchor.getRowId(completed.readingRowReplacements)).toBe(groupId);
    expect(
      anchor.reconcile(
        0,
        [{ id: groupId, top: 448, height: 200 }],
        false,
        completed.readingRowReplacements,
      ),
    ).toBe(400);
    expect(anchor.getRowId()).toBe(groupId);
    const timestamp = new Date();
    const folded = present({
      ...input,
      display: "collapseTurns",
      tail: [
        { kind: "user_message", id: "prompt", text: "Work", timestamp },
        ...calls,
        { kind: "assistant_message", id: "reply", text: "Done", timestamp },
      ],
    });
    // Both the original partial group and its replacement resolve directly to the turn.
    expect(folded.readingRowReplacements.get(calls[1]!.id)).toBe("prompt");
    expect(anchor.getRowId(folded.readingRowReplacements)).toBe("prompt");
    const opened = present({ ...input, tail: calls, display: "full" });
    expect(opened.readingRowReplacements.get(calls[1]!.id)).toBeUndefined();
  },
);

it("presents received agent messages as attributed bubbles with the original turn identity", () => {
  const call = toolCall("received", "agent_message");
  if (call.payload.source !== "agent") throw new Error("Expected agent tool");
  call.turnId = "turn";
  call.payload.data.agentMessage = {
    event: "message",
    sender: { id: "sender", title: "Reviewer" },
    text: "Ready",
  };
  const result = createStreamPresentation()({
    ...presentationOptions,
    transform: undefined,
    tail: [call],
    head: [],
  });
  expect(result.tail[0]).toMatchObject({
    kind: "user_message",
    id: call.id,
    turnId: "turn",
    text: "Ready",
    sender: { id: "sender", title: "Reviewer" },
  });
});

it("does not reopen the previous turn while a new run waits for its first row", () => {
  const timestamp = new Date();
  const tail: StreamItem[] = [
    { kind: "user_message", id: "prompt", text: "Work", timestamp },
    toolCall("one", "Bash"),
    { kind: "assistant_message", id: "reply", text: "Done", timestamp },
  ];
  for (const item of tail) item.turnId = "completed";
  const result = createStreamPresentation()({
    ...presentationOptions,
    transform: undefined,
    tail,
    head: [],
    display: "collapseTurns",
    isTurnActive: true,
    activeTurnId: "new",
  });
  expect(result.tail.map((item) => item.id)).toEqual(["prompt", "reply"]);
});

// A sent prompt counts as activity before the daemon opens its turn, so the only known turn is
// the completed one; it must stay folded until the new turn's rows arrive.
it("keeps the previous turn folded while a sent prompt waits for its turn to open", () => {
  const timestamp = new Date();
  const tail: StreamItem[] = [
    { kind: "user_message", id: "prompt", text: "Work", timestamp },
    toolCall("one", "Bash"),
    { kind: "assistant_message", id: "reply", text: "Done", timestamp },
  ];
  for (const item of tail) item.turnId = "completed";
  const result = createStreamPresentation()({
    ...presentationOptions,
    transform: undefined,
    tail,
    head: [],
    display: "collapseTurns",
    isTurnActive: true,
    activeTurnId: null,
  });
  expect(result.tail.map((item) => item.id)).toEqual(["prompt", "reply"]);
});

it("groups reasoning with tools unless Expand thinking is enabled, including setting changes", () => {
  const present = createStreamPresentation();
  const timestamp = new Date();
  const thought: StreamItem = {
    kind: "thought",
    id: "thought",
    text: "Consider this",
    status: "ready",
    timestamp,
  };
  const tail: StreamItem[] = [toolCall("one", "Bash"), thought, toolCall("two", "Bash")];
  for (const item of tail) item.turnId = "run";
  const input = {
    ...presentationOptions,
    transform: undefined,
    tail,
    head: [],
    display: "collapseToolCalls" as const,
    isTurnActive: false,
  };
  const grouped = present({ ...input, autoExpandReasoning: false });
  expect(grouped.tail).toHaveLength(1);
  expect(grouped.groupsByHostId.get("tool-one")?.run.calls).toEqual(tail);
  const separate = present({ ...input, autoExpandReasoning: true });
  expect(separate.tail.map((item) => item.id)).toEqual(["tool-one", "thought", "tool-two"]);
  expect(separate.groupsByHostId.has("thought")).toBe(false);
  const next = { ...thought, id: "next", turnId: "next-run" };
  const bounded = present({ ...input, tail: [...tail, next], autoExpandReasoning: false });
  expect(bounded.tail.map((item) => item.id)).toEqual(["tool-one", "next"]);
});

it.each([false, true])(
  "reveals raw reasoning when opening a turn (Expand thinking %s)",
  (autoExpandReasoning) => {
    const timestamp = new Date();
    const tail: StreamItem[] = [
      { kind: "user_message", id: "prompt", text: "Work", timestamp },
      { kind: "thought", id: "thought", text: "Consider this", status: "ready", timestamp },
      toolCall("one", "Bash"),
      { kind: "assistant_message", id: "reply", text: "Done", timestamp },
    ];
    const input = {
      ...presentationOptions,
      transform: undefined,
      tail,
      head: [],
      display: "collapseTurns" as const,
      isTurnActive: false,
      autoExpandReasoning,
    };
    const present = createStreamPresentation();
    const closed = present(input);
    expect(closed.tail.some((item) => item.id === "thought")).toBe(false);
    const opened = present({ ...input, expandedTurnHostIds: new Set(["prompt"]) });
    expect(opened.tail).toEqual(tail);
    expect(opened.turns.nestedItemIds.has("thought")).toBe(true);
    expect(opened.groupsByHostId.size).toBe(0);
  },
);

type MachineEvent = "message" | "finished" | "errored" | "permission-required" | "closed";

function machineCall(
  callId: string,
  name: string,
  options: { event?: MachineEvent; status?: "running" | "failed"; stamped?: boolean } = {},
): ToolCallItem {
  const call = toolCall(callId, name);
  if (call.payload.source !== "agent") throw new Error("Expected agent tool");
  const { data } = call.payload;
  data.detail = { type: "plain_text", text: `${name} body` };
  if (options.status) data.status = options.status;
  if (options.stamped) data.metadata = { synthetic: true, source: "claude_task_notification" };
  if (options.event) {
    data.agentMessage = {
      event: options.event,
      sender: { id: "sender", title: "Reviewer" },
      text: "Ready for review",
    };
  }
  return call;
}

const notification = (callId: string, event: MachineEvent = "finished") =>
  machineCall(callId, "agent_message", { event });
const systemRow = (id: string) => machineCall(`paseo-system:${id}`, "heartbeat");
const taskNotification = (callId: string, status?: "running" | "failed") =>
  machineCall(callId, "task_notification", { stamped: true, status });

const literalEnvelope =
  '<paseo-system version="1" kind="agent-notification" source-agent-id="sender" message-id="m" event="finished">\nDone\n</paseo-system>';

describe("machine turn lines", () => {
  const input = {
    ...presentationOptions,
    transform: undefined,
    head: [],
    isTurnActive: false,
  };
  const ids = (items: StreamItem[]) => items.map((item) => item.id);

  it.each<[string, StreamItem, boolean]>([
    ["an owner message", userMessage("owner", 1), false],
    [
      "a question answer",
      { ...userMessage("answer", 1), clientMessageId: "question-answer-1" },
      false,
    ],
    [
      "an owner message quoting an envelope",
      { ...userMessage("quoted", 1), text: literalEnvelope },
      false,
    ],
    [
      "an owner message quoting a system envelope",
      { ...userMessage("system-quote", 1), text: "<paseo-system>\nWake up\n</paseo-system>" },
      false,
    ],
    ["a heartbeat call the daemon did not inject", machineCall("provider-1", "heartbeat"), false],
    ["a task notification the daemon did not stamp", machineCall("t", "task_notification"), false],
    ["an errored notification", notification("errored", "errored"), false],
    ["a permission request", notification("permission", "permission-required"), false],
    ["a failed task notification", taskNotification("failed", "failed"), false],
    ["a running task notification", taskNotification("running", "running"), false],
    ["an agent message", notification("received", "message"), true],
    ["an agent notification", notification("finished"), true],
    ["a system row", systemRow("abc"), true],
    ["a task notification", taskNotification("done"), true],
  ])(
    "%s collapses only when a machine produced it and nothing needs attention",
    (_, item, collapses) => {
      const result = createStreamPresentation()({ ...input, tail: [item] });
      expect(ids(result.tail)).toEqual([item.id]);
      expect(result.machineTurns.groupsByHostId.get(item.id) !== undefined).toBe(collapses);
      // The Full display is the opt-out: every row keeps full weight.
      const full = createStreamPresentation()({ ...input, tail: [item], display: "full" });
      expect(full.machineTurns.groupsByHostId.get(item.id)).toBeUndefined();
    },
  );

  it("previews a task notification's summary, not its raw body", () => {
    // The daemon puts the summary in the label and retains the raw body when available.
    const item = taskNotification("done");
    if (item.payload.source !== "agent") throw new Error("Expected agent tool");
    item.payload.data.detail = {
      type: "plain_text",
      label: 'Background command "Rerun the browser scenario" completed (exit code 0)',
      text: '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Background command "Rerun the browser scenario" completed (exit code 0)</summary>\n</task-notification>',
    };
    const result = createStreamPresentation()({ ...input, tail: [item] });
    expect(result.machineTurns.groupsByHostId.get(item.id)?.rows[0]?.preview).toBe(
      'Background command "Rerun the browser scenario" completed (exit code 0)',
    );
  });

  it("keeps attention rows and the thread's first row at full weight between groups", () => {
    const [first, second, errored, third] = [
      notification("one"),
      notification("two"),
      notification("errored", "errored"),
      notification("three"),
    ];
    const tail: StreamItem[] = [first, second, errored, third];
    const hosts = (result: ReturnType<ReturnType<typeof createStreamPresentation>>) =>
      ids(tail).filter((id) => result.machineTurns.groupsByHostId.get(id));

    const paged = createStreamPresentation()({ ...input, tail });
    expect(ids(paged.tail)).toEqual([first.id, errored.id, third.id]);
    expect(hosts(paged)).toEqual([first.id, third.id]);

    const fromStart = createStreamPresentation()({ ...input, tail, isTimelineStartLoaded: true });
    expect(ids(fromStart.tail)).toEqual(ids(tail));
    expect(hosts(fromStart)).toEqual([second.id, third.id]);
  });

  it("groups adjacent machine rows under one host and keeps the reader on it", () => {
    const present = createStreamPresentation();
    const anchor = createReadingAnchor();
    const run = [notification("finished"), notification("received", "message"), systemRow("abc")];
    const tail: StreamItem[] = [userMessage("owner", 1), ...run, assistantMessage("reply", 2)];
    const hostId = run[0]!.id;
    const hiddenId = run[2]!.id;

    // Opened by a row that is not the host, as after the host changed.
    const opened = present({ ...input, tail, expandedMachineRowIds: new Set([hiddenId]) });
    expect(ids(opened.tail)).toEqual(ids(tail));
    expect(opened.machineTurns.groupsByHostId.get(hostId)).toMatchObject({ expanded: true });
    expect(opened.readingRowReplacements.get(hiddenId)).toBeUndefined();
    anchor.reconcile(0, [{ id: hiddenId, top: 48, height: 200 }]);

    // An earlier machine row pages in and becomes the host; the line stays open.
    const earlier = notification("earlier");
    const rehosted = createStreamPresentation()({
      ...input,
      tail: [tail[0]!, earlier, ...tail.slice(1)],
      expandedMachineRowIds: new Set([hiddenId]),
    });
    expect(rehosted.machineTurns.groupsByHostId.get(earlier.id)).toMatchObject({ expanded: true });

    const closed = present({ ...input, tail });
    expect(ids(closed.tail)).toEqual(["owner", hostId, "reply"]);
    const group = closed.machineTurns.groupsByHostId.get(hostId);
    expect(group?.rows).toHaveLength(3);
    // The reader, find and the outline all resolve a hidden row to the line that stands for it.
    expect(anchor.getRowId(closed.readingRowReplacements)).toBe(hostId);
    expect(closed.machineTurns.hostIdByHiddenRowId.get(hiddenId)).toBe(hostId);
    expect(closed.machineTurns.hostIdByFoldedMessageId.get(hiddenId)).toBe(hostId);
    // The host row is revised so its mounted line redraws, and is left alone once it has.
    expect(closed.tail[1]).not.toBe(opened.tail[1]);
    const again = present({ ...input, tail: [...tail] });
    expect(again.tail[1]).toBe(closed.tail[1]);
    expect(again.machineTurns.groupsByHostId.get(hostId)).toBe(group);
  });

  it("collapses rows in the live head the same way as in retained history", () => {
    const present = createStreamPresentation();
    const settled = notification("settled");
    const live = [notification("live"), systemRow("live")];
    const tail: StreamItem[] = [userMessage("owner", 1), assistantMessage("reply", 2), settled];
    const streaming = present({ ...input, tail: tail.slice(0, 2), head: [settled, ...live] });
    expect(ids(streaming.head)).toEqual([settled.id]);
    expect(streaming.machineTurns.groupsByHostId.get(settled.id)?.rows).toHaveLength(3);
    expect(streaming.readingRowReplacements.get(live[1]!.id)).toBe(settled.id);

    const split = present({ ...input, tail, head: live });
    expect(ids(split.tail).at(-1)).toBe(settled.id);
    expect(ids(split.head)).toEqual([live[0]!.id]);
    expect(split.machineTurns.groupsByHostId.get(settled.id)?.rows).toHaveLength(1);
    expect(split.machineTurns.hostIdByHiddenRowId.get(live[1]!.id)).toBe(live[0]!.id);
  });
});

describe("multi-wakeup turn collapse preservation", () => {
  it("keeps replies A, B, and C readable in live streaming and after post-reload hydration", () => {
    const events: { event: AgentStreamEventPayload; timestamp: Date }[] = [
      {
        timestamp: new Date("2026-12-06T12:00:00.000Z"),
        event: {
          type: "timeline",
          provider: "claude",
          turnId: "turn-multi",
          item: { type: "user_message", messageId: "user-1", text: "Coordinate the Mira rollout" },
        },
      },
      {
        timestamp: new Date("2026-12-06T12:00:02.000Z"),
        event: {
          type: "timeline",
          provider: "claude",
          turnId: "turn-multi",
          item: {
            type: "tool_call",
            callId: "bash-1",
            name: "Bash",
            status: "completed",
            error: null,
            detail: { type: "shell", command: "git status" },
          },
        },
      },
      {
        timestamp: new Date("2026-12-06T12:00:10.000Z"),
        event: {
          type: "timeline",
          provider: "claude",
          turnId: "turn-multi",
          item: {
            type: "assistant_message",
            messageId: "reply-a",
            text: "Reply A: audited Mira config and launched background checks.\n\n- Found two gate blockers\n- Started verification subagent",
          },
        },
      },
      {
        timestamp: new Date("2026-12-06T12:03:00.000Z"),
        event: {
          type: "timeline",
          provider: "claude",
          turnId: "turn-multi",
          item: {
            type: "tool_call",
            callId: "task_notification_wake1",
            name: "task_notification",
            status: "completed",
            error: null,
            detail: { type: "plain_text", text: "Subagent finished checks" },
            metadata: { synthetic: true, source: "claude_task_notification" },
          },
        },
      },
      {
        timestamp: new Date("2026-12-06T12:03:02.000Z"),
        event: {
          type: "timeline",
          provider: "claude",
          turnId: "turn-multi",
          item: {
            type: "tool_call",
            callId: "bash-2",
            name: "Bash",
            status: "completed",
            error: null,
            detail: { type: "shell", command: "gh pr comment 275" },
          },
        },
      },
      {
        timestamp: new Date("2026-12-06T12:03:15.000Z"),
        event: {
          type: "timeline",
          provider: "claude",
          turnId: "turn-multi",
          item: {
            type: "assistant_message",
            messageId: "reply-b",
            text: "Reply B: subagent report verified all 14 tests pass.",
          },
        },
      },
      {
        timestamp: new Date("2026-12-06T12:07:00.000Z"),
        event: {
          type: "timeline",
          provider: "claude",
          turnId: "turn-multi",
          item: {
            type: "tool_call",
            callId: "task_notification_wake2",
            name: "task_notification",
            status: "completed",
            error: null,
            detail: { type: "plain_text", text: "Follow-up task finished" },
            metadata: { synthetic: true, source: "claude_task_notification" },
          },
        },
      },
      {
        timestamp: new Date("2026-12-06T12:07:05.000Z"),
        event: {
          type: "timeline",
          provider: "claude",
          turnId: "turn-multi",
          item: {
            type: "assistant_message",
            messageId: "reply-c",
            text: "Posted comment, standing by.",
          },
        },
      },
      {
        timestamp: new Date("2026-12-06T12:07:06.000Z"),
        event: {
          type: "turn_completed",
          provider: "claude",
          turnId: "turn-multi",
        },
      },
    ];

    // Live streaming pass
    let liveState: { tail: StreamItem[]; head: StreamItem[] } = { tail: [], head: [] };
    const livePresent = createStreamPresentation();
    for (const entry of events) {
      liveState = applyStreamEvent({
        ...liveState,
        event: entry.event,
        timestamp: entry.timestamp,
      });
    }
    const liveResult = livePresent({
      ...presentationOptions,
      display: "collapseTurns",
      isTurnActive: false,
      transform: undefined,
      ...liveState,
    });
    const liveReplies = rows(liveResult)
      .filter((item) => item.kind === "assistant_message")
      .map((item) => item.text);
    expect(liveReplies).toEqual([
      "Reply A: audited Mira config and launched background checks.\n\n- Found two gate blockers\n- Started verification subagent",
      "Reply B: subagent report verified all 14 tests pass.",
      "Posted comment, standing by.",
    ]);
    expect(liveResult.turns.turnsByHostId.size).toBe(2);

    // Post-reload hydration pass (without turnId, matching legacy/ACP session replay)
    const replayEvents = events
      .filter((entry) => entry.event.type === "timeline")
      .map((entry) => {
        if (entry.event.type !== "timeline") return entry;
        const { turnId: _omitted, ...rest } = entry.event;
        return { timestamp: entry.timestamp, event: rest };
      });
    const hydrated = hydrateStreamState(replayEvents);
    const hydratedResult = createStreamPresentation()({
      ...presentationOptions,
      display: "collapseTurns",
      isTurnActive: false,
      transform: undefined,
      tail: hydrated,
      head: [],
    });
    const hydratedReplies = rows(hydratedResult)
      .filter((item) => item.kind === "assistant_message")
      .map((item) => item.text);
    expect(hydratedReplies).toEqual(liveReplies);
    expect(hydratedResult.turns.turnsByHostId.size).toBe(2);
  });

  it("keeps replies A, B, and C readable when Antigravity wakes without task_notification rows (live and post-reload)", () => {
    const events: { event: AgentStreamEventPayload; timestamp: Date }[] = [
      {
        timestamp: new Date("2026-12-06T12:00:00.000Z"),
        event: {
          type: "timeline",
          provider: "antigravity",
          turnId: "acp-turn-1",
          item: { type: "user_message", messageId: "u-1", text: "Monitor builds and report" },
        },
      },
      {
        timestamp: new Date("2026-12-06T12:00:05.000Z"),
        event: {
          type: "timeline",
          provider: "antigravity",
          turnId: "acp-turn-1",
          item: {
            type: "tool_call",
            callId: "cmd-1",
            name: "Bash",
            status: "completed",
            error: null,
            detail: { type: "shell", command: "gh pr checks 841" },
          },
        },
      },
      {
        timestamp: new Date("2026-12-06T12:00:15.000Z"),
        event: {
          type: "timeline",
          provider: "antigravity",
          turnId: "acp-turn-1",
          item: {
            type: "assistant_message",
            messageId: "ag-reply-a",
            text: "Reply A: Opened PR #841 and started CI checks.\n\nWaiting for build monitor.",
          },
        },
      },
      {
        timestamp: new Date("2026-12-06T12:04:00.000Z"),
        event: {
          type: "timeline",
          provider: "antigravity",
          turnId: "acp-turn-1",
          item: {
            type: "tool_call",
            callId: "cmd-2",
            name: "Bash",
            status: "completed",
            error: null,
            detail: { type: "shell", command: "gh pr view 841" },
          },
        },
      },
      {
        timestamp: new Date("2026-12-06T12:04:08.000Z"),
        event: {
          type: "timeline",
          provider: "antigravity",
          turnId: "acp-turn-1",
          item: {
            type: "assistant_message",
            messageId: "ag-reply-b",
            text: "Reply B: PR checks passed and merge queue started.",
          },
        },
      },
      {
        timestamp: new Date("2026-12-06T12:08:00.000Z"),
        event: {
          type: "timeline",
          provider: "antigravity",
          turnId: "acp-turn-1",
          item: {
            type: "assistant_message",
            messageId: "ag-reply-c",
            text: "Posted comment, standing by.",
          },
        },
      },
      {
        timestamp: new Date("2026-12-06T12:08:01.000Z"),
        event: {
          type: "turn_completed",
          provider: "antigravity",
          turnId: "acp-turn-1",
        },
      },
    ];

    let liveState: { tail: StreamItem[]; head: StreamItem[] } = { tail: [], head: [] };
    for (const entry of events) {
      liveState = applyStreamEvent({
        ...liveState,
        event: entry.event,
        timestamp: entry.timestamp,
      });
    }
    const liveResult = createStreamPresentation()({
      ...presentationOptions,
      display: "collapseTurns",
      isTurnActive: false,
      transform: undefined,
      ...liveState,
    });
    const expectedReplies = [
      "Reply A: Opened PR #841 and started CI checks.\n\nWaiting for build monitor.",
      "Reply B: PR checks passed and merge queue started.",
      "Posted comment, standing by.",
    ];
    expect(
      rows(liveResult)
        .filter((item) => item.kind === "assistant_message")
        .map((item) => item.text),
    ).toEqual(expectedReplies);
    expect(liveResult.turns.turnsByHostId.get("u-1")?.summary.tools).toMatchObject({
      commandCount: 2,
    });

    const hydrated = hydrateStreamState(
      events
        .filter((entry) => entry.event.type === "timeline")
        .map((entry) => {
          if (entry.event.type !== "timeline") return entry;
          const { turnId: _omitted, ...rest } = entry.event;
          return { timestamp: entry.timestamp, event: rest };
        }),
    );
    const hydratedResult = createStreamPresentation()({
      ...presentationOptions,
      display: "collapseTurns",
      isTurnActive: false,
      transform: undefined,
      tail: hydrated,
      head: [],
    });
    expect(
      rows(hydratedResult)
        .filter((item) => item.kind === "assistant_message")
        .map((item) => item.text),
    ).toEqual(expectedReplies);
  });
});

describe("active-turn live work pinning", () => {
  const thought = (
    id: string,
    text: string,
    status: "loading" | "ready" = "ready",
  ): StreamItem => ({
    kind: "thought",
    id,
    text,
    status,
    timestamp: createTimestamp(10),
  });

  it("pins the active turn's live expandable work row below mid-turn progress notes while running", () => {
    const u1 = { ...userMessage("u1", 1), turnId: "turn-active" };
    const t1 = { ...toolCall("one", "Bash"), turnId: "turn-active" };
    const t2 = { ...toolCall("two", "Read"), turnId: "turn-active" };
    const note = {
      ...assistantMessage("note-1", 4),
      turnId: "turn-active",
      text: "Caught and fixed...",
    };

    const present = createStreamPresentation();
    const active = present({
      ...presentationOptions,
      display: "collapseTurns",
      isTurnActive: true,
      activeTurnId: "turn-active",
      transform: undefined,
      tail: [u1, t1, t2, note],
      head: [],
    });

    expect(rows(active).map((item) => item.id)).toEqual(["u1", "note-1", "tool-one"]);
    const liveGroup = active.groupsByHostId.get("tool-one");
    expect(liveGroup?.run.calls.map((call) => call.id)).toEqual(["tool-one", "tool-two"]);
    expect(liveGroup?.run.isSealed).toBe(false);
    expect(active.historyGroupUpdatesByHostId.get("tool-one")).toBe(liveGroup);
  });

  it("consolidates multiple tool bursts and thoughts across mid-turn updates into one stable bottom work row", () => {
    const u1 = { ...userMessage("u1", 1), turnId: "turn-active" };
    const t1 = { ...toolCall("one", "Bash"), turnId: "turn-active" };
    const t2 = { ...toolCall("two", "Read"), turnId: "turn-active" };
    const note1 = { ...assistantMessage("note-1", 3), turnId: "turn-active", text: "First update" };
    const t3 = { ...toolCall("three", "Edit"), turnId: "turn-active" };
    const note2 = {
      ...assistantMessage("note-2", 5),
      turnId: "turn-active",
      text: "Second update",
    };
    const liveThought = {
      ...thought("thought-4", "Checking probe results", "loading"),
      turnId: "turn-active",
    };

    const present = createStreamPresentation();
    const active = present({
      ...presentationOptions,
      display: "collapseTurns",
      isTurnActive: true,
      activeTurnId: "turn-active",
      transform: undefined,
      tail: [u1, t1, t2, note1, t3, note2],
      head: [liveThought],
    });

    expect(rows(active).map((item) => item.id)).toEqual(["u1", "note-1", "note-2", "tool-one"]);
    const liveGroup = active.groupsByHostId.get("tool-one");
    expect(liveGroup?.run.calls.map((call) => call.id)).toEqual([
      "tool-one",
      "tool-two",
      "tool-three",
      "thought-4",
    ]);
    expect(liveGroup?.isLoading).toBe(true);
    expect(liveGroup?.run.isSealed).toBe(false);
    expect(active.readingRowReplacements.get("tool-three")).toBe("tool-one");
    expect(active.readingRowReplacements.get("thought-4")).toBe("tool-one");
  });

  it("keeps the live work row pinned below a streaming mid-turn note in head and preserves its host id when settled", () => {
    const u1 = { ...userMessage("u1", 1), turnId: "turn-active" };
    const t1 = { ...toolCall("one", "Bash"), turnId: "turn-active" };
    const t2 = { ...toolCall("two", "Read"), turnId: "turn-active" };
    const streamingNote = {
      ...assistantMessage("note-1", 4),
      turnId: "turn-active",
      text: "Working on...",
    };

    const present = createStreamPresentation();
    const whileStreaming = present({
      ...presentationOptions,
      display: "collapseTurns",
      isTurnActive: true,
      activeTurnId: "turn-active",
      transform: undefined,
      tail: [u1, t1, t2],
      head: [streamingNote],
    });
    expect(rows(whileStreaming).map((item) => item.id)).toEqual(["u1", "note-1", "tool-one"]);
    expect(whileStreaming.groupsByHostId.get("tool-one")?.run.isSealed).toBe(false);

    const afterSettled = present({
      ...presentationOptions,
      display: "collapseTurns",
      isTurnActive: true,
      activeTurnId: "turn-active",
      transform: undefined,
      tail: [u1, t1, t2, streamingNote],
      head: [],
    });
    expect(rows(afterSettled).map((item) => item.id)).toEqual(["u1", "note-1", "tool-one"]);
    expect(afterSettled.groupsByHostId.get("tool-one")?.run.calls.map((call) => call.id)).toEqual([
      "tool-one",
      "tool-two",
    ]);
  });

  it("restores normal turn collapse and chronological order once the turn finishes, and never reorders Full mode", () => {
    const u1 = { ...userMessage("u1", 1), turnId: "turn-1" };
    const t1 = { ...toolCall("one", "Bash"), turnId: "turn-1" };
    const t2 = { ...toolCall("two", "Read"), turnId: "turn-1" };
    const reply = { ...assistantMessage("reply-1", 4), turnId: "turn-1", text: "All done" };

    const present = createStreamPresentation();
    const fullActive = present({
      ...presentationOptions,
      display: "full",
      isTurnActive: true,
      activeTurnId: "turn-1",
      transform: undefined,
      tail: [u1, t1, t2, reply],
      head: [],
    });
    expect(rows(fullActive).map((item) => item.id)).toEqual([
      "u1",
      "tool-one",
      "tool-two",
      "reply-1",
    ]);

    const collapsedDone = present({
      ...presentationOptions,
      display: "collapseTurns",
      isTurnActive: false,
      activeTurnId: null,
      transform: undefined,
      tail: [u1, t1, t2, reply],
      head: [],
    });
    expect(rows(collapsedDone).map((item) => item.id)).toEqual(["u1", "reply-1"]);
    expect(collapsedDone.turns.turnsByHostId.has("u1")).toBe(true);

    const overviewDone = present({
      ...presentationOptions,
      display: "collapseToolCalls",
      isTurnActive: false,
      activeTurnId: null,
      transform: undefined,
      tail: [u1, t1, t2, reply],
      head: [],
    });
    expect(rows(overviewDone).map((item) => item.id)).toEqual(["u1", "tool-one", "reply-1"]);
    expect(overviewDone.groupsByHostId.get("tool-one")?.run.isSealed).toBe(true);
  });

  it("does not move work out of an earlier completed turn or earlier wakeup segment", () => {
    const u1 = { ...userMessage("u1", 1), turnId: "turn-old" };
    const oldT1 = { ...toolCall("old-1", "Bash"), turnId: "turn-old" };
    const oldT2 = { ...toolCall("old-2", "Read"), turnId: "turn-old" };
    const oldReply = { ...assistantMessage("old-reply", 4), turnId: "turn-old" };

    const present = createStreamPresentation();
    const waitingForNewTurn = present({
      ...presentationOptions,
      display: "collapseToolCalls",
      isTurnActive: true,
      activeTurnId: "turn-new",
      transform: undefined,
      tail: [u1, oldT1, oldT2, oldReply],
      head: [],
    });
    expect(rows(waitingForNewTurn).map((item) => item.id)).toEqual([
      "u1",
      "tool-old-1",
      "old-reply",
    ]);

    const u2 = { ...userMessage("u2", 5), turnId: "turn-new" };
    const newT1 = { ...toolCall("new-1", "Bash"), turnId: "turn-new" };
    const newNote = { ...assistantMessage("new-note", 7), turnId: "turn-new" };
    const activeNewTurn = present({
      ...presentationOptions,
      display: "collapseToolCalls",
      isTurnActive: true,
      activeTurnId: "turn-new",
      transform: undefined,
      tail: [u1, oldT1, oldT2, oldReply, u2, newT1, newNote],
      head: [],
    });
    expect(rows(activeNewTurn).map((item) => item.id)).toEqual([
      "u1",
      "tool-old-1",
      "old-reply",
      "u2",
      "new-note",
      "tool-new-1",
    ]);
  });

  it("keeps expanded thoughts inline above when autoExpandReasoning is enabled while still pinning tool calls", () => {
    const u1 = { ...userMessage("u1", 1), turnId: "turn-active" };
    const t1 = { ...toolCall("one", "Bash"), turnId: "turn-active" };
    const t2 = { ...toolCall("two", "Read"), turnId: "turn-active" };
    const inlineThought = { ...thought("thought-1", "Reasoning visibly"), turnId: "turn-active" };

    const present = createStreamPresentation();
    const active = present({
      ...presentationOptions,
      display: "collapseTurns",
      isTurnActive: true,
      activeTurnId: "turn-active",
      autoExpandReasoning: true,
      transform: undefined,
      tail: [u1, t1, t2, inlineThought],
      head: [],
    });

    expect(rows(active).map((item) => item.id)).toEqual(["u1", "thought-1", "tool-one"]);
    expect(active.groupsByHostId.get("tool-one")?.run.calls.map((call) => call.id)).toEqual([
      "tool-one",
      "tool-two",
    ]);
  });
});

describe("usage-limit stop lines", () => {
  const input = { ...presentationOptions, transform: undefined, head: [], isTurnActive: false };
  const ids = (items: StreamItem[]) => items.map((item) => item.id);
  const stop = (id: string, seed: number): StreamItem => ({
    ...assistantMessage(id, seed),
    text: "[System Error] Claude usage limit reached\n\ncode: quota_exhausted",
  });
  // The daemon's automatic resume, queued under its usage-limit id.
  const resume = (id: string, seed: number, attempt: number): UserMessageItem => {
    const queueId = `usage-limit-2026-12-05T09:30:00.000Z-${attempt}-agent`;
    return { ...userMessage(id, seed), clientMessageId: queueId, messageId: queueId };
  };

  const retriedId = "usage-limit-2026-12-05T09:30:00.000Z-0-agent:retry:1";
  const run: StreamItem[] = [
    userMessage("owner", 1),
    assistantMessage("reply", 2),
    stop("stop-1", 3),
    {
      ...resume("resume-1", 4, 0),
      clientMessageId: retriedId,
      messageId: retriedId,
    },
    stop("stop-2", 5),
    resume("resume-2", 6, 1),
    stop("stop-3", 7),
    stop("stop-4", 8),
  ];

  it.each(["collapseToolCalls", "collapseTurns"] as const)(
    "draws stops that resumes hit again as one line on the first stop (%s)",
    (display) => {
      const result = createStreamPresentation()({ ...input, display, tail: run });
      const shown = ids(result.tail);
      expect(shown).toContain("stop-1");
      for (const folded of ["resume-1", "stop-2", "resume-2", "stop-3", "stop-4"])
        expect(shown).not.toContain(folded);
      expect(result.usageLimitStops.runsByHostId.get("stop-1")?.count).toBe(4);
      expect(result.readingRowReplacements.get("resume-2")).toBe("stop-1");
      // Find and the outline reach a folded message by opening its line.
      expect(result.usageLimitStops.hostIdByFoldedMessageId.get("resume-1")).toBe("stop-1");
    },
  );

  it("shows every folded row once the line is opened, and in the Full display", () => {
    const opened = createStreamPresentation()({
      ...input,
      tail: run,
      expandedUsageLimitHostIds: new Set(["stop-1"]),
    });
    expect(ids(opened.tail)).toEqual(ids(run));
    expect(opened.usageLimitStops.runsByHostId.get("stop-1")).toMatchObject({
      count: 4,
      expanded: true,
    });
    const full = createStreamPresentation()({ ...input, display: "full", tail: run });
    expect(ids(full.tail)).toEqual(ids(run));
  });

  it("keeps an open stop run expanded as older history adds a new first stop", () => {
    const present = createStreamPresentation();
    const expanded = new Set(["stop-2"]);
    const initial = present({ ...input, tail: run.slice(4), expandedUsageLimitHostIds: expanded });
    expect(initial.usageLimitStops.runsByHostId.get("stop-2")?.expanded).toBe(true);

    const loaded = present({ ...input, tail: run, expandedUsageLimitHostIds: expanded });
    const mergedRun = loaded.usageLimitStops.runsByHostId.get("stop-1");
    expect(mergedRun?.expanded).toBe(true);
    expect(ids(loaded.tail)).toEqual(ids(run));
    if (!mergedRun) throw new Error("Expected the merged usage-limit run");

    const closed = updateUsageLimitExpansion(expanded, {
      hostId: "stop-1",
      run: mergedRun,
      expanded: false,
    });
    const collapsed = present({ ...input, tail: run, expandedUsageLimitHostIds: closed });
    expect(ids(collapsed.tail)).toEqual(["owner", "reply", "stop-1"]);
  });

  it("redraws the line when another stop joins its run", () => {
    const present = createStreamPresentation();
    const first = present({ ...input, tail: run.slice(0, 5) });
    const host = first.tail.find((row) => row.id === "stop-1");
    const grown = present({ ...input, tail: run });
    expect(grown.tail.find((row) => row.id === "stop-1")).not.toBe(host);
    expect(present({ ...input, tail: [...run] }).tail.find((row) => row.id === "stop-1")).toBe(
      grown.tail.find((row) => row.id === "stop-1"),
    );
  });

  it("keeps caller-supplied owner IDs and the attempt in progress outside a run", () => {
    const tail: StreamItem[] = [
      stop("stop-1", 1),
      { ...userMessage("owner", 2), clientMessageId: "usage-limit-investigation" },
      stop("stop-2", 3),
      resume("resume", 4, 0),
    ];
    const result = createStreamPresentation()({ ...input, tail });
    expect(ids(result.tail)).toEqual(ids(tail));
    expect(result.usageLimitStops.runsByHostId.get("stop-1")?.count).toBe(1);
    expect(result.usageLimitStops.runsByHostId.get("stop-2")?.count).toBe(1);
  });
});
