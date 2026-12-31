import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { afterEach, expect, test } from "vitest";
import { collectRetainedAttachmentIds } from "@/attachments/gc-retention";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import type { AttachmentMetadata } from "@/attachments/types";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { projectAgentSnapshot } from "@/utils/agent-snapshots";
import {
  addQuestionDraftAttachments,
  clearQuestionDraftAttachments,
  questionDraftKey,
  useQuestionDraftStore,
} from "./drafts";
import { useHeldAnswerStore, type QuestionLists } from "./held-answers";
import { acceptQueuedAnswers, sendQuestionAnswer, type AnswerTarget } from "./send-answer";

const DRAFT_TEST_HOST = "draft-test-host";

function question(overrides: Partial<AgentQuestion>): AgentQuestion {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    question: "Which layout?",
    why: "Both work.",
    recommendedDefault: "Left",
    askedAt: "2026-12-19T10:00:00.000Z",
    askedBy: "thread-a",
    status: "open",
    ...overrides,
  };
}

afterEach(() => {
  for (const draftKey of Object.keys(useQuestionDraftStore.getState().drafts)) {
    clearQuestionDraftAttachments(draftKey);
  }
  useQuestionDraftStore.setState({ drafts: {} });
  useHeldAnswerStore.setState({ held: new Map(), unsaved: new Map() });
  useSessionStore.getState().clearSession(DRAFT_TEST_HOST);
  __setAttachmentStoreForTests(null);
});

test("a question id reused on another thread or host never shares a draft", () => {
  const onA = question({});
  const onB = question({ askedBy: "thread-b", askedAt: "2026-12-19T10:05:00.000Z" });
  const keyA = questionDraftKey("host-1", onA);
  expect(questionDraftKey("host-1", onB)).not.toBe(keyA);
  expect(questionDraftKey("host-2", onA)).not.toBe(keyA);
  expect(questionDraftKey("host-1", { ...onA })).toBe(keyA);

  // Clearing B's photos leaves A's draft alone.
  useQuestionDraftStore.getState().update(keyA, (draft) => ({ ...draft, selected: ["kept"] }));
  clearQuestionDraftAttachments(questionDraftKey("host-1", onB));
  expect(useQuestionDraftStore.getState().drafts[keyA]?.selected).toEqual(["kept"]);
});

test("a rewritten question starts a fresh draft, so a selection never carries over to new wording", () => {
  const shown = question({ question: "Keep the drafts?" });
  const rewritten = { ...shown, question: "Remove the drafts?" };
  expect(questionDraftKey("host-1", rewritten)).not.toBe(questionDraftKey("host-1", shown));
});

function threadWithQuestions(questions: AgentQuestion[]): Map<string, Agent> {
  const date = new Date(0);
  const agent: Agent = {
    serverId: DRAFT_TEST_HOST,
    id: "thread-a",
    provider: "codex",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: date,
    updatedAt: date,
    lastUserMessageAt: null,
    lastActivityAt: date,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: null,
    cwd: "/repo",
    model: null,
    parentAgentId: null,
    labels: {},
    questions,
  };
  return new Map([[agent.id, agent]]);
}

function photo(id: string): AttachmentMetadata {
  return {
    id,
    mimeType: "image/png",
    storageType: "web-indexeddb",
    storageKey: id,
    createdAt: 0,
  };
}

