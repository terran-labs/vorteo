import { expect, it } from "vitest";
import { mergeQueueHistory } from "./history.js";
import type { QueueAcceptedMessage } from "@getpaseo/protocol/message-queue";

it("restores an accepted prompt with its stable ID and shared attachments", () => {
  const accepted: QueueAcceptedMessage = {
    turnId: "turn",
    acceptedAt: "2026-09-17T00:00:00Z",
    item: {
      id: "message",
      text: "Inspect",
      attachments: [
        {
          id: "upload-image",
          fileName: "image.png",
          mimeType: "image/png",
          size: 10,
          kind: "image",
        },
      ],
      revision: 1,
      createdAt: "2026-09-16T00:00:00Z",
      delivery: { status: "dispatching", attemptId: "attempt", startedAt: "2026-09-17T00:00:00Z" },
    },
  };
  expect(mergeQueueHistory([], [accepted], "codex")).toMatchObject([
    {
      type: "timeline",
      timestamp: accepted.acceptedAt,
      turnId: "turn",
      item: {
        type: "user_message",
        text: "Inspect",
        clientMessageId: "message",
        messageId: "message",
        queue: { attachments: accepted.item.attachments },
      },
    },
  ]);
});

it("joins a provider echo by turn identity without collapsing repeated text in another turn", () => {
  const submission: QueueAcceptedMessage = {
    acceptedAt: "2026-09-17T00:00:01Z",
    turnId: "queued-turn",
    item: {
      id: "queued",
      text: "again",
      attachments: [],
      revision: 1,
      createdAt: "2026-09-17T00:00:00Z",
      delivery: { status: "dispatching", attemptId: "attempt", startedAt: "2026-09-17T00:00:01Z" },
    },
  };
  const merged = mergeQueueHistory(
    [
      {
        type: "timeline",
        provider: "codex",
        turnId: "previous-turn",
        item: { type: "user_message", text: "again", messageId: "previous" },
      },
      {
        type: "timeline",
        provider: "codex",
        turnId: "queued-turn",
        item: { type: "user_message", text: "again", messageId: "native" },
      },
    ],
    [submission],
    "codex",
  );
  expect(merged).toHaveLength(2);
  expect(merged[0]).toMatchObject({ item: { messageId: "previous" } });
  expect(merged[1]).toMatchObject({
    item: { messageId: "native", clientMessageId: "queued", queue: { attachments: [] } },
  });
});

it("does not resurrect rewound prompts but retains metadata if the provider kept them", () => {
  const submission: QueueAcceptedMessage & { restoreMissing: boolean } = {
    restoreMissing: false,
    acceptedAt: "2026-09-17T00:00:01Z",
    turnId: "turn",
    providerMessageId: "native",
    item: {
      id: "queued",
      text: "Captured content",
      attachments: [],
      revision: 1,
      createdAt: "2026-09-17T00:00:00Z",
      delivery: { status: "dispatching", attemptId: "attempt", startedAt: "2026-09-17T00:00:01Z" },
    },
  };
  expect(mergeQueueHistory([], [submission], "codex")).toEqual([]);
  expect(
    mergeQueueHistory(
      [
        {
          type: "timeline",
          provider: "codex",
          turnId: "turn",
          item: { type: "user_message", text: "Native content", messageId: "native" },
        },
      ],
      [submission],
      "codex",
    ),
  ).toMatchObject([
    {
      item: { text: "Captured content", clientMessageId: "queued", messageId: "native" },
    },
  ]);
});

