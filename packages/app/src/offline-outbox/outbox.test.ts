import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { questionFingerprint, type AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { useHeldAnswerStore } from "@/open-questions/held-answers";
import { useSessionStore, type Agent } from "@/stores/session-store";
import {
  cancelOfflineOutboxRetry,
  cancelOfflineQuestionAnswer,
  flushOfflineOutboxForServer,
  type OfflineOutboxClient,
} from "./flush";
import {
  MAX_OFFLINE_OUTBOX_ENTRIES,
  OFFLINE_OUTBOX_TTL_MS,
  OfflineOutboxFullError,
  listOfflineEntriesForServer,
  listPendingOfflineEntriesForServer,
  normalizePersistedOutboxEntry,
  useOfflineOutboxStore,
  type OfflineComposerMessageEntry,
} from "./store";

function makeQuestion(overrides: Partial<AgentQuestion> = {}): AgentQuestion {
  return {
    id: "q-1",
    question: "Ship to M2 now?",
    why: "Confirms rollout timing.",
    recommendedDefault: "Yes",
    status: "open",
    askedAt: "2026-12-29T10:00:00.000Z",
    askedBy: "agent-1",
    input: {
      kind: "choice",
      options: [
        { id: "yes", label: "Yes" },
        { id: "no", label: "No" },
      ],
    },
    ...overrides,
  };
}

function makeAgent(
  id: string,
  questions: AgentQuestion[] = [],
  overrides: Partial<Agent> = {},
): Agent {
  return {
    id,
    serverId: "srv-1",
    provider: "codex",
    status: "idle",
    cwd: "/repo",
    createdAt: new Date("2026-12-29T10:00:00.000Z"),
    updatedAt: new Date("2026-12-29T10:00:00.000Z"),
    questions,
    ...overrides,
  } as Agent;
}

describe("offline-outbox", () => {
  beforeEach(() => {
    cancelOfflineOutboxRetry("srv-1");
    cancelOfflineOutboxRetry("srv-2");
    useOfflineOutboxStore.getState().clearAll();
    useHeldAnswerStore.setState({ held: new Map(), unsaved: new Map() });
    useSessionStore.getState().clearSession("srv-1");
    useSessionStore.getState().clearSession("srv-2");
    useSessionStore.getState().initializeSession("srv-1", null);
    useSessionStore.getState().initializeSession("srv-2", null);
  });

  afterEach(() => {
    vi.useRealTimers();
    cancelOfflineOutboxRetry("srv-1");
    cancelOfflineOutboxRetry("srv-2");
  });

  it("deduplicates repeat offline answers for the same question and refuses silently dropping at the 50-entry cap", () => {
    const store = useOfflineOutboxStore.getState();
    store.enqueueQuestionAnswer({
      serverId: "srv-1",
      agentId: "agent-1",
      questionId: "q-1",
      answer: "No",
      optionIds: ["no"],
    });
    store.enqueueQuestionAnswer({
      serverId: "srv-1",
      agentId: "agent-1",
      questionId: "q-1",
      answer: "Yes",
      optionIds: ["yes"],
    });
    expect(listOfflineEntriesForServer("srv-1")).toHaveLength(1);
    expect(listOfflineEntriesForServer("srv-1")[0]).toMatchObject({
      kind: "question_answer",
      answer: "Yes",
      status: "pending",
    });

    for (let i = 0; i < MAX_OFFLINE_OUTBOX_ENTRIES - 1; i += 1) {
      store.enqueueComposerMessage({
        serverId: "srv-1",
        agentId: "agent-1",
        text: `message-${i}`,
      });
    }
    expect(useOfflineOutboxStore.getState().entries).toHaveLength(MAX_OFFLINE_OUTBOX_ENTRIES);
    expect(() =>
      store.enqueueComposerMessage({
        serverId: "srv-1",
        agentId: "agent-1",
        text: "overflow-message",
      }),
    ).toThrow(OfflineOutboxFullError);
    // All 50 existing waiting entries survive intact.
    expect(useOfflineOutboxStore.getState().entries).toHaveLength(MAX_OFFLINE_OUTBOX_ENTRIES);
  });

  it("marks entries older than 24h as failed instead of silently deleting text", () => {
    const baseNow = 1_700_000_000_000;
    const entry = useOfflineOutboxStore.getState().enqueueComposerMessage(
      {
        serverId: "srv-1",
        agentId: "agent-1",
        text: "Do not silently drop my note",
      },
      baseNow,
    );
    useOfflineOutboxStore.getState().markExpiredEntries(baseNow + OFFLINE_OUTBOX_TTL_MS + 1);

    const remaining = listOfflineEntriesForServer("srv-1");
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({
      id: entry.id,
      text: "Do not silently drop my note",
      status: "failed",
    });
    expect(remaining[0]?.failureReason).toContain("24 hours");
    expect(listPendingOfflineEntriesForServer("srv-1")).toHaveLength(0);
  });

  it("flushes question answers before composer messages and sends non-interrupting steer behavior", async () => {
    const question = makeQuestion({ id: "q-1" });
    const fingerprint = questionFingerprint(question);
    useSessionStore
      .getState()
      .setAgents("srv-1", new Map([["agent-1", makeAgent("agent-1", [question])]]));

    const store = useOfflineOutboxStore.getState();
    const msgEntry = store.enqueueComposerMessage({
      id: "client-msg-42",
      serverId: "srv-1",
      agentId: "agent-1",
      text: "Follow up message",
    });
    store.enqueueQuestionAnswer({
      serverId: "srv-1",
      agentId: "agent-1",
      questionId: "q-1",
      answer: "Yes",
      optionIds: ["yes"],
      shownFingerprint: fingerprint,
    });

    const callOrder: string[] = [];
    const client: OfflineOutboxClient = {
      answerAgentQuestion: vi.fn(async () => {
        callOrder.push("answer");
        return [{ ...question, status: "answered" as const, answer: "Yes" }];
      }),
      sendAgentMessage: vi.fn(async () => {
        callOrder.push("message");
        return {};
      }),
    };

    const result = await flushOfflineOutboxForServer({
      serverId: "srv-1",
      client,
      isOnline: () => true,
    });

    expect(result).toEqual({ sent: 2, dropped: 0, deferred: 0 });
    expect(callOrder).toEqual(["answer", "message"]);
    expect(client.sendAgentMessage).toHaveBeenCalledWith("agent-1", "Follow up message", {
      messageId: msgEntry.id,
      activeTurnBehavior: "steer",
    });
    expect(listOfflineEntriesForServer("srv-1")).toHaveLength(0);
  });

  it("carries the exact same clientMessageId into the outbox and replay after a lost live answer", async () => {
    const { submitAgentInput } = await import("@/composer/submit");
    let attemptedClientMessageId: string | undefined;
    const submitMessage = vi.fn(
      async (input: { message: string; attachments: never[]; clientMessageId?: string }) => {
        attemptedClientMessageId = input.clientMessageId;
        throw new Error("Transport not connected");
      },
    );

    const submitResult = await submitAgentInput({
      message: "Deploy once green",
      attachments: [],
      isAgentRunning: false,
      canSubmit: true,
      isHostOffline: false,
      queueMessage: vi.fn(),
      queueOfflineMessage: ({ message, clientMessageId, directSendAttempted }) => {
        useOfflineOutboxStore.getState().enqueueComposerMessage({
          id: clientMessageId,
          serverId: "srv-1",
          agentId: "agent-1",
          text: message,
          directSendAttempted,
        });
      },
      submitMessage,
      clearDraft: vi.fn(),
      setUserInput: vi.fn(),
      setAttachments: vi.fn(),
      setSendError: vi.fn(),
      reportConnectionError: vi.fn(),
      setIsProcessing: vi.fn(),
    });

    expect(submitResult).toBe("queued");
    expect(attemptedClientMessageId).toBeTruthy();
    const queued = listOfflineEntriesForServer("srv-1");
    expect(queued).toHaveLength(1);
    expect(queued[0]?.id).toBe(attemptedClientMessageId);
    expect(queued[0]).toMatchObject({ deliveryRoute: "direct" });

    // Even if the thread is now running on reconnect (because that first direct send started it),
    // retry stays on the direct route so Host messageReceipts deduplicates it instead of starting
    // a second turn via the message queue.
    useSessionStore
      .getState()
      .setAgents("srv-1", new Map([["agent-1", makeAgent("agent-1", [], { status: "running" })]]));
    const enqueueRunningMessage = vi.fn(async () => {});
    const client: OfflineOutboxClient = {
      answerAgentQuestion: vi.fn(async () => []),
      sendAgentMessage: vi.fn(async () => ({})),
    };
    const flush = await flushOfflineOutboxForServer({
      serverId: "srv-1",
      client,
      isOnline: () => true,
      enqueueRunningMessage,
    });
    expect(flush).toEqual({ sent: 1, dropped: 0, deferred: 0 });
    expect(enqueueRunningMessage).not.toHaveBeenCalled();
    expect(client.sendAgentMessage).toHaveBeenCalledWith("agent-1", "Deploy once green", {
      messageId: attemptedClientMessageId,
      activeTurnBehavior: "steer",
    });
  });

  it("queues a never-sent offline message into the shared queue when the thread is running at flush time", async () => {
    const { submitAgentInput } = await import("@/composer/submit");
    await submitAgentInput({
      message: "Check logs when this turn finishes",
      attachments: [],
      isAgentRunning: false,
      canSubmit: true,
      isHostOffline: true,
      queueMessage: vi.fn(),
      queueOfflineMessage: ({ message, clientMessageId, directSendAttempted }) => {
        useOfflineOutboxStore.getState().enqueueComposerMessage({
          id: clientMessageId,
          serverId: "srv-1",
          agentId: "agent-1",
          text: message,
          directSendAttempted,
        });
      },
      submitMessage: vi.fn(async () => {}),
      clearDraft: vi.fn(),
      setUserInput: vi.fn(),
      setAttachments: vi.fn(),
      setSendError: vi.fn(),
      reportConnectionError: vi.fn(),
      setIsProcessing: vi.fn(),
    });
    const entry = listOfflineEntriesForServer("srv-1")[0]!;
    expect(entry).toMatchObject({ deliveryRoute: "unset" });

    useSessionStore
      .getState()
      .setAgents("srv-1", new Map([["agent-1", makeAgent("agent-1", [], { status: "running" })]]));

    const enqueueRunningMessage = vi.fn(async () => {});
    const client: OfflineOutboxClient = {
      answerAgentQuestion: vi.fn(async () => []),
      sendAgentMessage: vi.fn(async () => ({})),
    };

    const result = await flushOfflineOutboxForServer({
      serverId: "srv-1",
      client,
      isOnline: () => true,
      enqueueRunningMessage,
    });

    expect(result).toEqual({ sent: 1, dropped: 0, deferred: 0 });
    expect(client.sendAgentMessage).not.toHaveBeenCalled();
    expect(enqueueRunningMessage).toHaveBeenCalledWith({
      serverId: "srv-1",
      agentId: "agent-1",
      cwd: "/repo",
      text: "Check logs when this turn finishes",
      messageId: entry.id,
    });
    expect(listOfflineEntriesForServer("srv-1")).toHaveLength(0);
  });

  it("keeps the same route across retries when a flush loses its answer and the thread later runs", async () => {
    // 1. Direct flush loses its answer while thread is idle -> stays on direct route even if running next time.
    const directEntry = useOfflineOutboxStore.getState().enqueueComposerMessage({
      id: "msg-flush-drop",
      serverId: "srv-1",
      agentId: "agent-1",
      text: "First attempt drops during flush",
      directSendAttempted: false,
    });
    const enqueueRunningMessage = vi.fn(async () => {});
    const failingDirectClient: OfflineOutboxClient = {
      answerAgentQuestion: vi.fn(async () => []),
      sendAgentMessage: vi.fn(async () => {
        throw new Error("Transport closed");
      }),
    };

    const first = await flushOfflineOutboxForServer({
      serverId: "srv-1",
      client: failingDirectClient,
      isOnline: () => true,
      enqueueRunningMessage,
    });
    expect(first).toEqual({ sent: 0, dropped: 0, deferred: 1 });
    expect(listOfflineEntriesForServer("srv-1")[0]).toMatchObject({
      id: directEntry.id,
      deliveryRoute: "direct",
    });

    // Thread is now running on the next reconnect, yet retry MUST stay direct.
    useSessionStore
      .getState()
      .setAgents("srv-1", new Map([["agent-1", makeAgent("agent-1", [], { status: "running" })]]));
    const succeedingClient: OfflineOutboxClient = {
      answerAgentQuestion: vi.fn(async () => []),
      sendAgentMessage: vi.fn(async () => ({})),
    };
    const second = await flushOfflineOutboxForServer({
      serverId: "srv-1",
      client: succeedingClient,
      isOnline: () => true,
      enqueueRunningMessage,
    });
    expect(second).toEqual({ sent: 1, dropped: 0, deferred: 0 });
    expect(enqueueRunningMessage).not.toHaveBeenCalled();
    expect(succeedingClient.sendAgentMessage).toHaveBeenCalledWith(
      "agent-1",
      "First attempt drops during flush",
      { messageId: directEntry.id, activeTurnBehavior: "steer" },
    );

    // 2. Queue commit that drops stays on the queue route even if the thread is idle on retry.
    const queueEntry = useOfflineOutboxStore.getState().enqueueComposerMessage({
      id: "msg-queue-drop",
      serverId: "srv-1",
      agentId: "agent-1",
      text: "Stay on queue route",
      directSendAttempted: false,
    });
    const failingQueue = vi.fn(async () => {
      throw new Error("Transport closed");
    });
    const third = await flushOfflineOutboxForServer({
      serverId: "srv-1",
      client: succeedingClient,
      isOnline: () => true,
      enqueueRunningMessage: failingQueue,
    });
    expect(third).toEqual({ sent: 0, dropped: 0, deferred: 1 });
    expect(listOfflineEntriesForServer("srv-1")[0]).toMatchObject({
      id: queueEntry.id,
      deliveryRoute: "queue",
    });

    // Thread goes idle before retry, yet entry MUST stay on the queue route.
    useSessionStore
      .getState()
      .setAgents("srv-1", new Map([["agent-1", makeAgent("agent-1", [], { status: "idle" })]]));
    const succeedingQueue = vi.fn(async () => {});
    const directCallsBefore = vi.mocked(succeedingClient.sendAgentMessage).mock.calls.length;
    const fourth = await flushOfflineOutboxForServer({
      serverId: "srv-1",
      client: succeedingClient,
      isOnline: () => true,
      enqueueRunningMessage: succeedingQueue,
    });
    expect(fourth).toEqual({ sent: 1, dropped: 0, deferred: 0 });
    expect(succeedingQueue).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: queueEntry.id }),
    );
    expect(vi.mocked(succeedingClient.sendAgentMessage).mock.calls.length).toBe(directCallsBefore);

    // 3. Legacy persisted entries without deliveryRoute default to "direct".
    const legacy = normalizePersistedOutboxEntry({
      id: "legacy-1",
      kind: "composer_message",
      serverId: "srv-1",
      agentId: "agent-1",
      text: "From older storage",
      createdAt: 1,
      attempts: 0,
      status: "pending",
    } as unknown as OfflineComposerMessageEntry);
    expect(legacy).toMatchObject({ deliveryRoute: "direct" });
  });

  it("keeps a message pending for retry when the Host rejects with a restart hold", async () => {
    const entry = useOfflineOutboxStore.getState().enqueueComposerMessage({
      serverId: "srv-1",
      agentId: "agent-1",
      text: "Retry after restart hold clears",
    });

    const client: OfflineOutboxClient = {
      answerAgentQuestion: vi.fn(async () => []),
      sendAgentMessage: vi.fn(async () => {
        throw new Error("A restart is waiting for current turns to finish.");
      }),
    };

    const result = await flushOfflineOutboxForServer({
      serverId: "srv-1",
      client,
      isOnline: () => true,
    });

    expect(result).toEqual({ sent: 0, dropped: 0, deferred: 1 });
    const entries = listOfflineEntriesForServer("srv-1");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: entry.id,
      text: "Retry after restart hold clears",
      status: "pending",
    });
  });

  it("preserves a refused message as failed with its text and refusal reason instead of deleting it", async () => {
    const entry = useOfflineOutboxStore.getState().enqueueComposerMessage({
      serverId: "srv-1",
      agentId: "agent-1",
      text: "Important paragraph that must never vanish",
    });

    const client: OfflineOutboxClient = {
      answerAgentQuestion: vi.fn(async () => []),
      sendAgentMessage: vi.fn(async () => {
        throw new Error("Thread is archived and cannot accept new messages.");
      }),
    };

    const result = await flushOfflineOutboxForServer({
      serverId: "srv-1",
      client,
      isOnline: () => true,
    });

    expect(result).toEqual({ sent: 0, dropped: 1, deferred: 0 });
    const entries = listOfflineEntriesForServer("srv-1");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: entry.id,
      text: "Important paragraph that must never vanish",
      status: "failed",
      failureReason: "Thread is archived and cannot accept new messages.",
    });
  });

  it("surfaces a visible failed notice when a queued question answer was rewritten or closed while offline", async () => {
    const rewritten = makeQuestion({ id: "q-rewritten", question: "Completely new question?" });
    const closed = makeQuestion({ id: "q-closed", status: "answered", answer: "From desktop" });
    useSessionStore
      .getState()
      .setAgents("srv-1", new Map([["agent-1", makeAgent("agent-1", [rewritten, closed])]]));

    const store = useOfflineOutboxStore.getState();
    store.enqueueQuestionAnswer({
      serverId: "srv-1",
      agentId: "agent-1",
      questionId: "q-rewritten",
      answer: "Old answer",
      shownFingerprint: "stale-fingerprint",
    });
    store.enqueueQuestionAnswer({
      serverId: "srv-1",
      agentId: "agent-1",
      questionId: "q-closed",
      answer: "Mobile answer",
      shownFingerprint: questionFingerprint(closed),
    });

    const client: OfflineOutboxClient = {
      answerAgentQuestion: vi.fn(async () => []),
      sendAgentMessage: vi.fn(async () => ({})),
    };

    const result = await flushOfflineOutboxForServer({
      serverId: "srv-1",
      client,
      isOnline: () => true,
    });

    expect(result).toEqual({ sent: 0, dropped: 2, deferred: 0 });
    expect(client.answerAgentQuestion).not.toHaveBeenCalled();
    const notices = listOfflineEntriesForServer("srv-1");
    expect(notices).toHaveLength(2);
    expect(notices.every((item) => item.status === "failed" && Boolean(item.failureReason))).toBe(
      true,
    );
  });

  it("cancelling a queued offline question answer re-opens the question and clears the held answer", async () => {
    const open = makeQuestion({ id: "q-cancel" });
    useSessionStore
      .getState()
      .setAgents("srv-1", new Map([["agent-1", makeAgent("agent-1", [open])]]));
    const { queueOfflineQuestionAnswer } = await import("@/open-questions/send-answer");
    await queueOfflineQuestionAnswer(
      { serverId: "srv-1", agentId: "agent-1", onFailed: vi.fn() },
      { questionId: open.id, answer: "Yes", optionIds: ["yes"], source: "option" },
    );

    const queued = listOfflineEntriesForServer("srv-1")[0];
    expect(queued?.kind).toBe("question_answer");
    expect(
      useSessionStore.getState().sessions["srv-1"]?.agents.get("agent-1")?.questions?.[0]?.status,
    ).toBe("answered");

    if (queued?.kind === "question_answer") {
      cancelOfflineQuestionAnswer(queued);
    }

    expect(listOfflineEntriesForServer("srv-1")).toHaveLength(0);
    expect(
      useSessionStore.getState().sessions["srv-1"]?.agents.get("agent-1")?.questions?.[0]?.status,
    ).toBe("open");
  });

  it("automatically retries a deferred message while the Host stays online (e.g. request_timeout)", async () => {
    vi.useFakeTimers();
    useOfflineOutboxStore.getState().enqueueComposerMessage({
      id: "msg-timeout-1",
      serverId: "srv-1",
      agentId: "agent-1",
      text: "Timed out while online",
    });

    let calls = 0;
    const client: OfflineOutboxClient = {
      answerAgentQuestion: vi.fn(async () => []),
      sendAgentMessage: vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          const timeoutError = Object.assign(new Error("Request timed out"), {
            code: "request_timeout",
          });
          throw timeoutError;
        }
        return {};
      }),
    };

    const first = await flushOfflineOutboxForServer({
      serverId: "srv-1",
      client,
      isOnline: () => true,
    });
    expect(first).toEqual({ sent: 0, dropped: 0, deferred: 1 });
    expect(listPendingOfflineEntriesForServer("srv-1")).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(3_100);
    expect(calls).toBe(2);
    expect(listOfflineEntriesForServer("srv-1")).toHaveLength(0);
  });

  it("clears entries on removeHost and moves entries on reconcileServerId", () => {
    const store = useOfflineOutboxStore.getState();
    store.enqueueComposerMessage({ serverId: "srv-1", agentId: "agent-1", text: "keep-moving" });
    store.enqueueComposerMessage({ serverId: "srv-2", agentId: "agent-2", text: "other-host" });

    store.rekeyServerEntries("srv-1", "srv-canonical");
    expect(listOfflineEntriesForServer("srv-1")).toHaveLength(0);
    expect(listOfflineEntriesForServer("srv-canonical")).toHaveLength(1);

    store.clearServerEntries("srv-canonical");
    expect(listOfflineEntriesForServer("srv-canonical")).toHaveLength(0);
    expect(listOfflineEntriesForServer("srv-2")).toHaveLength(1);
  });
});