test("a rewritten or withdrawn question drops its draft and releases its photos", async () => {
  const deleted: string[] = [];
  const bothPhotosDeleted = Promise.withResolvers<void>();
  __setAttachmentStoreForTests({
    storageType: "web-indexeddb",
    async save() {
      throw new Error("Unexpected attachment save");
    },
    async encodeBase64() {
      throw new Error("Unexpected attachment encoding");
    },
    async resolvePreviewUrl() {
      throw new Error("Unexpected attachment preview");
    },
    async delete({ attachment }) {
      deleted.push(attachment.id);
      if (deleted.length === 2) bothPhotosDeleted.resolve();
    },
    async garbageCollect() {
      throw new Error("Unexpected attachment collection");
    },
  });
  const store = useSessionStore.getState();
  store.initializeSession(DRAFT_TEST_HOST, null);
  const shown = question({});
  const other = question({ id: "22222222-2222-4222-8222-222222222222" });
  store.setAgents(DRAFT_TEST_HOST, threadWithQuestions([shown, other]));
  addQuestionDraftAttachments(questionDraftKey(DRAFT_TEST_HOST, shown), [photo("photo-1")]);
  addQuestionDraftAttachments(questionDraftKey(DRAFT_TEST_HOST, other), [photo("photo-2")]);

  // The agent rewrites the first question and withdraws the second.
  const rewritten = { ...shown, question: "Which colour?" };
  store.setAgents(DRAFT_TEST_HOST, threadWithQuestions([rewritten, other]));
  expect(collectRetainedAttachmentIds().has("photo-1")).toBe(false);
  expect(collectRetainedAttachmentIds().has("photo-2")).toBe(true);
  store.setAgents(
    DRAFT_TEST_HOST,
    threadWithQuestions([rewritten, { ...other, status: "withdrawn" }]),
  );
  expect(collectRetainedAttachmentIds().has("photo-2")).toBe(false);
  await bothPhotosDeleted.promise;
  expect(deleted).toEqual(["photo-1", "photo-2"]);
  expect(useQuestionDraftStore.getState().drafts).toEqual({});
});

/** A Host that keeps each answer waiting until the test replies. */
function slowHost() {
  const reply = Promise.withResolvers<AgentQuestion[]>();
  const failures: unknown[] = [];
  const reading = Promise.withResolvers<QuestionLists>();
  let sends = 0;
  const target: AnswerTarget = {
    serverId: DRAFT_TEST_HOST,
    agentId: "thread-a",
    client: {
      answerAgentQuestion: () => {
        sends += 1;
        return reply.promise;
      },
      dismissAgentQuestion: () => reply.promise,
      uploadFile: () => Promise.reject(new Error("Unexpected upload")),
    },
    refresh: () => reading.promise,
    onFailed: (error) => failures.push(error),
  };
  return { reply, reading, failures, target, sends: () => sends };
}

function shownQuestion(): AgentQuestion | undefined {
  return useSessionStore.getState().sessions[DRAFT_TEST_HOST]?.agents.get("thread-a")
    ?.questions?.[0];
}

// 24 December: on a busy Host an answer took 10 to 30 seconds to show, and Send could be pressed
// again while the answer already sat in the thread's queue.
test("an answer shows at once, and no older snapshot reopens the question", async () => {
  const store = useSessionStore.getState();
  store.initializeSession(DRAFT_TEST_HOST, null);
  const open = question({});
  const saved: AgentQuestion = {
    ...open,
    status: "answered",
    answer: "Right",
    answeredAt: new Date().toISOString(),
  };
  store.setAgents(DRAFT_TEST_HOST, threadWithQuestions([open]));
  const host = slowHost();
  const input = { questionId: open.id, answer: "Right", source: "edited" as const };
  const sending = sendQuestionAnswer(host.target, input);
  expect(shownQuestion()).toMatchObject({ status: "answered", answer: "Right" });

  // A late snapshot still lists it as open, and a second press sends nothing.
  store.setAgents(DRAFT_TEST_HOST, threadWithQuestions([{ ...open }]));
  await sendQuestionAnswer(host.target, input);
  expect(shownQuestion()?.status).toBe("answered");
  expect(host.sends()).toBe(1);

  // Saved: what the app keeps for its next start says so only from here on.
  const kept = () =>
    projectAgentSnapshot(
      useSessionStore.getState().sessions[DRAFT_TEST_HOST]!.agents.get("thread-a")!,
    ).questions?.[0]?.status;
  expect(kept()).toBe("open");
  host.reply.resolve([saved]);
  await sending;
  // However a device's clock is set, an open copy was read before the answer was saved.
  const later = threadWithQuestions([{ ...open }]);
  later.get("thread-a")!.updatedAt = new Date(Date.now() + 60 * 60_000);
  store.setAgents(DRAFT_TEST_HOST, later);
  expect(shownQuestion()).toEqual(saved);
  expect(kept()).toBe("answered");
  expect(host.failures).toEqual([]);
});