it("matches retry clientMessageId instead of overwriting an earlier rejected attempt", () => {
  const submission: QueueAcceptedMessage & { clientMessageId?: string } = {
    acceptedAt: "2026-09-17T00:00:05Z",
    turnId: "turn-retry",
    clientMessageId: "queued:retry:1",
    item: {
      id: "queued",
      text: "Retried prompt",
      attachments: [
        { id: "att-1", fileName: "a.txt", mimeType: "text/plain", size: 5, kind: "file" },
      ],
      revision: 2,
      createdAt: "2026-09-17T00:00:00Z",
      delivery: {
        status: "dispatching",
        attemptId: "attempt-2",
        startedAt: "2026-09-17T00:00:05Z",
      },
    },
  };
  const merged = mergeQueueHistory(
    [
      {
        type: "timeline",
        provider: "antigravity",
        turnId: "turn-rejected",
        item: {
          type: "user_message",
          text: "Retried prompt",
          clientMessageId: "queued",
          messageId: "native-1",
        },
      },
      {
        type: "timeline",
        provider: "antigravity",
        turnId: "turn-retry",
        item: {
          type: "user_message",
          text: "Retried prompt",
          clientMessageId: "queued:retry:1",
          messageId: "native-2",
        },
      },
    ],
    [submission],
    "antigravity",
  );
  expect(merged).toHaveLength(2);
  expect(merged[0]).toMatchObject({ turnId: "turn-rejected", item: { messageId: "native-1" } });
  expect(merged[1]).toMatchObject({
    turnId: "turn-retry",
    item: {
      messageId: "native-2",
      clientMessageId: "queued",
      queue: { attachments: submission.item.attachments },
    },
  });
});

it("enriches ID-less ACP session/load user messages in place instead of appending duplicates at the tail", () => {
  const makeSubmission = (id: string, text: string, acceptedAt: string): QueueAcceptedMessage => ({
    acceptedAt,
    turnId: `acp:${id}`,
    providerMessageId: id,
    item: {
      id,
      text,
      attachments: [],
      revision: 1,
      createdAt: acceptedAt,
      delivery: { status: "dispatching", attemptId: `att-${id}`, startedAt: acceptedAt },
    },
  });
  const first = makeSubmission("msg-1", "First queued request", "2026-12-13T05:03:33.900Z");
  const second = makeSubmission("msg-2", "Second queued request", "2026-12-14T22:09:59.058Z");
  const merged = mergeQueueHistory(
    [
      {
        type: "timeline",
        provider: "antigravity",
        item: {
          type: "user_message",
          text: "First queued request",
          messageId: "user_message_chunk:1",
        },
      },
      {
        type: "timeline",
        provider: "antigravity",
        item: {
          type: "assistant_message",
          text: "First assistant reply",
          messageId: "agent_message_chunk:2",
        },
      },
      {
        type: "timeline",
        provider: "antigravity",
        item: {
          type: "user_message",
          text: "Second queued request",
          messageId: "user_message_chunk:3",
        },
      },
      {
        type: "timeline",
        provider: "antigravity",
        item: {
          type: "assistant_message",
          text: "Second assistant reply",
          messageId: "agent_message_chunk:4",
        },
      },
    ],
    [first, second],
    "antigravity",
  );

  expect(merged).toHaveLength(4);
  expect(merged[0]).toMatchObject({
    timestamp: first.acceptedAt,
    turnId: "acp:msg-1",
    item: {
      type: "user_message",
      text: "First queued request",
      clientMessageId: "msg-1",
      messageId: "user_message_chunk:1",
    },
  });
  expect(merged[1]).toMatchObject({
    item: { type: "assistant_message", text: "First assistant reply" },
  });
  expect(merged[2]).toMatchObject({
    timestamp: second.acceptedAt,
    turnId: "acp:msg-2",
    item: {
      type: "user_message",
      text: "Second queued request",
      clientMessageId: "msg-2",
      messageId: "user_message_chunk:3",
    },
  });
  expect(merged[3]).toMatchObject({
    item: { type: "assistant_message", text: "Second assistant reply" },
  });
});

it("never appends unmatched older queued messages past an untimestamped ACP replay tail", () => {
  const retainedClaude: QueueAcceptedMessage = {
    acceptedAt: "2026-12-12T20:00:00.000Z",
    turnId: "foreground-turn-1",
    providerMessageId: "claude-native-1",
    item: {
      id: "msg-claude",
      text: "Before switch",
      attachments: [],
      revision: 1,
      createdAt: "2026-12-12T19:59:00.000Z",
      delivery: {
        status: "dispatching",
        attemptId: "att-claude",
        startedAt: "2026-12-12T20:00:00.000Z",
      },
    },
  };
  const compactedAcp: QueueAcceptedMessage = {
    acceptedAt: "2026-12-13T18:00:00.000Z",
    turnId: "acp:msg-compacted",
    providerMessageId: "msg-compacted",
    item: {
      id: "msg-compacted",
      text: "Prompt no longer verbatim in ACP replay",
      attachments: [],
      revision: 1,
      createdAt: "2026-12-13T17:59:00.000Z",
      delivery: {
        status: "dispatching",
        attemptId: "att-compacted",
        startedAt: "2026-12-13T18:00:00.000Z",
      },
    },
  };
  const merged = mergeQueueHistory(
    [
      {
        type: "timeline",
        provider: "claude",
        timestamp: "2026-12-12T20:00:00.000Z",
        turnId: "foreground-turn-1",
        item: {
          type: "user_message",
          text: "Before switch",
          messageId: "claude-native-1",
        },
      },
      {
        type: "timeline",
        provider: "antigravity",
        item: {
          type: "user_message",
          text: "Latest prompt",
          messageId: "user_message_chunk:1",
        },
      },
      {
        type: "timeline",
        provider: "antigravity",
        item: {
          type: "assistant_message",
          text: "Latest reply",
          messageId: "agent_message_chunk:2",
        },
      },
    ],
    [retainedClaude, compactedAcp],
    "antigravity",
  );

  // The latest assistant reply stays at the bottom of the timeline.
  expect(merged).toHaveLength(3);
  expect(merged[0]).toMatchObject({
    item: { type: "user_message", clientMessageId: "msg-claude", messageId: "claude-native-1" },
  });
  expect(merged[2]).toMatchObject({
    item: { type: "assistant_message", text: "Latest reply" },
  });
});

it("never collapses a distinct native-ID user message when falling back to unidentified replay matching", () => {
  const submission: QueueAcceptedMessage = {
    acceptedAt: "2026-12-13T18:00:00.000Z",
    turnId: "turn-missing",
    providerMessageId: "native-missing",
    item: {
      id: "queued-1",
      text: "status?",
      attachments: [],
      revision: 1,
      createdAt: "2026-12-13T17:59:00.000Z",
      delivery: {
        status: "dispatching",
        attemptId: "att-1",
        startedAt: "2026-12-13T18:00:00.000Z",
      },
    },
  };
  const merged = mergeQueueHistory(
    [
      {
        type: "timeline",
        provider: "codex",
        timestamp: "2026-12-13T17:00:00.000Z",
        turnId: "turn-earlier",
        item: { type: "user_message", text: "status?", messageId: "native-earlier" },
      },
    ],
    [submission],
    "codex",
  );

  expect(merged).toHaveLength(2);
  expect(merged[0]).toMatchObject({ item: { messageId: "native-earlier" } });
  expect(merged[1]).toMatchObject({
    timestamp: submission.acceptedAt,
    item: { clientMessageId: "queued-1", messageId: "native-missing" },
  });
});

it("puts a message the agent took mid-turn where it was taken, beside the turn's own prompt", () => {
  const taken = {
    turnId: "turn",
    acceptedAt: "2026-12-24T00:00:05Z",
    takenInTurn: true,
    item: {
      id: "taken",
      text: "Use the staging database",
      attachments: [],
      revision: 0,
      createdAt: "2026-12-24T00:00:02Z",
      delivery: { status: "pending" as const },
    },
  };
  const at = (timestamp: string, item: Record<string, unknown>) =>
    ({ type: "timeline", provider: "claude", turnId: "turn", timestamp, item }) as never;
  const merged = mergeQueueHistory(
    [
      at("2026-12-24T00:00:01Z", { type: "user_message", text: "Start", messageId: "native" }),
      at("2026-12-24T00:00:04Z", { type: "assistant_message", text: "Checking the queue" }),
      at("2026-12-24T00:00:09Z", { type: "assistant_message", text: "Done" }),
    ],
    [taken],
    "claude",
  );
  expect(
    merged.map((event) =>
      event.type === "timeline" && "text" in event.item ? event.item.text : "",
    ),
  ).toEqual(["Start", "Checking the queue", "Use the staging database", "Done"]);
  expect(merged[2]).toMatchObject({ item: { clientMessageId: "taken", messageId: "taken" } });
});