test("a refused answer reopens the question with the typed words, until its queued copy proves it saved", async () => {
  const store = useSessionStore.getState();
  store.initializeSession(DRAFT_TEST_HOST, null);
  const open = question({});
  const draftKey = questionDraftKey(DRAFT_TEST_HOST, open);
  store.setAgents(DRAFT_TEST_HOST, threadWithQuestions([open]));
  useQuestionDraftStore.getState().update(draftKey, (draft) => ({
    ...draft,
    composerText: { value: "Keep the key", writer: "card", version: 1 },
  }));
  const host = slowHost();
  const answer = "Right. Note: Keep the key";
  const sending = sendQuestionAnswer(host.target, {
    questionId: open.id,
    answer,
    source: "option",
    draftKey,
  });
  host.reply.reject(new Error("The daemon is busy."));
  host.reading.resolve({ questions: [open] });
  await sending;
  expect(shownQuestion()).toEqual(open);
  expect(useQuestionDraftStore.getState().drafts[draftKey]?.composerText?.value).toBe(
    "Keep the key",
  );
  expect(host.failures).toHaveLength(1);

  acceptQueuedAnswers(DRAFT_TEST_HOST, {
    agentId: "thread-a",
    items: [
      {
        id: `question-answer-${open.id}`,
        revision: 1,
        createdAt: open.askedAt,
        delivery: { status: "queued" },
        text: `The owner answered your open question.\n\nQuestion: Which layout?\nAnswer: ${answer}`,
        attachments: [],
      },
    ],
  });
  store.setAgents(DRAFT_TEST_HOST, threadWithQuestions([{ ...open }]));
  expect(shownQuestion()).toMatchObject({ status: "answered", answer });
});

// The M2 took 56 seconds over one answer; the app gives up at 60, often after it was saved.
test.each([
  ["saved it", "answered", "Right", undefined],
  ["has another device's answer", "answered", "Left", { certain: true }],
  ["still has it open", "open", undefined, { certain: false }],
] as const)(
  "when no reply comes, the question waits for the Host, which %s",
  async (_case, status, answer, unsaved) => {
    const store = useSessionStore.getState();
    store.initializeSession(DRAFT_TEST_HOST, null);
    const open = question({});
    store.setAgents(DRAFT_TEST_HOST, threadWithQuestions([open]));
    const host = slowHost();
    const sending = sendQuestionAnswer(host.target, {
      questionId: open.id,
      answer: "Right",
      source: "edited",
    });
    host.reply.reject(new Error("Timeout waiting for message (60000ms)"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shownQuestion()?.status).toBe("answered");
    expect(host.failures).toEqual([]);

    host.reading.resolve({ questions: [{ ...open, status, answer }] });
    await sending;
    expect(shownQuestion()).toMatchObject({ status, ...(answer ? { answer } : {}) });
    const [kept] = useHeldAnswerStore.getState().unsaved.values();
    if (unsaved) expect(kept).toMatchObject(unsaved);
    else expect(kept).toBeUndefined();
    expect(host.failures).toHaveLength(unsaved ? 1 : 0);
  },
);

test("question drafts accept more than 12 attachments and non-image file types", () => {
  __setAttachmentStoreForTests({
    storageType: "web-indexeddb",
    async save() {
      throw new Error("Unexpected save");
    },
    async encodeBase64() {
      throw new Error("Unexpected encode");
    },
    async resolvePreviewUrl() {
      throw new Error("Unexpected preview");
    },
    async delete() {},
    async garbageCollect() {},
  });
  const draftKey = questionDraftKey(DRAFT_TEST_HOST, question({}));
  const items: AttachmentMetadata[] = Array.from({ length: 15 }, (_, index) => ({
    id: `file-${index}`,
    mimeType: index % 2 === 0 ? "application/pdf" : "image/png",
    fileName: index % 2 === 0 ? `plan-${index}.pdf` : `photo-${index}.png`,
    size: 4096,
    storageType: "web-indexeddb",
    storageKey: `file-${index}`,
    createdAt: index,
  }));

  addQuestionDraftAttachments(draftKey, items);
  const stored = useQuestionDraftStore.getState().drafts[draftKey]?.attachments ?? [];
  expect(stored).toHaveLength(15);
  expect(stored[0]?.mimeType).toBe("application/pdf");
  expect(stored[14]?.fileName).toBe("plan-14.pdf");
});
